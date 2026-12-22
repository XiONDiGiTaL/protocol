import { deflateRawSync, inflateRawSync } from 'node:zlib';
import {
  CATEGORIES,
  SEVERITIES,
  severityRank,
  type Category,
  type ClassifiedFinding,
  type ExistingCheck,
  type Finding,
  type IssueMarker,
  type ReviewState,
  type ReviewStateFinding,
  type Severity,
  type ReviewOutcome,
  type AIStatus,
  type ToolStatus
} from './types.js';
import type { ProtocolConfig } from './config.js';
import {
  base64UrlDecode,
  base64UrlEncode,
  isRecord,
  sanitizeModelText,
  shortSha,
  truncate
} from './util.js';

const STATE_MARKER = /<!--\s*protocol:state:(v[12]):([A-Za-z0-9_-]+)\s*-->/g;
const ISSUE_MARKER = /<!--\s*protocol:issue:v1:([A-Za-z0-9_-]+)\s*-->/g;
export const INTELLIGENCE_MARKER = '<!-- protocol:intelligence:v1 -->';
export const PR_SUMMARY_MARKER = '<!-- protocol:pr-summary:v1 -->';

export const PROTOCOL_REVIEWS_APP_ID = 6325744;
export const PROTOCOL_REVIEWS_APP_SLUG = 'protocol-reviews';
export const PROTOCOL_REVIEWS_BOT_LOGIN = 'protocol-reviews[bot]';
export const LEGACY_ACTIONS_APP_ID = 15368;
export const LEGACY_ACTIONS_APP_SLUG = 'github-actions';
export const LEGACY_ACTIONS_BOT_LOGIN = 'github-actions[bot]';

function matchesExpectedApp(
  app: unknown,
  expectedId: number,
  expectedSlug: string,
  allowMissing: boolean
): boolean {
  if (app === undefined || app === null) return allowMissing;
  if (!isRecord(app)) return false;
  const id = typeof app.id === 'number' && Number.isInteger(app.id) ? app.id : undefined;
  const slug = typeof app.slug === 'string' ? app.slug : undefined;
  if (id === undefined && slug === undefined) return false;
  if (id !== undefined && id !== expectedId) return false;
  if (slug !== undefined && slug !== expectedSlug) return false;
  return true;
}

export function isTrustedGitHubAuthor(
  user: unknown,
  trustedLogin?: string | null,
  performedViaGitHubApp?: unknown
): boolean {
  const record = isRecord(user) ? user : {};
  const login = typeof record.login === 'string' ? record.login : '';
  const type = typeof record.type === 'string' ? record.type : '';
  if (!login) return false;
  if (login === PROTOCOL_REVIEWS_BOT_LOGIN) {
    return (
      type === 'Bot' &&
      matchesExpectedApp(performedViaGitHubApp, PROTOCOL_REVIEWS_APP_ID, PROTOCOL_REVIEWS_APP_SLUG, true)
    );
  }
  if (login === LEGACY_ACTIONS_BOT_LOGIN) {
    return (
      type === 'Bot' &&
      matchesExpectedApp(performedViaGitHubApp, LEGACY_ACTIONS_APP_ID, LEGACY_ACTIONS_APP_SLUG, true)
    );
  }
  if (type === 'Bot' || login.endsWith('[bot]')) return false;
  return Boolean(trustedLogin && login === trustedLogin);
}

export function isTrustedHistoryApp(app: unknown): boolean {
  if (!isRecord(app)) return false;
  const id = typeof app.id === 'number' && Number.isInteger(app.id) ? app.id : undefined;
  const slug = typeof app.slug === 'string' ? app.slug : undefined;
  if (id === PROTOCOL_REVIEWS_APP_ID) return slug === undefined || slug === PROTOCOL_REVIEWS_APP_SLUG;
  if (slug === PROTOCOL_REVIEWS_APP_SLUG) return id === undefined || id === PROTOCOL_REVIEWS_APP_ID;
  if (id === LEGACY_ACTIONS_APP_ID) return slug === undefined || slug === LEGACY_ACTIONS_APP_SLUG;
  if (slug === LEGACY_ACTIONS_APP_SLUG) return id === undefined || id === LEGACY_ACTIONS_APP_ID;
  return false;
}

export function encodeStateMarker(state: ReviewState): string {
  let working = compactState(state);
  let payload = deflateRawSync(Buffer.from(JSON.stringify(working), 'utf8')).toString('base64url');
  while (payload.length > 28_000 && working.findings.length > 1) {
    const resolvedIndex = working.findings.findIndex((item) => item.status === 'resolved');
    if (resolvedIndex >= 0) {
      working = { ...working, findings: working.findings.filter((_, index) => index !== resolvedIndex) };
    } else {
      working = {
        ...working,
        findings: working.findings.map((item) => ({
          ...item,
          description: truncate(item.description, 160),
          recommendation: truncate(item.recommendation, 160)
        }))
      };
      const secondPass = deflateRawSync(Buffer.from(JSON.stringify(working), 'utf8')).toString('base64url');
      if (secondPass.length <= 28_000) {
        payload = secondPass;
        break;
      }
      working = { ...working, findings: working.findings.slice(0, Math.max(1, working.findings.length - 10)) };
    }
    payload = deflateRawSync(Buffer.from(JSON.stringify(working), 'utf8')).toString('base64url');
  }
  return `<!-- protocol:state:v2:${payload} -->`;
}

function compactState(state: ReviewState): ReviewState {
  return {
    ...state,
    findings: state.findings.slice(0, 100).map((item) => ({
      ...item,
      description: truncate(item.description, 500),
      recommendation: truncate(item.recommendation, 500)
    }))
  };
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
    ...(value.classification === 'confirmed' || value.classification === 'advisory'
      ? { classification: value.classification }
      : {}),
    ...(value.verification === 'verified' || value.verification === 'unverified'
      ? { verification: value.verification }
      : {}),
    firstSeenSha: value.firstSeenSha,
    lastSeenSha: value.lastSeenSha,
    status: value.status,
    ...(value.regression === true ? { regression: true } : {})
  };
}

export function parseStateMarker(body: string): ReviewState | null {
  const matches = [...body.matchAll(STATE_MARKER)];
  const last = matches[matches.length - 1];
  if (!last?.[1] || !last[2]) return null;
  try {
    const raw =
      last[1] === 'v2'
        ? inflateRawSync(Buffer.from(last[2], 'base64url'), { maxOutputLength: 250_000 }).toString('utf8')
        : base64UrlDecode(last[2]);
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || parsed.version !== 1) return null;
    if (typeof parsed.headSha !== 'string' || typeof parsed.reviewedAt !== 'string') return null;
    if (!Array.isArray(parsed.findings)) return null;
    const findings = parsed.findings
      .map(parseStateFinding)
      .filter((item): item is ReviewStateFinding => item !== null);
    return {
      version: 1,
      headSha: parsed.headSha,
      reviewedAt: parsed.reviewedAt,
      run: typeof parsed.run === 'number' && Number.isInteger(parsed.run) ? parsed.run : 1,
      findings,
      ...(typeof parsed.draft === 'boolean' ? { draft: parsed.draft } : {})
    };
  } catch {
    return null;
  }
}

export function findLatestReviewState(
  reviews: Array<Record<string, unknown>>,
  trustedLogin?: string | null
): ReviewState | null {
  for (let index = reviews.length - 1; index >= 0; index -= 1) {
    const review = reviews[index];
    if (!review || typeof review.body !== 'string') continue;
    if (!isTrustedGitHubAuthor(review.user, trustedLogin, review.performed_via_github_app)) continue;
    const state = parseStateMarker(review.body);
    if (state) return state;
  }
  return null;
}

export function encodeIssueMarker(marker: IssueMarker): string {
  const payload = base64UrlEncode(JSON.stringify(marker));
  return `<!-- protocol:issue:v1:${payload} -->`;
}

export function parseIssueMarker(body: string): IssueMarker | null {
  const matches = [...body.matchAll(ISSUE_MARKER)];
  const last = matches[matches.length - 1];
  if (!last?.[1]) return null;
  try {
    const parsed: unknown = JSON.parse(base64UrlDecode(last[1]));
    if (!isRecord(parsed) || parsed.version !== 1) return null;
    if (typeof parsed.issue !== 'number' || !Array.isArray(parsed.labels)) return null;
    return {
      version: 1,
      issue: parsed.issue,
      labels: parsed.labels.filter((label): label is string => typeof label === 'string'),
      ...(typeof parsed.component === 'string' ? { component: parsed.component } : {}),
      ...(typeof parsed.summary === 'string' ? { summary: parsed.summary } : {}),
      classifiedAt: typeof parsed.classifiedAt === 'string' ? parsed.classifiedAt : '',
      sha: typeof parsed.sha === 'string' ? parsed.sha : ''
    };
  } catch {
    return null;
  }
}

export function findIssueMarker(comments: Array<Record<string, unknown>>): IssueMarker | null {
  for (const comment of comments) {
    if (typeof comment.body !== 'string') continue;
    const marker = parseIssueMarker(comment.body);
    if (marker) return marker;
  }
  return null;
}

function severityLabel(severity: Severity): string {
  return severity.charAt(0).toUpperCase() + severity.slice(1);
}

function sourceLabel(source: Finding['source']): string {
  return source === 'deterministic' ? 'deterministic tool' : 'AI suggestion (unverified)';
}

function verificationLabel(finding: Pick<Finding, 'source' | 'verification'>): string {
  if (finding.verification === 'unverified') return 'unverified';
  if (finding.verification === 'verified') return 'verified';
  return finding.source === 'deterministic' ? 'verified' : 'unverified';
}

function fencedBlock(content: string, language: string): string {
  let fence = '```';
  while (content.includes(fence)) fence += '`';
  return `${fence}${language}\n${content}\n${fence}`;
}

export function formatInlineComment(classified: ClassifiedFinding): string {
  const { finding } = classified;
  const lines: string[] = [];
  const badge = finding.source === 'deterministic' ? 'deterministic finding · verified' : 'AI suggestion · unverified';
  lines.push(`**${severityLabel(finding.severity)} · ${finding.category} · ${badge}**`);
  if (classified.state === 'regression') {
    lines.push('', '**Regression:** this finding was previously reported as resolved.');
  }
  lines.push('', finding.description, '', finding.explanation);
  lines.push('', `**Consequences:** ${finding.consequences}`);
  lines.push('', `**Recommendation:** ${finding.recommendation}`);
  lines.push('', `**Confidence:** ${Math.round(finding.confidence * 100)}%${finding.ruleId ? ` · Rule: \`${sanitizeModelText(finding.ruleId, 120)}\`` : ''}`);
  lines.push('', `**Verification:** ${verificationLabel(finding)}${finding.verification === 'unverified' || (finding.verification === undefined && finding.source === 'ai') ? '. AI-generated evidence and line references must be validated against the code and tests.' : ' against the matched changed line.'}`);
  if (finding.evidence) {
    const evidence = sanitizeModelText(finding.evidence, 400);
    if (evidence) lines.push('', '**Evidence / observed code:**', '', fencedBlock(evidence, 'text'));
  }
  if (finding.suggestedPatch) {
    lines.push('', '<details><summary>Suggested patch (review before applying)</summary>', '', fencedBlock(finding.suggestedPatch, 'diff'), '', '</details>');
  }
  lines.push(
    '',
    `<sub>Line and file were validated against the pull request diff before posting. Fingerprint: \`${finding.fingerprint}\`</sub>`
  );
  return truncate(lines.join('\n'), 12_000);
}

function checkEmoji(conclusion: string | null): string {
  if (!conclusion) return 'pending';
  if (['success', 'neutral', 'skipped'].includes(conclusion)) return conclusion;
  if (['failure', 'cancelled', 'timed_out', 'action_required', 'startup_failure'].includes(conclusion)) return conclusion;
  return conclusion;
}

function describeStatus(status: ToolStatus): string {
  const detail = status.detail ? ` — ${sanitizeModelText(status.detail, 300)}` : '';
  return `\`${status.name}\`: ${status.status}${detail}`;
}

function describeAIStatus(status: AIStatus, options: { findingsCount?: number } = {}): string[] {
  const lines: string[] = [];
  if (!status.enabled) {
    lines.push('- AI: disabled in configuration.');
    return lines;
  }
  if (status.skipped) {
    lines.push(`- AI: skipped${status.detail ? ` - ${sanitizeModelText(status.detail, 300)}` : ''}. AI analysis did not run.`);
    return lines;
  }
  if (status.used) {
    const good = [...status.providers].reverse().find((provider) => provider.outcome === 'success');
    const findingsPart =
      options.findingsCount === undefined
        ? 'completed'
        : options.findingsCount > 0
          ? 'completed with findings'
          : 'completed with no findings';
    lines.push(`- AI: ${findingsPart} (${good?.provider ?? 'provider'}${good?.model ? ` / \`${good.model}\`` : ''}).`);
    if (status.detail) lines.push(`  - ${sanitizeModelText(status.detail, 300)}`);
  } else {
    const protocolFailure = status.providers.some(
      (provider) => provider.outcome === 'invalid_response' && provider.cause === 'protocol'
    );
    lines.push(
      `- AI: ${protocolFailure ? 'failed' : 'unavailable'} for this run. Deterministic analysis ran independently. AI findings require human validation and are not confirmed defects.`
    );
    if (status.detail) lines.push(`  - ${sanitizeModelText(status.detail, 300)}`);
  }
  for (const provider of status.providers) {
    const causeLabel =
      provider.cause === 'provider'
        ? 'provider-imposed'
        : provider.cause === 'configuration'
          ? 'configuration'
          : provider.cause === 'protocol'
            ? 'PRØTOCOL validation'
            : 'status';
    lines.push(
      `  - \`${provider.provider}\`${provider.model ? ` / \`${provider.model}\`` : ''}: ${provider.outcome}${provider.outcome === 'success' ? '' : ` (${causeLabel})`}${provider.detail ? ` - ${sanitizeModelText(provider.detail, 300)}` : ''}`
    );
  }
  return lines;
}

export function formatReviewSummary(input: {
  classified: ClassifiedFinding[];
  state: ReviewState;
  headSha: string;
  aiStatus: AIStatus;
  toolStatuses: ToolStatus[];
  checks: ExistingCheck[];
  config: ProtocolConfig;
  aiSummary?: string;
  reviewEvent: string;
  checkConclusion: string;
  skippedSensitive: string[];
  outcome?: ReviewOutcome;
  draft?: boolean;
  incompleteReasons?: string[];
  blockedReasons?: string[];
  headRepositoryNotes?: string[];
  securitySensitiveChanges?: string[];
  skippedBinaryFiles?: string[];
  repository?: string;
  pullNumber?: number;
  changedFiles?: number;
  retrievedFiles?: number;
  analyzedFiles?: number;
}): string {
  const { classified, state, headSha, config } = input;
  const open = classified.filter((item) => item.state !== 'resolved' && item.state !== 'false_positive');
  const resolved = classified.filter((item) => item.state === 'resolved');
  const knownFalsePositives = state.findings.filter((item) => item.status === 'false_positive').length;
  const counts = Object.fromEntries(SEVERITIES.map((severity) => [severity, 0])) as Record<Severity, number>;
  for (const item of open) counts[item.finding.severity] += 1;
  const newCount = classified.filter((item) => item.state === 'new').length;
  const existingCount = classified.filter((item) => item.state === 'existing' || item.state === 'persisting').length;
  const regressionCount = classified.filter((item) => item.state === 'regression').length;
  const aiCount = open.filter((item) => item.finding.source === 'ai').length;
  const deterministicCount = open.filter((item) => item.finding.source === 'deterministic').length;
  const verifiedCount = open.filter((item) => verificationLabel(item.finding) === 'verified').length;
  const unverifiedCount = open.length - verifiedCount;

  const lines: string[] = [];
  lines.push('## PRØTOCOL Review');
  lines.push('');
  if (input.repository || input.pullNumber !== undefined) {
    const locationParts: string[] = [];
    if (input.repository) locationParts.push(`**Repository:** \`${sanitizeModelText(input.repository, 200)}\``);
    if (input.pullNumber !== undefined) locationParts.push(`**Pull request:** #${input.pullNumber}`);
    lines.push(locationParts.join(' · '));
  }
  lines.push(`**Reviewed commit:** \`${shortSha(headSha)}\` · **Review run:** ${state.run}`);
  if (input.outcome || input.draft) {
    const meta: string[] = [];
    if (input.outcome) meta.push(`**Analysis outcome:** \`${input.outcome}\``);
    if (input.draft) meta.push('**Pull request state:** Draft');
    lines.push(meta.join(' · '));
  }
  const noChangedFiles = input.changedFiles === 0;
  const outcomeLabel = noChangedFiles
    ? 'No changed files to analyze'
    : input.outcome === 'blocked'
      ? 'Analysis blocked; results are limited'
      : input.outcome === 'incomplete'
        ? 'Analysis incomplete; results are limited'
        : open.length === 0
          ? 'No actionable findings detected'
          : `${open.length} open finding(s)`;
  lines.push(
    `**Outcome:** ${outcomeLabel} · Review event: \`${input.reviewEvent}\` · Check: \`${input.checkConclusion}\``
  );
  if (input.changedFiles !== undefined) {
    lines.push(
      `**Files:** ${input.changedFiles} changed · ${input.retrievedFiles ?? 0} content retrieved · ${input.analyzedFiles ?? 0} analyzed by deterministic scans`
    );
  }
  if (open.length === 0) {
    lines.push('');
    if (noChangedFiles) {
      lines.push('This pull request has no changed files to analyze. No code review or AI review was performed, and no conclusion should be drawn about implementation correctness.');
    } else if (input.outcome === 'blocked') {
      lines.push('Analysis was blocked before all checks could run. No conclusion should be drawn about files or checks that could not be inspected.');
    } else if (input.outcome === 'incomplete') {
      lines.push('Analysis was incomplete. No conclusion should be drawn about files, tools, or AI checks that could not run.');
    } else {
      lines.push('No actionable issues were identified in this review. This does not guarantee that the code is bug-free.');
    }
  }
  lines.push('');
  lines.push('Deterministic findings come from tools or rules and are verified matches against validated file references. AI findings are suggestions, not confirmed defects; they are unverified and need human validation.');
  if (config.pull_requests.review.duplicate_suppression) {
    lines.push('Previously reported open findings are not posted as duplicate inline comments. Resolved findings are tracked across commits.');
  }
  lines.push('');

  lines.push('### Findings by severity');
  lines.push('');
  lines.push('| Severity | Open |');
  lines.push('| --- | ---: |');
  for (const severity of SEVERITIES) {
    lines.push(`| ${severityLabel(severity)} | ${counts[severity]} |`);
  }
  lines.push('');
  lines.push(
    `New: **${newCount}** · Previously reported: **${existingCount}** · Regressions: **${regressionCount}** · Deterministic open: **${deterministicCount}** · AI open: **${aiCount}** · Verified open: **${verifiedCount}** · Unverified open: **${unverifiedCount}** · Known false positives suppressed: **${knownFalsePositives}**`
  );
  lines.push('');

  if (input.aiSummary) {
    lines.push('### AI review summary');
    lines.push('');
    lines.push(sanitizeModelText(input.aiSummary, 2_000));
    lines.push('');
  }

  if (open.length > 0) {
    lines.push('### Open findings');
    lines.push('');
    const ordered = [...open].sort((a, b) => {
      const bySeverity = severityRank(a.finding.severity) - severityRank(b.finding.severity);
      if (bySeverity !== 0) return bySeverity;
      return a.finding.path.localeCompare(b.finding.path) || a.finding.line - b.finding.line;
    });
    const listed = ordered.slice(0, 40);
    for (const item of listed) {
      const { finding } = item;
      const tag = sanitizeModelText(
        `${severityLabel(finding.severity)} · ${finding.category} · ${sourceLabel(finding.source)} · ${verificationLabel(finding)}${item.state === 'regression' ? ' · regression' : ''}${finding.inline ? '' : ' · summary only'}`,
        160
      );
      lines.push(`- **${tag}** - \`${sanitizeModelText(finding.path, 200)}:${finding.line}\`: ${sanitizeModelText(finding.description, 300)}`);
      if (finding.evidence) {
        lines.push(`  - Evidence: ${sanitizeModelText(finding.evidence, 240)}`);
      }
    }
    if (ordered.length > listed.length) {
      lines.push(`- …and ${ordered.length - listed.length} more finding(s) in the repository review history.`);
    }
    lines.push('');
  }

  if (resolved.length > 0) {
    lines.push('### Resolved since the previous review');
    lines.push('');
    for (const item of resolved.slice(0, 20)) {
      const finding = item.finding;
      lines.push(`- \`${sanitizeModelText(finding.path, 200)}:${finding.line}\` — ${sanitizeModelText(finding.description, 240)}`);
    }
    if (resolved.length > 20) lines.push(`- …and ${resolved.length - 20} more resolved finding(s).`);
    lines.push('');
  }

  lines.push('### Tests and existing checks');
  lines.push('');
  if (input.checks.length === 0) {
    lines.push('- No existing check runs were visible on this commit when the review ran.');
  } else {
    for (const check of input.checks.slice(0, 25)) {
      lines.push(`- ${sanitizeModelText(check.name, 120)}: ${check.status}/${checkEmoji(check.conclusion)}`);
    }
    if (input.checks.length > 25) lines.push(`- …and ${input.checks.length - 25} more check(s).`);
  }
  lines.push('PRØTOCOL does not run untrusted pull request code. It reports the existing CI check runs it can see for the reviewed commit.');
  lines.push('');

  lines.push('### Analysis status');
  lines.push('');
  for (const tool of input.toolStatuses) lines.push(`- ${describeStatus(tool)}`);
  lines.push(...describeAIStatus(input.aiStatus, { findingsCount: aiCount }));
  if (input.skippedSensitive.length > 0) {
    lines.push(`- Sensitive file content was omitted from the AI prompt: ${input.skippedSensitive.slice(0, 10).map((path) => `\`${sanitizeModelText(path, 120)}\``).join(', ')}${input.skippedSensitive.length > 10 ? ', …' : ''}`);
  }
  for (const note of (input.headRepositoryNotes ?? []).slice(0, 10)) {
    lines.push(`- ${sanitizeModelText(note, 300)}`);
  }
  lines.push('');

  if ((input.incompleteReasons?.length ?? 0) > 0 || (input.blockedReasons?.length ?? 0) > 0) {
    lines.push('### Analysis completeness');
    lines.push('');
    lines.push(`- Analysis outcome: \`${input.outcome ?? (input.blockedReasons?.length ? 'blocked' : 'incomplete')}\``);
    for (const reason of [...(input.blockedReasons ?? []), ...(input.incompleteReasons ?? [])].slice(0, 20)) {
      lines.push(`- ${sanitizeModelText(reason, 300)}`);
    }
    lines.push('');
  }

  if ((input.securitySensitiveChanges?.length ?? 0) > 0) {
    lines.push('### Security-sensitive changes');
    lines.push('');
    for (const changedPath of input.securitySensitiveChanges!.slice(0, 20)) {
      lines.push(`- \`${sanitizeModelText(changedPath, 200)}\``);
    }
    if (input.securitySensitiveChanges!.length > 20) {
      lines.push(`- …and ${input.securitySensitiveChanges!.length - 20} more security-sensitive file(s).`);
    }
    lines.push('');
  }

  if ((input.skippedBinaryFiles?.length ?? 0) > 0) {
    lines.push('### Binary files');
    lines.push('');
    lines.push(`- Binary files are listed but not content-scanned: ${input.skippedBinaryFiles!.slice(0, 10).map((filePath) => `\`${sanitizeModelText(filePath, 120)}\``).join(', ')}${input.skippedBinaryFiles!.length > 10 ? ', …' : ''}`);
    lines.push('');
  }

  lines.push('### Areas needing human attention');
  lines.push('');
  const attention: string[] = [];
  if (input.draft) attention.push('Draft pull request: review is advisory and approval is withheld until the pull request is marked ready for review.');
  if (input.outcome === 'blocked') attention.push('Analysis was blocked by an environmental or permission limitation; review results are limited to the checks that could run.');
  else if (input.outcome === 'incomplete') attention.push('Analysis was incomplete; review results cover only the checks and files that could be inspected.');
  if ((input.securitySensitiveChanges?.length ?? 0) > 0) attention.push(`${input.securitySensitiveChanges!.length} security-sensitive file(s) changed; review them before merge.`);
  const critical = open.filter((item) => item.finding.severity === 'critical').length;
  const high = open.filter((item) => item.finding.severity === 'high').length;
  if (critical > 0) attention.push(`${critical} critical finding(s) require attention before merge.`);
  if (high > 0) attention.push(`${high} high-severity finding(s) require attention before merge.`);
  if (aiCount > 0) attention.push(`${aiCount} AI suggestion(s) need validation against the code and tests.`);
  const failedChecks = input.checks.filter((check) => ['failure', 'timed_out', 'action_required', 'startup_failure'].includes(check.conclusion ?? ''));
  if (failedChecks.length > 0) attention.push(`${failedChecks.length} existing check(s) did not pass: ${failedChecks.slice(0, 5).map((check) => check.name).join(', ')}.`);
  if (input.changedFiles === 0) attention.push('No changed files were returned for this pull request; no implementation review was performed.');
  else if (input.aiStatus.skipped && input.aiStatus.enabled) attention.push(`AI analysis was skipped (${sanitizeModelText(input.aiStatus.detail ?? 'stage did not run', 200)}); deterministic results cover only the tools that ran.`);
  else if (!input.aiStatus.used && input.aiStatus.enabled) attention.push('AI analysis was unavailable; deterministic results are complete for the tools that ran, but AI review is missing.');
  const failedTools = input.toolStatuses.filter((tool) => tool.status === 'failed');
  if (failedTools.length > 0) attention.push(`Analysis tool failure(s): ${failedTools.map((tool) => tool.name).join(', ')}.`);
  if (attention.length === 0) attention.push('No extra human attention flags beyond the findings above.');
  for (const item of attention) lines.push(`- ${item}`);
  lines.push('');
  lines.push('---');
  lines.push(`<sub>PRØTOCOL analysis is advisory. No pull request was merged and no suggested patch was committed automatically.</sub>`);
  lines.push('');
  const marker = encodeStateMarker(state);
  const body = truncate(lines.join('\n'), Math.max(1_000, 63_000 - marker.length));
  return `${body}\n${marker}`;
}

export type PrSummaryStatus = 'in_progress' | 'clean' | 'changes_required' | 'warning';

export function formatPrSummaryComment(input: {
  status: PrSummaryStatus;
  emoji: string;
  headSha?: string;
  run?: number;
  reviewEvent?: string;
  checkConclusion?: string;
  changesRequired?: boolean;
  counts?: Record<Severity, number>;
  openCount?: number;
  reviewUrl?: string;
  analysisOutcome?: ReviewOutcome;
  draft?: boolean;
  incompleteReasons?: string[];
  blockedReasons?: string[];
}): string {
  const lines: string[] = [];
  const emoji = input.emoji;
  if (input.status === 'in_progress') {
    lines.push(`## ${emoji} PRØTOCOL Review — Analysis underway`, '');
    lines.push(
      input.headSha
        ? `**Commit:** \`${shortSha(input.headSha)}\`${input.run ? ` · **Review run:** ${input.run}` : ''}`
        : 'PRØTOCOL is analyzing this pull request.'
    );
    lines.push('', 'The detailed review and inline findings will appear on this pull request when analysis finishes.', '');
    lines.push(PR_SUMMARY_MARKER);
    return lines.join('\n');
  }

  const title =
    input.analysisOutcome === 'blocked'
      ? 'Analysis blocked'
      : input.analysisOutcome === 'incomplete'
        ? 'Analysis incomplete'
        : input.status === 'clean'
          ? 'No actionable findings detected'
          : input.status === 'warning'
            ? 'Warnings only'
            : input.changesRequired
              ? 'Changes required'
              : 'Changes recommended';
  lines.push(`## ${emoji} PRØTOCOL Review — ${title}${input.draft ? ' (draft)' : ''}`, '');
  const meta: string[] = [];
  if (input.headSha) meta.push(`**Reviewed commit:** \`${shortSha(input.headSha)}\``);
  if (input.run) meta.push(`**Review run:** ${input.run}`);
  if (input.reviewEvent) meta.push(`**Review event:** \`${input.reviewEvent}\``);
  if (input.checkConclusion) meta.push(`**Check:** \`${input.checkConclusion}\``);
  if (meta.length > 0) lines.push(meta.join(' · '), '');

  const reviewLink =
    input.reviewUrl && /^https?:\/\//i.test(input.reviewUrl)
      ? `[detailed review and inline findings](${input.reviewUrl})`
      : 'PRØTOCOL review on this pull request';

  if (input.draft) {
    lines.push(
      'This pull request is a draft. Review results are advisory, and approval is withheld until the pull request is marked ready for review.',
      ''
    );
  }
  if (input.analysisOutcome === 'blocked' || input.analysisOutcome === 'incomplete') {
    const reasons = [...(input.blockedReasons ?? []), ...(input.incompleteReasons ?? [])]
      .slice(0, 5)
      .map((reason) => `- ${sanitizeModelText(reason, 240)}`);
    lines.push(
      input.analysisOutcome === 'blocked'
        ? 'PRØTOCOL could not complete all configured checks because of an environmental or permission limitation. These results only reflect the checks that actually ran.'
        : 'PRØTOCOL could not inspect every configured input. These results only reflect the checks that actually ran and should not be treated as a clean pass.',
      '',
      ...(reasons.length > 0 ? [...reasons, ''] : [])
    );
  }
  if (input.status === 'clean' && input.analysisOutcome !== 'blocked' && input.analysisOutcome !== 'incomplete') {
    lines.push(
      'No actionable issues were identified in this review. This review does not guarantee that the code is bug-free.',
      ''
    );
  } else if (input.status === 'changes_required') {
    lines.push(
      `Changes are ${input.changesRequired ? 'required' : 'recommended'} before merge. Findings are classified by severity below. See the ${reviewLink} for details.`,
      ''
    );
  } else if (input.analysisOutcome !== 'blocked' && input.analysisOutcome !== 'incomplete') {
    lines.push(
      'Only lower-severity concerns or non-blocking recommendations were identified. No critical or high-severity blocking defects were detected by the review. See the ' +
        reviewLink +
        ' for details.',
      ''
    );
  }

  if (input.counts) {
    lines.push('| Severity | Open |', '| --- | ---: |');
    for (const severity of SEVERITIES) {
      lines.push(`| ${severityLabel(severity)} | ${input.counts[severity]} |`);
    }
    lines.push('');
  }
  if (input.openCount !== undefined) {
    lines.push(`**Open findings:** ${input.openCount}`, '');
  }
  lines.push('PRØTOCOL analysis is advisory. Native GitHub review decisions remain separate from reactions.', '');
  lines.push(PR_SUMMARY_MARKER);
  return lines.join('\n');
}

export function formatIssueClassificationComment(input: {
  labels: string[];
  marker: IssueMarker;
  summary?: string;
}): string {
  const labelList = input.labels.map((label) => `\`${label}\``).join(', ');
  const plural = input.labels.length === 1 ? 'label' : 'labels';
  const reason = input.summary ? ` based on the issue report: ${sanitizeModelText(input.summary, 400)}` : ' based on the reported problem.';
  const lines = [
    `PRØTOCOL classified this issue with the ${plural} ${labelList}${reason.endsWith('.') ? reason : `${reason}.`}`,
    '',
    '<sub>Automatic classification of this newly opened issue only. This comment does not diagnose or resolve the issue.</sub>',
    '',
    encodeIssueMarker(input.marker)
  ];
  return lines.join('\n');
}

export function formatToolLine(status: ToolStatus): string {
  return describeStatus(status);
}

export function formatCleanedPath(path: string): string {
  return sanitizeModelText(path, 200);
}
