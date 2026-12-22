import { anchorTextFor, fileLineContent, normalizeRepoPath, type DiffIndex } from './diff.js';
import {
  severityRank,
  type ClassifiedFinding,
  type Finding,
  type FindingSource,
  type FindingState,
  type RawFinding,
  type ReviewState,
  type ReviewStateFinding,
  type Severity
} from './types.js';
import { normalizeWhitespace, redactSensitiveText, sha256, truncate } from './util.js';

export interface AnalysisCompleteness {
  ai: boolean;
  secretScan: boolean;
  patternScan: boolean;
  semgrep: boolean;
  dependencyScan: boolean;
}

export interface FinalizeOptions {
  commitSha: string;
  diff: DiffIndex;
  contents?: Map<string, string>;
}

function normalizedAnchorText(raw: RawFinding, options: FinalizeOptions): string {
  const file = options.diff.files.get(raw.path);
  if (file) {
    const anchorText = anchorTextFor(file, raw.line, raw.endLine);
    if (anchorText.trim()) return anchorText;
  }
  const content = options.contents?.get(raw.path);
  if (content) {
    const lines = content.split(/\r?\n/);
    const line = lines[raw.line - 1];
    if (line !== undefined) return line;
  }
  return raw.evidence ?? '';
}

export function computeFingerprint(raw: RawFinding, anchorText: string): string {
  const path = normalizeRepoPath(raw.path) ?? raw.path;
  const normalizedAnchor = normalizeWhitespace(anchorText).slice(0, 180);
  const fallback = normalizeWhitespace(raw.description).toLowerCase().slice(0, 120);
  const discriminator =
    raw.source === 'deterministic'
      ? `${raw.ruleId ?? raw.category}|${normalizedAnchor || fallback}`
      : `${raw.category}|${normalizedAnchor || fallback}`;
  return sha256(`${raw.source}|${path}|${discriminator}`).slice(0, 24);
}

export function finalizeFinding(raw: RawFinding, options: FinalizeOptions): Finding | null {
  const path = normalizeRepoPath(raw.path);
  if (!path) return null;
  const file = options.diff.files.get(path);
  if (!file) return null;
  if (!Number.isInteger(raw.line) || raw.line <= 0) return null;

  const anchorText = normalizedAnchorText({ ...raw, path }, options);
  const evidence =
    raw.evidence?.trim() ||
    (raw.source === 'ai'
      ? truncate(redactSensitiveText(anchorText.trim(), []), 600)
      : raw.ruleId
        ? `Matched rule \`${raw.ruleId}\` at the validated line.`
        : 'Matched changed code at the validated line.');
  const normalized: RawFinding = {
    ...raw,
    path,
    line: raw.line,
    ...(raw.endLine !== undefined ? { endLine: raw.endLine } : {}),
    evidence,
    classification: raw.classification ?? (raw.source === 'deterministic' ? 'confirmed' : 'advisory'),
    verification: raw.verification ?? (raw.source === 'deterministic' ? 'verified' : 'unverified'),
    confidence: Math.max(0, Math.min(1, raw.confidence))
  };
  const fingerprint = computeFingerprint(normalized, anchorText);
  return {
    ...normalized,
    fingerprint,
    commitSha: options.commitSha,
    inline: file.status !== 'removed' ? file.addedLines.has(raw.line) : file.deletedLines.has(raw.line)
  };
}

export function finalizeFindings(rawFindings: RawFinding[], options: FinalizeOptions): Finding[] {
  const result: Finding[] = [];
  for (const raw of rawFindings) {
    const finding = finalizeFinding(raw, options);
    if (finding) result.push(finding);
  }
  return dedupeCurrentFindings(result);
}

/**
 * Removes duplicate findings from one run. Deterministic findings win over AI
 * findings that describe the same location and category.
 */
export function dedupeCurrentFindings(findings: Finding[]): Finding[] {
  const sorted = [...findings].sort((a, b) => {
    if (a.source !== b.source) return a.source === 'deterministic' ? -1 : 1;
    const bySeverity = severityRank(a.severity) - severityRank(b.severity);
    if (bySeverity !== 0) return bySeverity;
    return b.confidence - a.confidence;
  });
  const seen = new Set<string>();
  const byLocation = new Set<string>();
  const result: Finding[] = [];
  for (const finding of sorted) {
    const identity = `${finding.fingerprint}`;
    if (seen.has(identity)) continue;
    const location = `${finding.path}:${finding.line}:${finding.category}`;
    if (finding.source === 'ai' && byLocation.has(location)) continue;
    seen.add(identity);
    byLocation.add(location);
    result.push(finding);
  }
  return result;
}

export function ruleBelongsToTool(ruleId: string | undefined): keyof Omit<AnalysisCompleteness, 'ai'> | null {
  if (!ruleId) return null;
  if (ruleId.startsWith('protocol/secret-scan/')) return 'secretScan';
  if (ruleId.startsWith('protocol/pattern/')) return 'patternScan';
  if (ruleId.startsWith('semgrep:')) return 'semgrep';
  if (ruleId.startsWith('osv:')) return 'dependencyScan';
  return null;
}

function wasAnalyzed(source: FindingSource, ruleId: string | undefined, completeness: AnalysisCompleteness): boolean {
  if (source === 'ai') return completeness.ai;
  const tool = ruleBelongsToTool(ruleId);
  return tool ? completeness[tool] : false;
}

function stateFindingFromFinding(
  finding: Finding,
  previous: ReviewStateFinding | undefined,
  state: 'open' | 'resolved' | 'false_positive',
  headSha: string,
  regression = false
): ReviewStateFinding {
  return {
    ...(finding.classification ? { classification: finding.classification } : {}),
    ...(finding.verification ? { verification: finding.verification } : {}),
    fingerprint: finding.fingerprint,
    source: finding.source,
    category: finding.category,
    severity: finding.severity,
    path: finding.path,
    line: finding.line,
    ...(finding.endLine !== undefined ? { endLine: finding.endLine } : {}),
    description: truncate(finding.description, 500),
    recommendation: truncate(finding.recommendation, 500),
    confidence: finding.confidence,
    ...(finding.ruleId ? { ruleId: finding.ruleId } : {}),
    firstSeenSha: previous?.firstSeenSha ?? headSha,
    lastSeenSha: previous?.lastSeenSha ?? headSha,
    status: state,
    ...(state === 'open' && regression ? { regression: true } : {})
  };
}

export interface ReconcileResult {
  classified: ClassifiedFinding[];
  state: ReviewState;
  actionableOpen: Finding[];
}

/**
 * Compares current findings with persisted PR history. Findings from tools
 * that did not run in this pass are carried forward and never marked resolved.
 * Configured known-false-positive fingerprints are tracked but never treated
 * as actionable or posted inline.
 */
export function reconcileFindings(input: {
  previous: ReviewState | null;
  current: Finding[];
  headSha: string;
  completeness: AnalysisCompleteness;
  falsePositiveFingerprints?: Set<string>;
  now?: string;
  draft?: boolean;
}): ReconcileResult {
  const { previous, current, headSha, completeness } = input;
  const falsePositives = input.falsePositiveFingerprints ?? new Set<string>();
  const now = input.now ?? new Date().toISOString();
  const previousFindings = previous?.findings ?? [];
  const previousByFingerprint = new Map(previousFindings.map((item) => [item.fingerprint, item]));
  const classified: ClassifiedFinding[] = [];
  const stateFindings: ReviewStateFinding[] = [];
  const handled = new Set<string>();

  for (const finding of current) {
    const prev = previousByFingerprint.get(finding.fingerprint);
    const enrichedFinding: Finding = { ...finding, commitSha: headSha };
    if (falsePositives.has(finding.fingerprint)) {
      const record = stateFindingFromFinding(finding, prev, 'false_positive', headSha);
      record.lastSeenSha = headSha;
      stateFindings.push(record);
      classified.push({
        finding: enrichedFinding,
        state: 'false_positive',
        ...(prev ? { previous: prev } : {})
      });
      handled.add(finding.fingerprint);
      continue;
    }

    let findingState: FindingState;
    let regression = false;
    if (prev) {
      if (prev.status === 'resolved') {
        findingState = 'regression';
        regression = true;
      } else {
        findingState = 'existing';
      }
    } else {
      findingState = 'new';
    }
    const record = stateFindingFromFinding(finding, prev, 'open', headSha, regression);
    record.lastSeenSha = headSha;
    classified.push({
      finding: enrichedFinding,
      state: findingState,
      ...(prev ? { previous: prev } : {})
    });
    stateFindings.push(record);
    handled.add(finding.fingerprint);
  }

  for (const prev of previousFindings) {
    if (handled.has(prev.fingerprint)) continue;

    if (falsePositives.has(prev.fingerprint)) {
      stateFindings.push({ ...prev, status: 'false_positive', regression: undefined });
      continue;
    }

    if (prev.status === 'open') {
      if (wasAnalyzed(prev.source, prev.ruleId, completeness)) {
        const synthetic: Finding = {
          fingerprint: prev.fingerprint,
          source: prev.source,
          category: prev.category,
          severity: prev.severity,
          path: prev.path,
          line: prev.line,
          ...(prev.endLine !== undefined ? { endLine: prev.endLine } : {}),
          description: prev.description,
          explanation: 'Previously reported finding. It was not detected in the latest analysis.',
          consequences: 'See the previous review comment for details.',
          recommendation: prev.recommendation,
          confidence: prev.confidence,
          ...(prev.ruleId ? { ruleId: prev.ruleId } : {}),
          commitSha: headSha,
          inline: false
        };
        classified.push({ finding: synthetic, state: 'resolved', previous: prev });
        stateFindings.push({
          ...prev,
          status: 'resolved',
          lastSeenSha: prev.lastSeenSha
        });
      } else {
        const synthetic: Finding = {
          fingerprint: prev.fingerprint,
          source: prev.source,
          category: prev.category,
          severity: prev.severity,
          path: prev.path,
          line: prev.line,
          ...(prev.endLine !== undefined ? { endLine: prev.endLine } : {}),
          description: prev.description,
          explanation: 'Previously reported finding. This analysis source did not run in the latest pass, so it was not re-evaluated.',
          consequences: 'See the previous review comment for details.',
          recommendation: prev.recommendation,
          confidence: prev.confidence,
          ...(prev.ruleId ? { ruleId: prev.ruleId } : {}),
          commitSha: prev.lastSeenSha,
          inline: false
        };
        classified.push({ finding: synthetic, state: 'persisting', previous: prev });
        stateFindings.push({ ...prev });
      }
    } else {
      // Keep recent resolved and acknowledged false-positive findings so a
      // reappearance can be detected as a regression or recurring finding.
      stateFindings.push({ ...prev });
    }
  }

  stateFindings.sort((a, b) => {
    const order = (status: ReviewStateFinding['status']): number =>
      status === 'open' ? 0 : status === 'false_positive' ? 1 : 2;
    const byStatus = order(a.status) - order(b.status);
    if (byStatus !== 0) return byStatus;
    const bySeverity = severityRank(a.severity) - severityRank(b.severity);
    if (bySeverity !== 0) return bySeverity;
    return a.path.localeCompare(b.path) || a.line - b.line;
  });

  const capped = capStateFindings(stateFindings, 100);
  const actionableOpen = classified
    .filter((item) => item.state !== 'resolved' && item.state !== 'false_positive')
    .map((item) => item.finding)
    .sort((a, b) => severityRank(a.severity) - severityRank(b.severity) || a.path.localeCompare(b.path) || a.line - b.line);

  return {
    classified,
    state: {
      version: 1,
      headSha,
      reviewedAt: now,
      run: (previous?.run ?? 0) + 1,
      findings: capped,
      ...(typeof input.draft === 'boolean' ? { draft: input.draft } : {})
    },
    actionableOpen
  };
}

function capStateFindings(findings: ReviewStateFinding[], max: number): ReviewStateFinding[] {
  if (findings.length <= max) return findings;
  const open = findings.filter((item) => item.status === 'open');
  const falsePositives = findings.filter((item) => item.status === 'false_positive');
  const resolved = findings.filter((item) => item.status === 'resolved');
  const remaining = Math.max(0, max - open.length);
  return [...open, ...falsePositives.slice(0, remaining), ...resolved.slice(0, Math.max(0, remaining - Math.min(remaining, falsePositives.length)))].slice(0, max);
}

export function highestSeverity(findings: Array<{ severity: Severity }>): Severity | null {
  if (findings.length === 0) return null;
  return [...findings].sort((a, b) => severityRank(a.severity) - severityRank(b.severity))[0]?.severity ?? null;
}

export function severityCounts(findings: Array<{ severity: Severity }>): Record<Severity, number> {
  return {
    critical: findings.filter((item) => item.severity === 'critical').length,
    high: findings.filter((item) => item.severity === 'high').length,
    medium: findings.filter((item) => item.severity === 'medium').length,
    low: findings.filter((item) => item.severity === 'low').length
  };
}
