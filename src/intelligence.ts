import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { ProtocolConfig } from './config.js';
import type { GitHubClient } from './github.js';
import type { Logger } from './logger.js';
import {
  runIntelligenceAI,
  type ValidatedIntelligenceOutput
} from './ai/intelligence.js';
import {
  describeAIStatus,
  isOperationEnabled,
  type AIProviderManager
} from './ai/provider.js';
import {
  INTELLIGENCE_MARKER,
  findIssueMarker,
  findLatestReviewState
} from './reporting.js';
import {
  severityRank,
  type AIStatus,
  type FindingSource,
  type IssueInfo,
  type IssueMarker,
  type PullRequestInfo,
  type ReviewStateFinding,
  type Severity
} from './types.js';
import {
  errorMessage,
  normalizeComponent,
  normalizeWhitespace,
  shortSha
} from './util.js';

export const INTELLIGENCE_REPORT_TITLE = '[PRØTOCOL] Repository Intelligence';

export interface RunIntelligenceOptions {
  client: GitHubClient;
  config: ProtocolConfig;
  owner: string;
  repo: string;
  logger: Logger;
  stateDir?: string;
  reportPath?: string;
  now?: Date;
  secrets?: string[];
  apiKeyInput?: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  sleepFn?: (ms: number) => Promise<void>;
  aiManager?: AIProviderManager;
}

export interface RunIntelligenceResult {
  skipped: boolean;
  reason?: string;
  reportPath?: string;
  markdown?: string;
  reportIssueUrl?: string;
  aiStatus?: AIStatus;
  summary: {
    issuesScanned: number;
    prsScanned: number;
    classifiedIssues: number;
    reviewedPrs: number;
    issuePatterns: number;
    reviewPatterns: number;
    unresolvedSecurity: number;
    relationships: number;
    regressions: number;
  };
}

interface IssueRecord {
  number: number;
  title: string;
  body: string;
  labels: string[];
  classificationLabels: string[];
  component: string;
  summary: string;
  url: string;
  createdAt: string;
  marker: IssueMarker | null;
  tokens: Set<string>;
}

interface ReviewOccurrence {
  prNumber: number;
  prUrl: string;
  finding: ReviewStateFinding;
  component: string;
}

interface PrRecord {
  number: number;
  title: string;
  body: string;
  url: string;
  headSha: string;
  occurrences: ReviewOccurrence[];
  regressions: ReviewOccurrence[];
  hasState: boolean;
}

interface IssuePattern {
  label: string;
  component: string;
  issues: IssueRecord[];
  similarity?: number;
  sharedTerms: string[];
}

interface ReviewPattern {
  key: string;
  rule: string;
  category: string;
  severity: Severity;
  source: FindingSource;
  component: string;
  occurrences: ReviewOccurrence[];
  distinctPrs: number;
}

interface Relationship {
  issueNumber: number;
  prNumber: number;
}

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'when', 'then', 'than', 'into', 'onto',
  'have', 'has', 'had', 'was', 'were', 'are', 'but', 'not', 'you', 'your', 'its', 'it', 'can',
  'could', 'would', 'should', 'does', 'did', 'use', 'using', 'used', 'after', 'before', 'while',
  'there', 'their', 'they', 'them', 'application', 'app', 'issue', 'issues', 'error', 'errors'
]);

export function tokenizeText(text: string): Set<string> {
  const words = text.toLowerCase().match(/[a-z0-9_./-]{3,}/g) ?? [];
  return new Set(words.filter((word) => !STOP_WORDS.has(word)));
}

export function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 0;
  let intersection = 0;
  for (const value of a) {
    if (b.has(value)) intersection += 1;
  }
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function sharedTerms(a: Set<string>, b: Set<string>, limit = 8): string[] {
  return [...a].filter((value) => b.has(value)).slice(0, limit);
}

export function inferIssueComponent(issue: {
  title: string;
  body: string;
  labels: string[];
  marker?: IssueMarker | null;
  configuredLabels?: Record<string, unknown>;
}): string {
  if (issue.marker?.component) return normalizeComponent(issue.marker.component);
  const text = `${issue.title}\n${issue.body ?? ''}`;
  const pathMatch = text.match(/\b((?:src|app|lib|packages?|pkg|internal|cmd|modules?)\/[\w./-]{2,})/i);
  if (pathMatch?.[1]) {
    const parts = pathMatch[1].replace(/[.,;:)]+$/, '').split('/').filter(Boolean);
    return normalizeComponent(parts.slice(0, 2).join('/'));
  }
  const backtickTokens = [...text.matchAll(/`([^`\n]{3,60})`/g)].map((match) => normalizeComponent(match[1] ?? ''));
  const labelSet = new Set([...issue.labels, ...Object.keys(issue.configuredLabels ?? {})].map((label) => label.toLowerCase()));
  for (const token of backtickTokens) {
    if (!token || labelSet.has(token) || STOP_WORDS.has(token)) continue;
    if (/^[a-z0-9_./-]+$/.test(token) && !/\s/.test(token)) return token.split('/').slice(0, 2).join('/');
  }
  return '';
}

export function componentForPath(filePath: string): string {
  const parts = filePath.replace(/\\/g, '/').split('/').filter(Boolean);
  if (parts.length <= 1) return '(root)';
  return parts.slice(0, Math.min(2, parts.length - 1)).join('/');
}

function collectIssuePatterns(input: {
  issues: IssueRecord[];
  minSimilarity: number;
  maxPatterns: number;
}): IssuePattern[] {
  const patterns: IssuePattern[] = [];
  const byLabelAndComponent = new Map<string, { label: string; component: string; issues: IssueRecord[] }>();

  for (const issue of input.issues) {
    if (!issue.component) continue;
    for (const label of issue.classificationLabels) {
      const key = `${label.toLowerCase()}|${issue.component}`;
      const group = byLabelAndComponent.get(key) ?? { label, component: issue.component, issues: [] };
      group.issues.push(issue);
      byLabelAndComponent.set(key, group);
    }
  }
  for (const group of byLabelAndComponent.values()) {
    if (group.issues.length < 2) continue;
    patterns.push({
      label: group.label,
      component: group.component,
      issues: [...group.issues].sort((a, b) => b.number - a.number),
      sharedTerms: []
    });
  }

  // Issues without an identifiable component can still form a pattern when
  // their reports are textually similar under the same label.
  const ungrouped = input.issues.filter((issue) => !issue.component && issue.classificationLabels.length > 0);
  for (const label of new Set(ungrouped.flatMap((issue) => issue.classificationLabels))) {
    const candidates = ungrouped.filter((issue) => issue.classificationLabels.includes(label));
    const used = new Set<number>();
    for (let i = 0; i < candidates.length; i += 1) {
      const seed = candidates[i];
      if (!seed || used.has(seed.number)) continue;
      const cluster: IssueRecord[] = [seed];
      const scores: number[] = [];
      for (let j = i + 1; j < candidates.length; j += 1) {
        const other = candidates[j];
        if (!other || used.has(other.number)) continue;
        const score = jaccardSimilarity(seed.tokens, other.tokens);
        if (score >= input.minSimilarity) {
          cluster.push(other);
          scores.push(score);
        }
      }
      if (cluster.length >= 2) {
        cluster.forEach((issue) => used.add(issue.number));
        const terms = sharedTerms(seed.tokens, cluster[1]?.tokens ?? new Set(), 8);
        patterns.push({
          label,
          component: '',
          issues: cluster.sort((a, b) => b.number - a.number),
          similarity: Math.min(...scores),
          sharedTerms: terms
        });
      }
    }
  }

  return patterns
    .sort((a, b) => b.issues.length - a.issues.length || a.label.localeCompare(b.label) || a.component.localeCompare(b.component))
    .slice(0, input.maxPatterns);
}

function buildRelationships(input: {
  issues: IssueRecord[];
  pulls: PrRecord[];
}): Relationship[] {
  const issueNumbers = new Set(input.issues.map((issue) => issue.number));
  const prNumbers = new Map(input.pulls.map((pull) => [pull.number, pull]));
  const relationships = new Map<string, Relationship>();
  const referencePattern = /(?:#|(?:issues|pull)\/)(\d+)/gi;

  const add = (issueNumber: number, prNumber: number): void => {
    if (issueNumber === prNumber) return;
    const key = `${issueNumber}:${prNumber}`;
    if (!relationships.has(key)) relationships.set(key, { issueNumber, prNumber });
  };

  for (const pull of input.pulls) {
    const text = `${pull.title}\n${pull.body}`;
    let match: RegExpExecArray | null;
    while ((match = referencePattern.exec(text)) !== null) {
      const referenced = Number(match[1]);
      if (issueNumbers.has(referenced)) add(referenced, pull.number);
    }
  }
  for (const issue of input.issues) {
    const text = `${issue.title}\n${issue.body}`;
    let match: RegExpExecArray | null;
    while ((match = referencePattern.exec(text)) !== null) {
      const referenced = Number(match[1]);
      if (prNumbers.has(referenced)) add(issue.number, referenced);
    }
  }
  return [...relationships.values()].sort((a, b) => a.issueNumber - b.issueNumber || a.prNumber - b.prNumber).slice(0, 100);
}

function summarizeReviewPatterns(occurrences: ReviewOccurrence[]): ReviewPattern[] {
  const groups = new Map<string, ReviewOccurrence[]>();
  for (const occurrence of occurrences) {
    const rule = occurrence.finding.ruleId ?? `${occurrence.finding.source}:${occurrence.finding.category}`;
    const key = `${rule}|${occurrence.component}`;
    const list = groups.get(key) ?? [];
    list.push(occurrence);
    groups.set(key, list);
  }
  const patterns: ReviewPattern[] = [];
  for (const [key, list] of groups) {
    if (list.length < 2) continue;
    const first = list[0];
    if (!first) continue;
    const severity = [...list]
      .map((item) => item.finding.severity)
      .sort((a, b) => severityRank(a) - severityRank(b))[0] ?? 'low';
    patterns.push({
      key,
      rule: first.finding.ruleId ?? `${first.finding.source}:${first.finding.category}`,
      category: first.finding.category,
      severity,
      source: first.finding.source,
      component: first.component,
      occurrences: list.sort((a, b) => severityRank(a.finding.severity) - severityRank(b.finding.severity) || a.prNumber - b.prNumber),
      distinctPrs: new Set(list.map((item) => item.prNumber)).size
    });
  }
  return patterns
    .sort((a, b) => severityRank(a.severity) - severityRank(b.severity) || b.occurrences.length - a.occurrences.length)
    .slice(0, 20);
}

function formatIssueLink(issue: IssueRecord): string {
  return `[#${issue.number}](${issue.url})`;
}

function renderIntelligenceReport(input: {
  owner: string;
  repo: string;
  now: Date;
  lookbackDays: number;
  issues: IssueRecord[];
  pulls: PrRecord[];
  issuePatterns: IssuePattern[];
  reviewPatterns: ReviewPattern[];
  relationships: Relationship[];
  previousReportUrl?: string;
  aiInsights?: ValidatedIntelligenceOutput | null;
  aiStatus?: AIStatus;
}): string {
  const { issues, pulls, issuePatterns, reviewPatterns, relationships, now } = input;
  const prByNumber = new Map(pulls.map((pull) => [pull.number, pull]));
  const openOccurrences = pulls.flatMap((pull) => pull.occurrences);
  const securityFindings = openOccurrences
    .filter((item) => item.finding.category === 'security')
    .sort((a, b) => severityRank(a.finding.severity) - severityRank(b.finding.severity) || a.prNumber - b.prNumber);
  const regressionOccurrences = pulls.flatMap((pull) => pull.regressions);
  const crashPatterns = issuePatterns.filter((pattern) => pattern.label.toLowerCase().includes('crash'));
  const performancePatterns = issuePatterns.filter((pattern) => pattern.label.toLowerCase().includes('performance') || pattern.label.toLowerCase().includes('perf'));
  const classifiedIssues = issues.filter((issue) => issue.marker).length;
  const reviewedPrs = pulls.filter((pull) => pull.hasState).length;

  const lines: string[] = [];
  lines.push('# PRØTOCOL Repository Intelligence');
  lines.push('');
  lines.push(`**Repository:** \`${input.owner}/${input.repo}\` · **Generated:** ${now.toISOString()}`);
  lines.push(`**Lookback:** ${input.lookbackDays} day(s) · **Scanned:** ${issues.length} issue(s), ${pulls.length} pull request(s) · **Classified issues:** ${classifiedIssues} · **Reviewed pull requests:** ${reviewedPrs}`);
  if (input.previousReportUrl) lines.push(`**Previous report:** ${input.previousReportUrl}`);
  lines.push('');
  lines.push('> Repository intelligence is read-only. It derives patterns from labels, PRØTOCOL issue markers and PRØTOCOL review history. It does not edit existing issues or pull requests and does not change labels.');
  lines.push('');

  lines.push('## Summary');
  lines.push('');
  lines.push(`- Potential recurring issue patterns: **${issuePatterns.length}**`);
  lines.push(`- Potential recurring review findings: **${reviewPatterns.length}**`);
  lines.push(`- Unresolved security findings in latest PR review state: **${securityFindings.length}**`);
  lines.push(`- Regressions observed in latest PR review state: **${regressionOccurrences.length}**`);
  lines.push(`- Issue and pull request relationships: **${relationships.length}**`);
  lines.push('');

  if (crashPatterns.length > 0) {
    lines.push('## Repeated crash reports');
    lines.push('');
    for (const pattern of crashPatterns) {
      lines.push(`- \`${pattern.label}\`${pattern.component ? ` in component \`${pattern.component}\`` : ''}: ${pattern.issues.map(formatIssueLink).join(', ')} — **potential pattern**, not a confirmed root cause.`);
    }
    lines.push('');
  }

  if (performancePatterns.length > 0) {
    lines.push('## Repeated performance reports');
    lines.push('');
    for (const pattern of performancePatterns) {
      lines.push(`- \`${pattern.label}\`${pattern.component ? ` in component \`${pattern.component}\`` : ''}: ${pattern.issues.map(formatIssueLink).join(', ')} — **potential pattern**, not a confirmed root cause.`);
    }
    lines.push('');
  }

  lines.push('## Recurring issue patterns');
  lines.push('');
  if (issuePatterns.length === 0) {
    lines.push('No recurring issue pattern met the evidence threshold in this lookback window.');
  } else {
    for (const pattern of issuePatterns) {
      const relatedPrs = relationships
        .filter((relation) => pattern.issues.some((issue) => issue.number === relation.issueNumber))
        .map((relation) => `#${relation.prNumber}`);
      lines.push(`### \`${pattern.label}\`${pattern.component ? ` · component \`${pattern.component}\`` : ''} · ${pattern.issues.length} issue(s)`);
      lines.push('');
      lines.push(`**Evidence:** ${pattern.issues.map(formatIssueLink).join(', ')}`);
      if (pattern.component) {
        lines.push(`**Basis:** Same label \`${pattern.label}\` and component \`${pattern.component}\`.`);
      } else {
        lines.push(`**Basis:** Same label \`${pattern.label}\` and overlapping report text (minimum similarity ${(pattern.similarity ?? 0).toFixed(2)}).`);
      }
      if (pattern.sharedTerms.length > 0) lines.push(`**Shared terms:** ${pattern.sharedTerms.map((term) => `\`${term}\``).join(', ')}`);
      if (relatedPrs.length > 0) lines.push(`**Related pull requests:** ${relatedPrs.map((pr) => `#${pr}`).join(', ')}`);
      lines.push('');
      lines.push('This is a possible pattern, not a confirmed root cause. Inspect the linked reports before changing code.');
      lines.push('');
      lines.push('**Recommendation:** Review the linked reports together, confirm whether they share a trigger or component, and add regression coverage before making changes.');
      lines.push('');
    }
  }

  lines.push('## Recurring review findings');
  lines.push('');
  if (reviewPatterns.length === 0) {
    lines.push('No recurring review finding met the evidence threshold in this lookback window.');
  } else {
    for (const pattern of reviewPatterns) {
      lines.push(`### \`${pattern.rule}\` · component \`${pattern.component}\` · ${pattern.occurrences.length} occurrence(s)`);
      lines.push('');
      lines.push(`**Severity:** ${pattern.severity} · **Category:** ${pattern.category} · **Source:** ${pattern.source === 'deterministic' ? 'deterministic tool' : 'AI suggestion (unconfirmed)'} · **Distinct pull requests:** ${pattern.distinctPrs}`);
      lines.push('');
      for (const occurrence of pattern.occurrences.slice(0, 10)) {
        const finding = occurrence.finding;
        lines.push(`- [#${occurrence.prNumber}](${occurrence.prUrl}) — \`${finding.path}:${finding.line}\` — ${finding.description}`);
      }
      if (pattern.occurrences.length > 10) lines.push(`- …and ${pattern.occurrences.length - 10} more occurrence(s).`);
      lines.push('');
      lines.push('Occurrences share a rule/category and component. This is an association, not proof of a shared root cause.');
      lines.push('');
    }
  }

  lines.push('## Unresolved review findings');
  lines.push('');
  if (openOccurrences.length === 0) {
    lines.push('No unresolved findings appear in the latest PRØTOCOL review state for scanned pull requests.');
  } else {
    const sortedOpen = [...openOccurrences].sort(
      (a, b) => severityRank(a.finding.severity) - severityRank(b.finding.severity) || a.prNumber - b.prNumber || a.finding.path.localeCompare(b.finding.path)
    );
    for (const occurrence of sortedOpen.slice(0, 40)) {
      const finding = occurrence.finding;
      const sourceText = finding.source === 'ai' ? 'AI suggestion, unconfirmed' : 'deterministic finding';
      lines.push(`- **${finding.severity}** · ${sourceText} · ${finding.category} — [#${occurrence.prNumber}](${occurrence.prUrl}) — \`${finding.path}:${finding.line}\` — ${finding.description}`);
    }
    if (sortedOpen.length > 40) lines.push(`- …and ${sortedOpen.length - 40} more unresolved finding(s).`);
  }
  lines.push('');

  lines.push('## Unresolved security findings');
  lines.push('');
  if (securityFindings.length === 0) {
    lines.push('No unresolved security findings appear in the latest PRØTOCOL review state for scanned pull requests.');
  } else {
    for (const occurrence of securityFindings.slice(0, 30)) {
      const finding = occurrence.finding;
      const sourceText = finding.source === 'ai' ? 'AI suggestion, unconfirmed' : 'deterministic finding';
      lines.push(`- **${finding.severity}** · ${sourceText} — [#${occurrence.prNumber}](${occurrence.prUrl}) — \`${finding.path}:${finding.line}\` — ${finding.description}${finding.ruleId ? ` (\`${finding.ruleId}\`)` : ''}`);
    }
    if (securityFindings.length > 30) lines.push(`- …and ${securityFindings.length - 30} more.`);
  }
  lines.push('');

  if (regressionOccurrences.length > 0) {
    lines.push('## Regression patterns');
    lines.push('');
    const byRule = new Map<string, ReviewOccurrence[]>();
    for (const occurrence of regressionOccurrences) {
      const rule = occurrence.finding.ruleId ?? `${occurrence.finding.source}:${occurrence.finding.category}`;
      const list = byRule.get(rule) ?? [];
      list.push(occurrence);
      byRule.set(rule, list);
    }
    for (const [rule, list] of [...byRule.entries()].sort((a, b) => b[1].length - a[1].length)) {
      lines.push(`- \`${rule}\`: ${list.length} regression occurrence(s) in ${[...new Set(list.map((item) => `#${item.prNumber}`))].join(', ')}. A previously resolved finding reappeared.`);
    }
    lines.push('');
  }

  lines.push('## Issue and pull request relationships');
  lines.push('');
  if (relationships.length === 0) {
    lines.push('No issue and pull request references were found in the scanned data.');
  } else {
    for (const relation of relationships.slice(0, 50)) {
      const pull = prByNumber.get(relation.prNumber);
      lines.push(`- Issue #${relation.issueNumber} ↔ [PR #${relation.prNumber}](${pull?.url ?? ''})`);
    }
    if (relationships.length > 50) lines.push(`- …and ${relationships.length - 50} more relationship(s).`);
  }
  lines.push('');

  lines.push('## Frequently affected components');
  lines.push('');
  const componentCounts = new Map<string, { issues: number; findings: number }>();
  for (const issue of issues) {
    if (!issue.component) continue;
    const entry = componentCounts.get(issue.component) ?? { issues: 0, findings: 0 };
    entry.issues += 1;
    componentCounts.set(issue.component, entry);
  }
  for (const occurrence of openOccurrences) {
    const entry = componentCounts.get(occurrence.component) ?? { issues: 0, findings: 0 };
    entry.findings += 1;
    componentCounts.set(occurrence.component, entry);
  }
  const rankedComponents = [...componentCounts.entries()].sort((a, b) => b[1].findings + b[1].issues - (a[1].findings + a[1].issues) || a[0].localeCompare(b[0])).slice(0, 12);
  if (rankedComponents.length === 0) {
    lines.push('No component information was identified from the scanned data.');
  } else {
    lines.push('| Component | Issues | Open findings |');
    lines.push('| --- | ---: | ---: |');
    for (const [component, counts] of rankedComponents) {
      lines.push(`| \`${component}\` | ${counts.issues} | ${counts.findings} |`);
    }
  }
  lines.push('');

  if (input.aiStatus) {
    lines.push('## AI insights (unconfirmed)');
    lines.push('');
    lines.push(`- Status: ${describeAIStatus(input.aiStatus)}`);
    if (input.aiStatus.providers.length > 0) {
      const providers = input.aiStatus.providers
        .map((provider) => `${provider.provider}${provider.model ? `/${provider.model}` : ''}: ${provider.outcome}`)
        .join(', ');
      lines.push(`- Provider attempts: ${providers}`);
    }
    if (input.aiInsights) {
      lines.push('');
      lines.push(input.aiInsights.summary);
      if (input.aiInsights.priorities.length > 0) {
        lines.push('', '### Potential priorities', '');
        for (const priority of input.aiInsights.priorities) {
          lines.push(
            `- **${priority.title}** — ${priority.reason}${priority.evidence ? ` Evidence: ${priority.evidence}` : ''}`
          );
        }
      }
      if (input.aiInsights.recommendations.length > 0) {
        lines.push('', '### Suggested verification and follow-up', '');
        for (const recommendation of input.aiInsights.recommendations) {
          lines.push(`- **${recommendation.title}** — ${recommendation.reason}`);
        }
      }
      lines.push('');
      lines.push('AI insights are advisory suggestions derived from the deterministic summary. They are not confirmed root causes.');
    } else {
      lines.push('');
      lines.push(
        input.aiStatus.enabled
          ? `AI insights were unavailable for this run: ${input.aiStatus.detail ?? 'No free provider produced a valid response.'} Deterministic repository intelligence is complete for the data that was scanned.`
          : 'AI insights are disabled in configuration; deterministic repository intelligence is complete.'
      );
    }
    lines.push('');
  }

  lines.push('## Method and limits');
  lines.push('');
  lines.push('- Issues are read from GitHub labels, PRØTOCOL classification markers, and simple text/component extraction.');
  lines.push('- Review findings come from the latest PRØTOCOL review state marker on each scanned pull request for the lookback window.');
  lines.push('- Patterns require at least two matching items. They describe correlation and are never presented as confirmed root causes.');
  lines.push('- Existing issues are not modified, relabelled, or backfilled by this report.');
  lines.push(`- Linked pull requests are those whose bodies reference a scanned issue, or whose number is referenced by a scanned issue.`);
  lines.push('');
  lines.push(INTELLIGENCE_MARKER);
  return lines.join('\n');
}

export async function runRepositoryIntelligence(options: RunIntelligenceOptions): Promise<RunIntelligenceResult> {
  const { client, config, owner, repo, logger } = options;
  const emptySummary = {
    issuesScanned: 0,
    prsScanned: 0,
    classifiedIssues: 0,
    reviewedPrs: 0,
    issuePatterns: 0,
    reviewPatterns: 0,
    unresolvedSecurity: 0,
    relationships: 0,
    regressions: 0
  };
  if (!config.general.enabled || !config.repository_intelligence.enabled) {
    return { skipped: true, reason: 'Repository intelligence is disabled in configuration.', summary: emptySummary };
  }

  const now = options.now ?? new Date();
  const intel = config.repository_intelligence;
  const lookbackMs = intel.lookback_days * 24 * 60 * 60 * 1_000;
  const sinceDate = new Date(now.getTime() - lookbackMs);
  const since = sinceDate.toISOString();

  const rawIssues = (
    await client.listIssues(owner, repo, {
      state: 'all',
      since,
      sort: 'updated',
      direction: 'desc',
      limit: intel.max_issues
    })
  ).filter(
    (issue) =>
      issue.title !== INTELLIGENCE_REPORT_TITLE &&
      !(issue.body ?? '').includes(INTELLIGENCE_MARKER)
  );

  let commentLookups = 0;
  const issueRecords: IssueRecord[] = [];
  for (const issue of rawIssues) {
    let marker: IssueMarker | null = null;
    const labels = issue.labels.map((label) => label.name);
    if (labels.length > 0 && commentLookups < intel.max_comment_lookups) {
      commentLookups += 1;
      try {
        const comments = await client.listIssueComments(owner, repo, issue.number);
        marker = findIssueMarker(comments);
      } catch (error) {
        logger.debug(`Could not read comments for issue #${issue.number}: ${errorMessage(error)}`);
      }
    }
    const body = issue.body ?? '';
    const component = inferIssueComponent({
      title: issue.title,
      body,
      labels,
      marker,
      configuredLabels: config.issues.labels
    });
    issueRecords.push({
      number: issue.number,
      title: issue.title,
      body,
      labels,
      classificationLabels: [...new Set([...labels, ...(marker?.labels ?? [])].filter(Boolean))],
      component,
      summary: marker?.summary ?? '',
      url: issue.html_url,
      createdAt: issue.created_at,
      marker,
      tokens: tokenizeText(`${issue.title}\n${body}`)
    });
  }

  const rawPulls = await client.listPulls(owner, repo, { state: 'all', limit: intel.max_prs });
  const trustedLogin = await client.getAuthenticatedLogin();
  const pullRecords: PrRecord[] = [];
  for (const pull of rawPulls) {
    const updatedAt = (pull as unknown as { updated_at?: unknown }).updated_at;
    if (typeof updatedAt === 'string' && Date.parse(updatedAt) < sinceDate.getTime()) continue;
    let occurrences: ReviewOccurrence[] = [];
    let regressions: ReviewOccurrence[] = [];
    let hasState = false;
    try {
      const reviews = await client.listReviews(owner, repo, pull.number);
      const state = findLatestReviewState(reviews, trustedLogin);
      if (state) {
        hasState = true;
        const open = state.findings.filter((finding) => finding.status === 'open');
        occurrences = open.map((finding) => ({
          prNumber: pull.number,
          prUrl: pull.html_url,
          finding,
          component: componentForPath(finding.path)
        }));
        regressions = open
          .filter((finding) => finding.regression === true)
          .map((finding) => ({
            prNumber: pull.number,
            prUrl: pull.html_url,
            finding,
            component: componentForPath(finding.path)
          }));
      }
    } catch (error) {
      logger.debug(`Could not read reviews for pull request #${pull.number}: ${errorMessage(error)}`);
    }
    pullRecords.push({
      number: pull.number,
      title: pull.title,
      body: pull.body ?? '',
      url: pull.html_url,
      headSha: pull.head.sha,
      occurrences,
      regressions,
      hasState
    });
  }

  const issuePatterns = intel.recurring_issue_detection
    ? collectIssuePatterns({ issues: issueRecords, minSimilarity: intel.min_similarity, maxPatterns: 20 })
    : [];
  const reviewPatterns = intel.recurring_review_detection
    ? summarizeReviewPatterns(pullRecords.flatMap((pull) => pull.occurrences))
    : [];
  const relationships = buildRelationships({ issues: issueRecords, pulls: pullRecords });
  const allOccurrences = pullRecords.flatMap((pull) => pull.occurrences);
  const allRegressions = pullRecords.flatMap((pull) => pull.regressions);
  const securityCount = allOccurrences.filter((item) => item.finding.category === 'security').length;
  const regressionCount = pullRecords.reduce((sum, pull) => sum + pull.regressions.length, 0);
  const summary = {
    issuesScanned: issueRecords.length,
    prsScanned: pullRecords.length,
    classifiedIssues: issueRecords.filter((issue) => issue.marker).length,
    reviewedPrs: pullRecords.filter((pull) => pull.hasState).length,
    issuePatterns: issuePatterns.length,
    reviewPatterns: reviewPatterns.length,
    unresolvedSecurity: securityCount,
    relationships: relationships.length,
    regressions: regressionCount
  };

  let aiInsights: ValidatedIntelligenceOutput | null = null;
  let aiStatus: AIStatus | undefined;
  if (isOperationEnabled(config.pull_requests.ai, 'intelligence')) {
    const aiResult = await runIntelligenceAI({
      config,
      promptInput: {
        repository: `${owner}/${repo}`,
        lookbackDays: intel.lookback_days,
        summary,
        issuePatterns: issuePatterns.map((pattern) => ({
          label: pattern.label,
          component: pattern.component,
          issueNumbers: pattern.issues.slice(0, 20).map((issue) => issue.number),
          ...(pattern.similarity !== undefined ? { similarity: pattern.similarity } : {}),
          sharedTerms: pattern.sharedTerms
        })),
        reviewPatterns: reviewPatterns.map((pattern) => ({
          rule: pattern.rule,
          category: pattern.category,
          severity: pattern.severity,
          source: pattern.source,
          component: pattern.component,
          distinctPrs: pattern.distinctPrs,
          prNumbers: [...new Set(pattern.occurrences.map((occurrence) => occurrence.prNumber))].slice(0, 20)
        })),
        unresolvedSecurity: allOccurrences
          .filter((occurrence) => occurrence.finding.category === 'security')
          .slice(0, 30)
          .map((occurrence) => ({
            prNumber: occurrence.prNumber,
            path: occurrence.finding.path,
            severity: occurrence.finding.severity,
            category: occurrence.finding.category,
            description: occurrence.finding.description
          })),
        regressions: allRegressions.slice(0, 30).map((occurrence) => ({
          prNumber: occurrence.prNumber,
          path: occurrence.finding.path,
          severity: occurrence.finding.severity,
          category: occurrence.finding.category,
          description: occurrence.finding.description
        })),
        relationships: relationships.map((relation) => ({
          issueNumber: relation.issueNumber,
          prNumber: relation.prNumber
        }))
      },
      ...(options.secrets ? { secrets: options.secrets } : {}),
      ...(options.apiKeyInput !== undefined ? { apiKeyInput: options.apiKeyInput } : {}),
      ...(options.env ? { env: options.env } : {}),
      logger,
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      ...(options.sleepFn ? { sleepFn: options.sleepFn } : {}),
      ...(options.aiManager ? { aiManager: options.aiManager } : {})
    });
    aiStatus = aiResult.status;
    aiInsights = aiResult.result;
    logger.info(`Repository intelligence AI: ${describeAIStatus(aiStatus)}${aiStatus.detail ? ` (${aiStatus.detail})` : ''}`);
  }

  const stateDir = options.stateDir ?? process.env.PROTOCOL_STATE_DIR ?? '.protocol-state';
  const reportPath = options.reportPath ?? path.join(stateDir, 'protocol-report.md');

  let previousReportUrl: string | undefined;
  let reportIssueNumber: number | undefined;
  let reportLookupSafe = true;
  if (intel.publish_report) {
    try {
      const search = await client.searchIssues(
        `repo:${owner}/${repo} is:issue in:title "${INTELLIGENCE_REPORT_TITLE}"`,
        10
      );
      const existing = search.find((item) => {
        const title = typeof item.title === 'string' ? item.title : '';
        const body = typeof item.body === 'string' ? item.body : '';
        return title === INTELLIGENCE_REPORT_TITLE && body.includes(INTELLIGENCE_MARKER) && typeof item.number === 'number';
      });
      if (existing && typeof existing.number === 'number') {
        reportIssueNumber = existing.number;
        previousReportUrl = typeof existing.html_url === 'string' ? existing.html_url : `#${existing.number}`;
      }
    } catch (error) {
      reportLookupSafe = false;
      logger.warn(`Existing intelligence report could not be checked; publishing was skipped to avoid a duplicate report issue: ${errorMessage(error)}`);
    }
  }

  const markdown = renderIntelligenceReport({
    owner,
    repo,
    now,
    lookbackDays: intel.lookback_days,
    issues: issueRecords,
    pulls: pullRecords,
    issuePatterns,
    reviewPatterns,
    relationships,
    ...(previousReportUrl ? { previousReportUrl } : {}),
    ...(aiStatus ? { aiStatus } : {}),
    ...(aiInsights ? { aiInsights } : {})
  });

  await mkdir(path.dirname(reportPath), { recursive: true });
  await writeFile(reportPath, markdown, 'utf8');

  let reportIssueUrl: string | undefined = previousReportUrl;
  if (intel.publish_report && reportLookupSafe) {
    try {
      const body = `${INTELLIGENCE_MARKER}\n\n${markdown}`;
      if (reportIssueNumber !== undefined) {
        const updated = await client.updateIssue(owner, repo, reportIssueNumber, { body });
        reportIssueUrl = updated.html_url ?? reportIssueUrl;
      } else {
        const created = await client.createIssue(owner, repo, {
          title: INTELLIGENCE_REPORT_TITLE,
          body
        });
        reportIssueUrl = created.html_url;
      }
    } catch (error) {
      logger.warn(`Repository intelligence report was generated but could not be published as an issue: ${errorMessage(error)}`);
    }
  }

  const result: RunIntelligenceResult = {
    skipped: false,
    reportPath,
    markdown,
    ...(reportIssueUrl ? { reportIssueUrl } : {}),
    ...(aiStatus ? { aiStatus } : {}),
    summary
  };
  logger.info(
    `Repository intelligence: ${issueRecords.length} issue(s), ${pullRecords.length} PR(s), ${issuePatterns.length} issue pattern(s), ${reviewPatterns.length} review pattern(s).`
  );
  return result;
}
