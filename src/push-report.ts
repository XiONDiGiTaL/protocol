import { deflateRawSync, inflateRawSync } from 'node:zlib';
import type { DiffIndex } from './diff.js';
import type {
  AIStatus,
  Category,
  CheckAnnotation,
  ClassifiedFinding,
  Finding,
  PullRequestFile,
  PushAnalysisState,
  RelatedCommit,
  ReviewState,
  ReviewStateFinding,
  Severity,
  ToolStatus
} from './types.js';
import { CATEGORIES, SEVERITIES, severityRank } from './types.js';
import type { ProtocolConfig } from './config.js';
import { isRecord, sanitizeModelText, sha256, shortSha, truncate } from './util.js';

import { isTrustedHistoryApp } from './reporting.js';

export const PUSH_CHECK_NAME = 'PRØTOCOL / Push Analysis';
export const PUSH_ANALYSIS_VERSION = 'push-analysis-v1';
const PUSH_MARKER = /<!--\s*protocol:push:v1:([A-Za-z0-9_-]+)\s*-->/g;

export function pushExternalId(
  repository: string,
  branch: string,
  commitSha: string,
  analysisVersion: string
): string {
  return sha256(`${repository.toLowerCase()}|${branch}|${commitSha}|${analysisVersion}`).slice(0, 32);
}

function parseStateFinding(value: unknown): ReviewStateFinding | null {
  if (!isRecord(value)) return null;
  if (
    typeof value.fingerprint !== 'string' ||
    (value.source !== 'deterministic' && value.source !== 'ai') ||
    typeof value.category !== 'string' ||
    !CATEGORIES.includes(value.category as Category) ||
    typeof value.severity !== 'string' ||
    !SEVERITIES.includes(value.severity as Severity) ||
    typeof value.path !== 'string' ||
    typeof value.line !== 'number' ||
    typeof value.description !== 'string' ||
    typeof value.recommendation !== 'string' ||
    typeof value.confidence !== 'number' ||
    typeof value.firstSeenSha !== 'string' ||
    typeof value.lastSeenSha !== 'string' ||
    (value.status !== 'open' && value.status !== 'resolved' && value.status !== 'false_positive')
  ) {
    return null;
  }
  return {
    fingerprint: value.fingerprint,
    source: value.source,
    category: value.category as Category,
    severity: value.severity as Severity,
    path: value.path,
    line: value.line,
    ...(typeof value.endLine === 'number' ? { endLine: value.endLine } : {}),
    description: value.description,
    recommendation: value.recommendation,
    confidence: value.confidence,
    ...(typeof value.ruleId === 'string' ? { ruleId: value.ruleId } : {}),
    firstSeenSha: value.firstSeenSha,
    lastSeenSha: value.lastSeenSha,
    status: value.status,
    ...(value.regression === true ? { regression: true } : {}),
    ...(value.classification === 'confirmed' || value.classification === 'advisory'
      ? { classification: value.classification }
      : {})
  };
}

function parseState(value: unknown): ReviewState | null {
  if (!isRecord(value) || value.version !== 1) return null;
  if (typeof value.headSha !== 'string' || typeof value.reviewedAt !== 'string') return null;
  if (!Array.isArray(value.findings)) return null;
  const findings = value.findings
    .map(parseStateFinding)
    .filter((item): item is ReviewStateFinding => item !== null);
  return {
    version: 1,
    headSha: value.headSha,
    reviewedAt: value.reviewedAt,
    run: typeof value.run === 'number' && Number.isInteger(value.run) ? value.run : 1,
    findings
  };
}

export function encodePushHistory(history: PushAnalysisState): string {
  let working: PushAnalysisState = {
    ...history,
    state: {
      ...history.state,
      findings: history.state.findings.slice(0, 100).map((item) => ({
        ...item,
        description: truncate(item.description, 500),
        recommendation: truncate(item.recommendation, 500)
      }))
    }
  };
  let payload = deflateRawSync(Buffer.from(JSON.stringify(working), 'utf8')).toString('base64url');
  while (payload.length > 28_000 && working.state.findings.length > 1) {
    const resolvedIndex = working.state.findings.findIndex((item) => item.status === 'resolved');
    if (resolvedIndex >= 0) {
      working = {
        ...working,
        state: { ...working.state, findings: working.state.findings.filter((_, index) => index !== resolvedIndex) }
      };
    } else {
      working = {
        ...working,
        state: {
          ...working.state,
          findings: working.state.findings.slice(0, Math.max(1, working.state.findings.length - 10))
        }
      };
    }
    payload = deflateRawSync(Buffer.from(JSON.stringify(working), 'utf8')).toString('base64url');
  }
  return `<!-- protocol:push:v1:${payload} -->`;
}

export function parsePushHistory(text: string): PushAnalysisState | null {
  const matches = [...text.matchAll(PUSH_MARKER)];
  const last = matches[matches.length - 1];
  if (!last?.[1]) return null;
  try {
    const raw = inflateRawSync(Buffer.from(last[1], 'base64url'), { maxOutputLength: 250_000 }).toString('utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || parsed.version !== 1) return null;
    if (
      typeof parsed.repository !== 'string' ||
      typeof parsed.branch !== 'string' ||
      typeof parsed.commitSha !== 'string' ||
      typeof parsed.analysisVersion !== 'string'
    ) {
      return null;
    }
    const state = parseState(parsed.state);
    if (!state) return null;
    return {
      version: 1,
      repository: parsed.repository,
      branch: parsed.branch,
      commitSha: parsed.commitSha,
      analysisVersion: parsed.analysisVersion,
      state
    };
  } catch {
    return null;
  }
}

export function isTrustedPushCheckRun(run: unknown): boolean {
  if (!isRecord(run)) return false;
  return run.name === PUSH_CHECK_NAME && isTrustedHistoryApp(run.app);
}

export function findPreviousPushState(
  checkRuns: Array<Record<string, unknown>>,
  input: { repository: string; branch: string; analysisVersion: string }
): PushAnalysisState | null {
  for (let index = checkRuns.length - 1; index >= 0; index -= 1) {
    const run = checkRuns[index];
    if (!isTrustedPushCheckRun(run)) continue;
    const output = isRecord(run?.output) ? run.output : null;
    if (!output || typeof output.text !== 'string') continue;
    const history = parsePushHistory(output.text);
    if (!history) continue;
    if (history.repository.toLowerCase() !== input.repository.toLowerCase()) continue;
    if (history.branch !== input.branch) continue;
    if (history.analysisVersion !== input.analysisVersion) continue;
    return history;
  }
  return null;
}

export function existingPushRunForCommit(
  checkRuns: Array<Record<string, unknown>>,
  input: { expectedExternalId?: string; allowAnyVersion?: boolean }
): Record<string, unknown> | null {
  let latest: Record<string, unknown> | null = null;
  for (const run of checkRuns) {
    if (!isTrustedPushCheckRun(run)) continue;
    const externalId = typeof run.external_id === 'string' ? run.external_id : '';
    if (input.allowAnyVersion || (input.expectedExternalId && externalId === input.expectedExternalId)) {
      latest = run;
    }
  }
  return latest;
}

function annotationLevel(finding: Finding): CheckAnnotation['annotation_level'] {
  if (finding.source === 'ai') return 'notice';
  if (finding.severity === 'critical' || finding.severity === 'high') return 'failure';
  if (finding.severity === 'medium') return 'warning';
  return 'notice';
}

export function buildPushAnnotations(input: {
  classified: ClassifiedFinding[];
  diff: DiffIndex;
  contents: Map<string, string>;
  limit: number;
  duplicateSuppression: boolean;
}): CheckAnnotation[] {
  if (input.limit <= 0) return [];
  const ordered = input.classified
    .filter((item) => item.state !== 'resolved' && item.state !== 'persisting' && item.state !== 'false_positive')
    .filter((item) => !(input.duplicateSuppression && item.state === 'existing'))
    .sort((a, b) => {
      const bySeverity = severityRank(a.finding.severity) - severityRank(b.finding.severity);
      if (bySeverity !== 0) return bySeverity;
      if (a.finding.source !== b.finding.source) return a.finding.source === 'deterministic' ? -1 : 1;
      return a.finding.path.localeCompare(b.finding.path) || a.finding.line - b.finding.line;
    });
  const annotations: CheckAnnotation[] = [];
  for (const item of ordered) {
    if (annotations.length >= input.limit) break;
    const finding = item.finding;
    const file = input.diff.files.get(finding.path);
    if (!file || file.status === 'removed') continue;
    if (!Number.isInteger(finding.line) || finding.line <= 0) continue;
    const content = input.contents.get(finding.path);
    const lineCount = content ? content.split(/\r?\n/).length : undefined;
    if (lineCount !== undefined && finding.line > lineCount) continue;
    let endLine = finding.endLine !== undefined && finding.endLine >= finding.line ? finding.endLine : finding.line;
    if (lineCount !== undefined) endLine = Math.min(endLine, lineCount);
    if (endLine < finding.line) endLine = finding.line;
    const classification = finding.source === 'deterministic' ? 'confirmed' : 'advisory';
    const recommendation = finding.recommendation ? ` Recommendation: ${finding.recommendation}` : '';
    annotations.push({
      path: finding.path,
      start_line: finding.line,
      end_line: endLine,
      annotation_level: annotationLevel(finding),
      title: truncate(`${classification} · ${finding.severity} · ${finding.category}`, 200),
      message: truncate(`${finding.description}${recommendation}`, 1000),
      raw_details: truncate(
        `${finding.explanation}\n\nConsequences: ${finding.consequences}\n\nRecommendation: ${finding.recommendation}`,
        2000
      )
    });
  }
  return annotations;
}

function severityLabel(severity: Severity): string {
  return severity.charAt(0).toUpperCase() + severity.slice(1);
}

function describeAI(status: AIStatus): string[] {
  const lines: string[] = [];
  if (!status.enabled) {
    lines.push('- AI: disabled in configuration.');
    return lines;
  }
  if (status.used) {
    const good = [...status.providers].reverse().find((provider) => provider.outcome === 'success');
    lines.push(`- AI: available (${good?.provider ?? 'provider'}${good?.model ? ` / \`${good.model}\`` : ''}). AI findings are advisory and unconfirmed.`);
  } else {
    lines.push('- AI: unavailable for this run. Deterministic analysis still ran. AI findings require human validation and are never confirmed defects.');
    if (status.detail) lines.push(`  - ${status.detail}`);
  }
  for (const provider of status.providers) {
    lines.push(
      `  - \`${provider.provider}\`${provider.model ? ` / \`${provider.model}\`` : ''}: ${provider.outcome}${provider.detail ? ` — ${provider.detail}` : ''}`
    );
  }
  return lines;
}

export interface PushCheckInput {
  repository: string;
  branch: string;
  before: string;
  after: string;
  forced: boolean;
  initial: boolean;
  commits: RelatedCommit[];
  files: PullRequestFile[];
  totalChangedFiles: number;
  analyzedFiles: number;
  classified: ClassifiedFinding[];
  state: ReviewState;
  aiStatus: AIStatus;
  toolStatuses: ToolStatus[];
  complete: boolean;
  incompleteReasons: string[];
  notes: string[];
  analysisVersion: string;
  checkConclusion: 'success' | 'failure' | 'neutral';
  config: ProtocolConfig;
  aiSummary?: string;
}

export function formatPushCheck(input: PushCheckInput): { title: string; summary: string; text: string } {
  const open = input.classified.filter(
    (item) => item.state !== 'resolved' && item.state !== 'false_positive'
  );
  const resolved = input.classified.filter((item) => item.state === 'resolved');
  const confirmed = open.filter((item) => item.finding.source === 'deterministic');
  const advisory = open.filter((item) => item.finding.source === 'ai');
  const counts: Record<Severity, number> = { critical: 0, high: 0, medium: 0, low: 0 };
  for (const item of open) counts[item.finding.severity] += 1;
  const recurring = input.classified.filter((item) => item.state === 'existing' || item.state === 'persisting').length;
  const newCount = input.classified.filter((item) => item.state === 'new').length;
  const regressionCount = input.classified.filter((item) => item.state === 'regression').length;
  const aiText = input.aiStatus.enabled
    ? input.aiStatus.used
      ? `available${input.aiStatus.providers.find((provider) => provider.outcome === 'success')?.provider ? ` (${input.aiStatus.providers.slice().reverse().find((provider) => provider.outcome === 'success')?.provider})` : ''}`
      : 'unavailable'
    : 'disabled';
  const title = `${open.length} open finding(s): ${confirmed.length} confirmed, ${advisory.length} advisory`;
  const summary = truncate(
    `Push range ${shortSha(input.before)}..${shortSha(input.after)} on ${input.repository}@${input.branch}; commits: ${input.commits.length}; files analyzed: ${input.analyzedFiles}/${input.totalChangedFiles}; open: ${open.length} (critical ${counts.critical}, high ${counts.high}, medium ${counts.medium}, low ${counts.low}); confirmed: ${confirmed.length}; advisory: ${advisory.length}; AI: ${aiText}; completeness: ${input.complete ? 'complete' : 'incomplete'}; conclusion: ${input.checkConclusion}.`,
    1_200
  );

  const lines: string[] = [];
  lines.push('## PRØTOCOL Push Analysis');
  lines.push('');
  lines.push(`**Repository:** \`${sanitizeModelText(input.repository, 200)}\` · **Branch:** \`${sanitizeModelText(input.branch, 200)}\``);
  lines.push(
    `**Range:** \`${shortSha(input.before)}..${shortSha(input.after)}\`${input.initial ? ' (initial push)' : ''}${input.forced ? ' · force push' : ''} · **Commits:** ${input.commits.length} · **Files analyzed:** ${input.analyzedFiles}/${input.totalChangedFiles}`
  );
  lines.push(`**Conclusion:** \`${input.checkConclusion}\` · **Completeness:** ${input.complete ? 'complete' : 'incomplete'} · **Analysis version:** \`${input.analysisVersion}\` · **History run:** ${input.state.run}`);
  lines.push('');
  lines.push('Deterministic findings are confirmed matches from configured tools. AI findings are advisory suggestions, not confirmed defects, and need human validation. PRØTOCOL performs static analysis only and does not run analyzed code, scripts, builds, or tests.');
  lines.push('');

  lines.push('### Summary');
  lines.push('');
  lines.push('| Severity | Open confirmed | Open advisory | Total |');
  lines.push('| --- | ---: | ---: | ---: |');
  for (const severity of SEVERITIES) {
    const confirmedCount = confirmed.filter((item) => item.finding.severity === severity).length;
    const advisoryCount = advisory.filter((item) => item.finding.severity === severity).length;
    lines.push(`| ${severityLabel(severity)} | ${confirmedCount} | ${advisoryCount} | ${counts[severity]} |`);
  }
  lines.push('');
  lines.push(`Open: **${open.length}** · Confirmed: **${confirmed.length}** · Advisory: **${advisory.length}** · New: **${newCount}** · Recurring: **${recurring}** · Regressions: **${regressionCount}** · Resolved: **${resolved.length}**`);
  lines.push(`AI availability: **${aiText}** · Failure threshold: \`${input.config.push_analysis.fail_check_on}\` · Minimum severity: \`${input.config.push_analysis.minimum_severity}\``);
  lines.push('');
  if (!input.complete && input.incompleteReasons.length > 0) {
    lines.push('### Incomplete analysis');
    lines.push('');
    for (const reason of input.incompleteReasons) lines.push(`- ${sanitizeModelText(reason, 500)}`);
    lines.push('');
  }
  if (input.notes.length > 0) {
    lines.push('### Notes and limits');
    lines.push('');
    for (const note of input.notes) lines.push(`- ${sanitizeModelText(note, 500)}`);
    lines.push('');
  }
  if (input.aiSummary) {
    lines.push('### AI summary (advisory)');
    lines.push('');
    lines.push(sanitizeModelText(input.aiSummary, 2_000));
    lines.push('');
  }

  if (open.length > 0) {
    lines.push('### Open findings and recommendations');
    lines.push('');
    const ordered = [...open].sort((a, b) => {
      const bySeverity = severityRank(a.finding.severity) - severityRank(b.finding.severity);
      if (bySeverity !== 0) return bySeverity;
      return a.finding.path.localeCompare(b.finding.path) || a.finding.line - b.finding.line;
    });
    const listed = ordered.slice(0, 40);
    for (const item of listed) {
      const finding = item.finding;
      const classification = finding.source === 'deterministic' ? 'confirmed' : 'advisory';
      const stateLabel = item.state === 'existing' || item.state === 'persisting' ? 'recurring' : item.state;
      lines.push(
        `- **${severityLabel(finding.severity)} · ${finding.category} · ${classification} · ${stateLabel}** — \`${sanitizeModelText(finding.path, 200)}:${finding.line}\`: ${sanitizeModelText(finding.description, 300)}`
      );
      lines.push(`  - Recommendation: ${sanitizeModelText(finding.recommendation, 400)}`);
    }
    if (ordered.length > listed.length) {
      lines.push(`- …and ${ordered.length - listed.length} more open finding(s) recorded in push history.`);
    }
    lines.push('');
  }

  if (resolved.length > 0) {
    lines.push('### Resolved findings');
    lines.push('');
    for (const item of resolved.slice(0, 20)) {
      lines.push(
        `- \`${sanitizeModelText(item.finding.path, 200)}:${item.finding.line}\` — ${sanitizeModelText(item.finding.description, 240)}`
      );
    }
    if (resolved.length > 20) lines.push(`- …and ${resolved.length - 20} more resolved finding(s).`);
    lines.push('');
  }

  if (input.commits.length > 0) {
    lines.push('### Commits');
    lines.push('');
    for (const commit of input.commits.slice(0, 25)) {
      const firstLine = commit.message.split(/\r?\n/)[0] ?? '';
      lines.push(`- \`${shortSha(commit.sha)}\` ${sanitizeModelText(firstLine, 200)}`);
    }
    if (input.commits.length > 25) lines.push(`- …and ${input.commits.length - 25} more commit(s).`);
    lines.push('');
  }

  if (input.files.length > 0) {
    lines.push('### Changed files');
    lines.push('');
    for (const file of input.files.slice(0, 50)) {
      const previous = file.previous_filename ? ` ← \`${sanitizeModelText(file.previous_filename, 200)}\`` : '';
      lines.push(`- \`${file.status}\` \`${sanitizeModelText(file.filename, 200)}\`${previous} (+${file.additions}/-${file.deletions})`);
    }
    if (input.files.length > 50) lines.push(`- …and ${input.files.length - 50} more changed file(s).`);
    lines.push('');
  }

  lines.push('### Analysis tools');
  lines.push('');
  for (const tool of input.toolStatuses) {
    lines.push(`- \`${sanitizeModelText(tool.name, 80)}\`: ${tool.status}${tool.detail ? ` — ${sanitizeModelText(tool.detail, 300)}` : ''}`);
  }
  lines.push(...describeAI(input.aiStatus));
  lines.push('');
  lines.push('### Recommended actions');
  lines.push('');
  const actions: string[] = [];
  if (open.some((item) => item.finding.source === 'deterministic' && (item.finding.severity === 'critical' || item.finding.severity === 'high'))) {
    actions.push('Review and fix confirmed critical/high findings in the push range, or record a justified exception with a fingerprint.');
  }
  if (advisory.length > 0) actions.push('Validate advisory AI findings against the code and tests before acting on them.');
  if (resolved.length > 0) actions.push('Confirm that resolved findings stay fixed in later pushes; reappearance is tracked as a regression.');
  if (!input.complete) actions.push('Review the incomplete-analysis reasons. A neutral check does not mean the push is clean.');
  if (actions.length === 0) actions.push('No blocking action is required by this push analysis. Continue normal review and testing.');
  for (const action of actions) lines.push(`- ${action}`);
  lines.push('');
  lines.push('---');
  lines.push('<sub>PRØTOCOL push analysis is advisory static analysis. It never checks out or executes analyzed commit code, scripts, dependencies, builds, or tests, and it does not modify analyzed files.</sub>');
  lines.push('');

  const history: PushAnalysisState = {
    version: 1,
    repository: input.repository,
    branch: input.branch,
    commitSha: input.after,
    analysisVersion: input.analysisVersion,
    state: input.state
  };
  const marker = encodePushHistory(history);
  const body = truncate(lines.join('\n'), Math.max(1_000, 64_000 - marker.length));
  return { title, summary, text: `${body}\n${marker}` };
}
