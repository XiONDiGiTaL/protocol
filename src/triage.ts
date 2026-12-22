import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { ProtocolConfig } from './config.js';
import { normalizeRepoPath } from './diff.js';
import type { GitHubClient } from './github.js';
import { jaccardSimilarity, tokenizeText } from './intelligence.js';
import type { Logger } from './logger.js';
import type { AIStatus, IssueInfo, PullRequestInfo } from './types.js';
import {
  errorMessage,
  isSensitivePath,
  redactSensitiveText,
  sanitizeModelText,
  shortSha,
  truncate
} from './util.js';
import { AIProviderManager } from './ai/provider.js';
import {
  runIssueTriage,
  type TriageHypothesis,
  type TriageIssueComment,
  type TriageOutcome,
  type TriageOutput
} from './ai/triage.js';

export interface RunTriageOptions {
  client: GitHubClient;
  config: ProtocolConfig;
  owner: string;
  repo: string;
  issueNumber: number;
  logger: Logger;
  stateDir?: string;
  reportPath?: string;
  env?: NodeJS.ProcessEnv;
  secrets?: string[];
  apiKeyInput?: string;
  fetchImpl?: typeof fetch;
  sleepFn?: (ms: number) => Promise<void>;
  now?: Date;
  aiManager?: AIProviderManager;
}

export interface RunTriageResult {
  skipped: boolean;
  reason?: string;
  issueNumber: number;
  reportPath?: string;
  markdown?: string;
  aiStatus?: AIStatus;
  outcome?: TriageOutcome;
  analysisComplete: boolean;
  provider?: string;
  model?: string;
  warnings: string[];
  retrievedFiles: number;
  relatedItems: number;
  relatedCommits: number;
  result?: TriageOutput;
}

const TASK_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'when', 'then', 'than', 'into', 'onto', 'have',
  'has', 'had', 'was', 'were', 'are', 'been', 'being', 'will', 'would', 'could', 'should', 'can', 'may',
  'might', 'must', 'not', 'but', 'all', 'any', 'some', 'more', 'most', 'less', 'very', 'also', 'its',
  'it\'s', 'after', 'before', 'while', 'where', 'what', 'which', 'who', 'how', 'why', 'does', 'did',
  'done', 'doing', 'you', 'your', 'they', 'them', 'their', 'there', 'here', 'about', 'because', 'still',
  'only', 'just', 'like', 'need', 'needs', 'needed', 'use', 'used', 'using', 'get', 'gets', 'got',
  'make', 'makes', 'made', 'see', 'seen', 'one', 'two', 'new', 'old', 'issue', 'issues', 'problem',
  'problems', 'error', 'errors', 'bug', 'bugs', 'fix', 'fixes', 'fixed', 'please', 'thanks', 'thank',
  'reproduce', 'steps', 'expected', 'actual', 'behavior', 'behaviour', 'version', 'build', 'launch',
  'com', 'www', 'http', 'https', 'html', 'github', 'githubusercontent'
]);

const IGNORED_CONTEXT_PATH =
  /(^|\/)(?:node_modules|vendor|dist|build|target|\.git|\.next|coverage|__pycache__)\//i;
const IGNORED_CONTEXT_EXTENSION =
  /\.(?:png|jpe?g|gif|webp|ico|pdf|zip|gz|tar|jar|exe|dll|so|dylib|dSYM|pdb|bin|lock|min\.js|map)$/i;

function isEligibleContextPath(filePath: string): boolean {
  if (!filePath || filePath.length > 400) return false;
  if (IGNORED_CONTEXT_PATH.test(filePath)) return false;
  if (IGNORED_CONTEXT_EXTENSION.test(filePath)) return false;
  return true;
}

function issueTokens(text: string): string[] {
  const lower = text.replace(/https?:\/\/\S+/gi, ' ').toLowerCase();
  const tokens = new Set<string>();
  for (const match of lower.matchAll(/[a-z0-9_][a-z0-9_.-]{2,}/g)) {
    const token = (match[0] ?? '').replace(/^[._-]+|[._-]+$/g, '');
    if (token.length < 3 || token.length > 60) continue;
    if (!TASK_STOPWORDS.has(token)) tokens.add(token);
    for (const part of token.split(/[._/-]+/)) {
      if (part.length >= 3 && !TASK_STOPWORDS.has(part)) tokens.add(part);
    }
  }
  return [...tokens].slice(0, 100);
}

function explicitPathsIn(text: string): string[] {
  const paths = new Set<string>();
  for (const match of text.matchAll(/(?:^|[\s`'"(])((?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,12})/g)) {
    const candidate = (match[1] ?? '').replace(/^\.\//, '').replace(/[.,;:]+$/, '').toLowerCase();
    if (candidate.length >= 3) paths.add(candidate);
  }
  return [...paths].slice(0, 25);
}

function rankContextCandidates(treePaths: string[], issueText: string, limit: number): Array<{ path: string; reason: string }> {
  const tokens = issueTokens(issueText);
  const explicit = explicitPathsIn(issueText);
  const lowerIssue = issueText.toLowerCase();
  const scored: Array<{ path: string; score: number; reason: string }> = [];
  for (const filePath of treePaths) {
    if (!isEligibleContextPath(filePath)) continue;
    const lower = filePath.toLowerCase();
    const base = lower.split('/').pop() ?? '';
    const baseNoExt = base.replace(/\.[^.]+$/, '');
    let score = 0;
    const reasons: string[] = [];
    for (const pathHint of explicit) {
      if (lower === pathHint || lower.endsWith(`/${pathHint}`) || base === pathHint) {
        score += 45;
        reasons.push('matches a path named in the issue');
        break;
      }
      if (lower.includes(pathHint)) {
        score += 20;
        reasons.push('path partially matches the issue');
        break;
      }
    }
    for (const token of tokens) {
      if (base === token || baseNoExt === token) {
        score += 9;
        if (reasons.length < 2) reasons.push(`file name matches "${token}"`);
      } else if (lower.includes(token)) {
        score += 2;
        if (reasons.length < 1) reasons.push(`path matches "${token}"`);
      }
    }
    if (base === 'readme.md') score += /readme|doc|linux|windows|appimage|architecture/.test(lowerIssue) ? 5 : 1;
    if (/^docs\/.*(architecture|protocol|linux|appimage|mod|build)/.test(lower)) score += 2;
    if (base === 'cargo.toml' || base === 'cargo.lock') score += 1;
    if (/(^|\/)(tests?|.*\.test\..*|.*\.spec\..*)/.test(lower) && /test|regress|cover/.test(lowerIssue)) score += 2;
    if (score > 0) scored.push({ path: filePath, score, reason: reasons.slice(0, 2).join('; ') || 'matches issue keywords' });
  }
  scored.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
  const selected = scored.slice(0, limit).map((item) => ({ path: item.path, reason: item.reason }));
  if (selected.length < limit) {
    const fallback = ['README.md', 'docs/PROTOCOL.md', 'Cargo.toml'].filter(
      (filePath) => treePaths.includes(filePath) && !selected.some((item) => item.path === filePath)
    );
    for (const filePath of fallback.slice(0, limit - selected.length)) {
      selected.push({ path: filePath, reason: 'repository overview or build configuration' });
    }
  }
  return selected;
}

function referencesNumber(text: string, issueNumber: number): boolean {
  const pattern = new RegExp(`(?:#|\\b(?:issue|issues|pull|pr)\\s*#?|(?:issues|pull)/)${issueNumber}(?!\\d)`, 'i');
  return pattern.test(text);
}

function normalizeCommentAuthor(user: unknown): string {
  if (!user || typeof user !== 'object') return 'unknown';
  const login = (user as Record<string, unknown>).login;
  return typeof login === 'string' ? login : 'unknown';
}

function isAutomatedAuthor(login: string): boolean {
  const lower = login.toLowerCase();
  return lower.endsWith('[bot]') || lower === 'github-actions' || lower === 'protocol-reviews' || lower === 'dependabot';
}

function withoutMentionEscapes(text: string): string {
  return text.replace(/\u200b/g, '');
}

function parseReferenceNumber(reference: string): number | undefined {
  const clean = withoutMentionEscapes(reference);
  const urlMatch = clean.match(/(?:issues|pull)\/(\d+)/i);
  if (urlMatch?.[1]) return Number(urlMatch[1]);
  const hashMatch = clean.match(/#(\d+)\b/);
  if (hashMatch?.[1]) return Number(hashMatch[1]);
  const plain = clean.match(/^\s*(\d+)\s*$/);
  if (plain?.[1]) return Number(plain[1]);
  return undefined;
}

function parseCommitReference(reference: string): string | undefined {
  const match = withoutMentionEscapes(reference).match(/\b([0-9a-f]{7,40})\b/i);
  return match?.[1]?.toLowerCase();
}

interface VerificationContext {
  treeAvailable: boolean;
  treeSet: Set<string>;
  retrievedLineCounts: Map<string, number>;
  relatedByNumber: Map<number, { kind: 'issue' | 'pull_request'; merged: boolean; state: string }>;
  mergedPullNumbers: Set<number>;
  commitShas: string[];
}

function commitMatches(reference: string, knownShas: string[]): boolean {
  const prefix = parseCommitReference(reference);
  if (!prefix) return false;
  return knownShas.some((sha) => sha.toLowerCase().startsWith(prefix));
}

function numbersInText(text: string): number[] {
  const numbers = new Set<number>();
  for (const match of withoutMentionEscapes(text).matchAll(/(?:#|\b(?:issue|issues|pull|pr)\s*#?|(?:issues|pull)\/)(\d+)\b/gi)) {
    if (match[1]) numbers.add(Number(match[1]));
  }
  return [...numbers];
}

function solutionHasVerifiedImplementationEvidence(
  solution: TriageOutput['proposedSolutions'][number],
  context: VerificationContext,
  verifiedReferences: TriageOutput['relatedReferences']
): boolean {
  const evidenceText = `${solution.supersededBy ?? ''}\n${solution.evidence}`;
  for (const number of numbersInText(evidenceText)) {
    if (context.mergedPullNumbers.has(number)) return true;
  }
  for (const match of withoutMentionEscapes(evidenceText).matchAll(/\b([0-9a-f]{7,40})\b/gi)) {
    const prefix = (match[1] ?? '').toLowerCase();
    if (prefix && context.commitShas.some((sha) => sha.toLowerCase().startsWith(prefix))) return true;
  }
  for (const reference of verifiedReferences) {
    if (!reference.verified) continue;
    if (reference.kind === 'commit') return true;
    if (reference.kind === 'pull_request') {
      const number = parseReferenceNumber(reference.reference);
      if (number !== undefined && context.mergedPullNumbers.has(number)) return true;
    }
  }
  return false;
}

export function verifyTriageOutput(
  output: TriageOutput,
  input: {
    issueNumber?: number;
    treeAvailable: boolean;
    treePaths: string[];
    retrievedFiles: Map<string, number>;
    relatedItems: Array<{ kind: 'issue' | 'pull_request'; number: number; merged: boolean; state: string }>;
    relatedCommits: Array<{ sha: string; message: string }>;
    contributorComments: string[];
  }
): { output: TriageOutput; warnings: string[] } {
  const warnings: string[] = [];
  const treeSet = new Set(input.treePaths);
  const relatedByNumber = new Map<number, { kind: 'issue' | 'pull_request'; merged: boolean; state: string }>();
  for (const item of input.relatedItems) relatedByNumber.set(item.number, item);
  const mergedPullNumbers = new Set(
    input.relatedItems.filter((item) => item.kind === 'pull_request' && item.merged).map((item) => item.number)
  );
  const commitShas = input.relatedCommits.map((commit) => commit.sha).filter(Boolean);
  const context: VerificationContext = {
    treeAvailable: input.treeAvailable,
    treeSet,
    retrievedLineCounts: input.retrievedFiles,
    relatedByNumber,
    mergedPullNumbers,
    commitShas
  };

  const seenFiles = new Set<string>();
  const relevantFiles = output.relevantFiles
    .map((item) => ({ ...item, path: normalizeRepoPath(item.path) ?? item.path }))
    .filter((item) => {
      if (seenFiles.has(item.path)) return false;
      seenFiles.add(item.path);
      if (input.treeAvailable && !treeSet.has(item.path)) {
        warnings.push(`Removed relevant file not present in the repository tree: ${item.path}`);
        return false;
      }
      if (!input.treeAvailable) {
        warnings.push('Repository tree was unavailable; file path existence could not be independently verified.');
        return true;
      }
      return true;
    })
    .map((item) => ({
      ...item,
      retrieved: input.retrievedFiles.has(item.path)
    }));

  const rootCauseHypotheses: TriageHypothesis[] = output.rootCauseHypotheses.map((hypothesis, index) => {
    if (hypothesis.line !== undefined && !hypothesis.file) {
      warnings.push(`Cleared line reference on hypothesis ${index + 1}: no file was specified.`);
      const { line: _line, endLine: _endLine, ...rest } = hypothesis;
      return rest;
    }
    if (!hypothesis.file) return hypothesis;
    const normalized = normalizeRepoPath(hypothesis.file);
    if (!normalized || (input.treeAvailable && !treeSet.has(normalized)) || !input.treeAvailable) {
      warnings.push(
        `Cleared unverified file reference on hypothesis ${index + 1}: ${hypothesis.file}`
      );
      const { file: _file, line: _line, endLine: _endLine, ...rest } = hypothesis;
      return rest;
    }
    const lineCount = input.retrievedFiles.get(normalized);
    if (lineCount === undefined) {
      const { line: _line, endLine: _endLine, ...rest } = hypothesis;
      if (hypothesis.line !== undefined) {
        warnings.push(
          `Cleared line reference on hypothesis ${index + 1}: content for ${normalized} was not retrieved.`
        );
      }
      return rest;
    }
    const lineValid =
      hypothesis.line === undefined ||
      (hypothesis.line >= 1 &&
        hypothesis.line <= lineCount &&
        (hypothesis.endLine === undefined || (hypothesis.endLine >= hypothesis.line && hypothesis.endLine <= lineCount)));
    if (!lineValid) {
      warnings.push(
        `Cleared invalid line reference on hypothesis ${index + 1} for ${normalized} (file has ${lineCount} lines).`
      );
      const { line: _line, endLine: _endLine, ...rest } = hypothesis;
      return rest;
    }
    return { ...hypothesis, file: normalized };
  });

  const relatedReferences = output.relatedReferences.map((reference, index) => {
    if (reference.kind === 'commit') {
      const verified = commitMatches(reference.reference, commitShas);
      if (!verified) {
        warnings.push(`Commit reference could not be verified against retrieved commits: ${reference.reference}`);
      }
      return {
        ...reference,
        verified,
        ...(verified ? {} : { verificationNote: 'Commit was not found in the retrieved related or recent commit history.' })
      };
    }
    const number = parseReferenceNumber(reference.reference);
    if (number !== undefined && input.issueNumber !== undefined && number === input.issueNumber) {
      return { ...reference, verified: true };
    }
    const item = number !== undefined ? relatedByNumber.get(number) : undefined;
    if (!item) {
      warnings.push(`Issue or pull request reference could not be verified: ${reference.reference}`);
      return {
        ...reference,
        verified: false,
        verificationNote: 'Referenced item was not found in the retrieved related issue and pull request context.'
      };
    }
    return { ...reference, verified: true };
  });

  const proposedSolutions = output.proposedSolutions.map((solution, index) => {
    let updated = { ...solution };
    if (updated.supersededBy) {
      const number = parseReferenceNumber(updated.supersededBy);
      const commit = parseCommitReference(updated.supersededBy);
      const verifiedRef =
        (number !== undefined && relatedByNumber.has(number)) ||
        (commit !== undefined && commitMatches(updated.supersededBy, commitShas));
      if (!verifiedRef) {
        warnings.push(
          `Cleared unverified supersededBy reference on solution ${index + 1}: ${updated.supersededBy}`
        );
        const { supersededBy: _supersededBy, ...rest } = updated;
        updated = rest;
      }
    }
    if (updated.alreadyImplemented === 'yes' && !solutionHasVerifiedImplementationEvidence(updated, context, relatedReferences)) {
      warnings.push(
        `Downgraded solution ${index + 1} from alreadyImplemented=yes to unknown: no verified merged pull request or commit reference supported the claim.`
      );
      updated = { ...updated, alreadyImplemented: 'unknown' };
    }
    return updated;
  });

  if (input.contributorComments.length > 0) {
    const evaluatedContributor = proposedSolutions.some((solution) => solution.source === 'contributor');
    if (!evaluatedContributor) {
      warnings.push(
        'Contributor comments were provided, but the AI output did not explicitly evaluate any contributor proposal.'
      );
    }
  }

  let outcome = output.outcome;
  let duplicateOf = output.duplicateOf;
  let resolvedBy = output.resolvedBy;

  if ((outcome === 'confirmed_actionable_bug' || outcome === 'confirmed_regression') &&
      !relevantFiles.some((file) => file.retrieved)) {
    warnings.push(
      `Downgraded outcome from ${outcome} to requires_maintainer_decision: no retrieved source file supported the confirmation.`
    );
    outcome = 'requires_maintainer_decision';
  }
  if (outcome === 'duplicate') {
    const target = duplicateOf !== undefined ? relatedByNumber.get(duplicateOf) : undefined;
    if (!target || target.kind !== 'issue' || duplicateOf === undefined) {
      warnings.push(
        'Downgraded outcome from duplicate to requires_maintainer_decision: no matching issue in the retrieved related context.'
      );
      outcome = 'requires_maintainer_decision';
      duplicateOf = undefined;
    }
  }
  if (outcome === 'already_resolved') {
    const mergedReference = resolvedBy !== undefined && (() => {
      const number = parseReferenceNumber(resolvedBy);
      return (number !== undefined && mergedPullNumbers.has(number)) ||
        commitMatches(resolvedBy, commitShas);
    })();
    const verifiedResolved = relatedReferences.some((reference) => {
      if (!reference.verified) return false;
      if (reference.kind === 'commit') return true;
      if (reference.kind !== 'pull_request') return false;
      const number = parseReferenceNumber(reference.reference);
      return number !== undefined && mergedPullNumbers.has(number);
    });
    if (!mergedReference && !verifiedResolved) {
      warnings.push(
        'Downgraded outcome from already_resolved to requires_maintainer_decision: no verified merged pull request or commit supported resolution.'
      );
      outcome = 'requires_maintainer_decision';
      resolvedBy = undefined;
    }
  }

  const { duplicateOf: _originalDuplicateOf, resolvedBy: _originalResolvedBy, ...baseOutput } = output;
  return {
    warnings,
    output: {
      ...baseOutput,
      relevantFiles,
      rootCauseHypotheses,
      relatedReferences,
      proposedSolutions,
      outcome,
      ...(duplicateOf !== undefined ? { duplicateOf } : {}),
      ...(resolvedBy !== undefined ? { resolvedBy } : {}),
      verification: {
        status: 'unverified',
        note: 'AI triage reasoning is advisory. PRØTOCOL validated cited file paths, line bounds, and references but did not reproduce the issue or execute tests.'
      }
    }
  };
}

function statusLabel(status: AIStatus, ok: boolean): string {
  if (!status.enabled) return 'Disabled';
  if (status.skipped) return 'Skipped';
  if (status.used) return ok ? 'Completed' : 'Failed';
  if (status.providers.some((provider) => provider.outcome === 'invalid_response' && provider.cause === 'protocol')) {
    return 'Failed';
  }
  if (status.providers.some((provider) => provider.outcome === 'rate_limited')) {
    return 'Unavailable (provider rate limit)';
  }
  return 'Unavailable';
}

function escapeCell(value: string): string {
  return value.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
}

export function formatTriageReport(input: {
  repository: string;
  issue: IssueInfo;
  ref: string;
  defaultBranch: string;
  commentsRetrieved: number;
  commentsTotal: number;
  sourceFiles: Array<{ path: string; reason: string; retrieved: boolean; lines?: number }>;
  treeAvailable: boolean;
  relatedItems: Array<{ kind: 'issue' | 'pull_request'; number: number; title: string; state: string; merged: boolean }>;
  relatedCommits: Array<{ sha: string; message: string }>;
  aiStatus: AIStatus;
  aiOk: boolean;
  provider?: string;
  model?: string;
  result?: TriageOutput;
  warnings: string[];
  generatedAt: string;
}): string {
  const { issue, result, aiStatus } = input;
  const lines: string[] = [];
  lines.push('## PRØTOCOL Issue Triage');
  lines.push('');
  lines.push(`**Repository:** \`${sanitizeModelText(input.repository, 200)}\` · **Issue:** #${issue.number} · **State:** ${sanitizeModelText(issue.state, 40)}`);
  lines.push(`**Title:** ${sanitizeModelText(issue.title, 400)}`);
  lines.push(`**Evaluated ref:** \`${shortSha(input.ref)}\` on \`${sanitizeModelText(input.defaultBranch, 100)}\` · **Generated:** ${input.generatedAt}`);
  lines.push(`**AI analysis status:** ${statusLabel(aiStatus, input.aiOk)}`);
  lines.push('');
  lines.push('### Analysis overview');
  lines.push('');
  lines.push(`- Issue comments retrieved: ${input.commentsRetrieved}${input.commentsTotal > input.commentsRetrieved ? ` of ${input.commentsTotal} (older or excess comments omitted)` : ''}`);
  lines.push(`- Repository files retrieved for context: ${input.sourceFiles.filter((file) => file.retrieved).length}`);
  lines.push(`- Repository tree available: ${input.treeAvailable ? 'yes' : 'no'}`);
  lines.push(`- Related issues and pull requests: ${input.relatedItems.length} · Related commits: ${input.relatedCommits.length}`);
  if (aiStatus.enabled && statusLabel(aiStatus, input.aiOk) === 'Completed') {
    const good = [...aiStatus.providers].reverse().find((provider) => provider.outcome === 'success');
    const resolvedModel = input.model ?? good?.model;
    lines.push(
      `- AI: Completed with **${input.provider ?? good?.provider ?? 'provider'}**${resolvedModel ? ` / \`${sanitizeModelText(resolvedModel, 160)}\`` : ''}.`
    );
  } else if (!aiStatus.enabled) {
    lines.push('- AI: Disabled in configuration. No AI triage outcome was produced.');
  } else if (aiStatus.skipped) {
    lines.push(`- AI: Skipped${aiStatus.detail ? ` - ${sanitizeModelText(aiStatus.detail, 300)}` : ''}. No AI triage outcome was produced.`);
  } else {
    lines.push(`- AI: ${statusLabel(aiStatus, input.aiOk)}. No AI triage outcome was produced.`);
    if (aiStatus.detail) lines.push(`  - ${sanitizeModelText(aiStatus.detail, 400)}`);
  }
  for (const provider of aiStatus.providers) {
    const cause =
      provider.cause === 'provider'
        ? 'provider-imposed'
        : provider.cause === 'configuration'
          ? 'configuration'
          : provider.cause === 'protocol'
            ? 'PRØTOCOL validation'
            : 'status';
    const causePart = provider.outcome === 'success' ? '' : ` (${cause})`;
    lines.push(
      `  - \`${sanitizeModelText(provider.provider, 60)}\`${provider.model ? ` / \`${sanitizeModelText(provider.model, 160)}\`` : ''}: ${provider.outcome}${causePart}${provider.detail ? ` - ${sanitizeModelText(provider.detail, 300)}` : ''}`
    );
  }
  lines.push('- Verification: PRØTOCOL performed deterministic context retrieval and reference validation only. It did not execute tests, builds, or reproduction steps.');
  lines.push('');

  if (!result) {
    lines.push('### Triage result');
    lines.push('');
    lines.push('No AI triage result is available for this issue. The classification, root-cause analysis, solution evaluation, and triage outcome were not produced. The retrieved issue metadata and repository context above are complete only to the stated limits.');
    lines.push('');
  } else {
    const classification = result.classification;
    lines.push('### Classification and outcome');
    lines.push('');
    lines.push(`- **Triage outcome:** \`${result.outcome}\`${result.outcome === 'duplicate' && result.duplicateOf !== undefined ? ` (duplicate of #${result.duplicateOf})` : ''}${result.outcome === 'already_resolved' && result.resolvedBy ? ` (resolved by ${sanitizeModelText(result.resolvedBy, 120)})` : ''}`);
    lines.push(`- **Primary category:** \`${classification.primaryCategory}\``);
    lines.push(`- **Categories:** ${classification.categories.map((category) => `\`${category}\``).join(', ')}`);
    lines.push(`- **Platform:** \`${classification.platform}\``);
    lines.push(`- **Component:** ${classification.component ? `\`${sanitizeModelText(classification.component, 120)}\`` : 'not identified'}`);
    lines.push(`- **Confidence:** ${Math.round(result.confidence * 100)}%`);
    lines.push('');
    lines.push('### Intake');
    lines.push('');
    lines.push(`**Problem summary:** ${sanitizeModelText(result.problemSummary, 1_500)}`);
    lines.push('');
    lines.push(`**Expected behavior:** ${result.expectedBehavior ? sanitizeModelText(result.expectedBehavior, 1_000) : 'Not stated or not inferable.'}`);
    lines.push('');
    if (result.reproduction.provided && result.reproduction.steps.length > 0) {
      lines.push('**Reproduction steps from the issue (not executed by PRØTOCOL):**');
      lines.push('');
      result.reproduction.steps.forEach((step, index) => lines.push(`${index + 1}. ${sanitizeModelText(step, 500)}`));
    } else {
      lines.push('**Reproduction steps:** Not provided or not clear from the issue.');
    }
    lines.push('');
    if (result.missingInformation.length > 0) {
      lines.push('**Missing information:**');
      lines.push('');
      for (const item of result.missingInformation) lines.push(`- ${sanitizeModelText(item, 400)}`);
      lines.push('');
    }
    lines.push('### Relevant files');
    lines.push('');
    if (result.relevantFiles.length === 0) {
      lines.push('- No relevant source files were identified from the retrieved repository context.');
    } else {
      lines.push('| File | Content retrieved | Reason |');
      lines.push('| --- | --- | --- |');
      for (const file of result.relevantFiles.slice(0, 20)) {
        lines.push(`| \`${escapeCell(file.path)}\` | ${file.retrieved ? 'yes' : 'no'} | ${escapeCell(sanitizeModelText(file.reason, 300))} |`);
      }
    }
    lines.push('');
    lines.push('### Root cause hypotheses');
    lines.push('');
    if (result.rootCauseHypotheses.length === 0) {
      lines.push('- No root cause hypotheses were produced.');
    }
    for (const hypothesis of result.rootCauseHypotheses) {
      lines.push(`- **${sanitizeModelText(hypothesis.summary, 400)}** (confidence ${Math.round(hypothesis.confidence * 100)}%, verification: unverified)`);
      if (hypothesis.file) {
        lines.push(`  - Reference: \`${sanitizeModelText(hypothesis.file, 240)}${hypothesis.line !== undefined ? `:${hypothesis.line}${hypothesis.endLine !== undefined ? `-${hypothesis.endLine}` : ''}` : ''}\` (path and line bounds validated by PRØTOCOL)`);
      } else {
        lines.push('  - Reference: no verified file reference');
      }
      lines.push(`  - Reasoning: ${sanitizeModelText(hypothesis.technicalReasoning, 1_200)}`);
      lines.push(`  - Evidence: ${sanitizeModelText(hypothesis.evidence, 800)}`);
    }
    lines.push('');
    lines.push('### Proposed solution evaluation');
    lines.push('');
    if (result.proposedSolutions.length === 0) {
      lines.push('- No proposed solutions or contributor suggestions were evaluated.');
    }
    for (const solution of result.proposedSolutions) {
      const source = solution.source === 'contributor'
        ? `contributor${solution.contributor ? ` ${solution.contributor}` : ''}`
        : solution.source;
      lines.push(`- **${sanitizeModelText(solution.summary, 500)}** (source: ${sanitizeModelText(source, 100)})`);
      lines.push(`  - Assessment: ${sanitizeModelText(solution.assessment, 1_200)}`);
      lines.push(`  - Technically valid: ${solution.technicallyValid} · Already implemented: ${solution.alreadyImplemented}${solution.supersededBy ? ` · Superseded by: ${sanitizeModelText(solution.supersededBy, 120)}` : ''}`);
      lines.push(`  - Evidence: ${sanitizeModelText(solution.evidence, 800)}`);
      if (solution.risks.length > 0) {
        lines.push(`  - Risks: ${solution.risks.map((risk) => sanitizeModelText(risk, 300)).join('; ')}`);
      }
      lines.push(`  - Confidence: ${Math.round(solution.confidence * 100)}% · Verification: unverified`);
    }
    lines.push('');
    lines.push('### Related issues, pull requests, and commits');
    lines.push('');
    if (result.relatedReferences.length === 0 && input.relatedItems.length === 0 && input.relatedCommits.length === 0) {
      lines.push('- No related issues, pull requests, or commits were found in the retrieved context.');
    } else {
      if (result.relatedReferences.length > 0) {
        lines.push('| Kind | Reference | Verified | Note |');
        lines.push('| --- | --- | --- | --- |');
        for (const reference of result.relatedReferences.slice(0, 15)) {
          const verification = reference.verified ? 'yes' : `no${reference.verificationNote ? ` - ${reference.verificationNote}` : ''}`;
          lines.push(`| ${reference.kind} | \`${escapeCell(sanitizeModelText(reference.reference, 120))}\` | ${escapeCell(verification)} | ${escapeCell(sanitizeModelText(reference.note, 300))} |`);
        }
        lines.push('');
      }
      if (input.relatedItems.length > 0) {
        lines.push('**Retrieved related items:**');
        for (const item of input.relatedItems.slice(0, 10)) {
          lines.push(`- ${item.kind === 'pull_request' ? 'PR' : 'Issue'} #${item.number}: ${sanitizeModelText(item.title, 200)} (${item.state}${item.merged ? ', merged' : ''})`);
        }
        lines.push('');
      }
      if (input.relatedCommits.length > 0) {
        lines.push('**Retrieved related commits:**');
        for (const commit of input.relatedCommits.slice(0, 10)) {
          lines.push(`- \`${shortSha(commit.sha)}\` ${sanitizeModelText(commit.message.split('\n')[0] ?? '', 200)}`);
        }
        lines.push('');
      }
    }
    lines.push('### Recommended action and verification');
    lines.push('');
    lines.push(`**Recommended action:** ${sanitizeModelText(result.recommendedAction, 1_500)}`);
    lines.push('');
    if (result.verificationSteps.length > 0) {
      lines.push('**Suggested verification steps for a maintainer:**');
      lines.push('');
      result.verificationSteps.forEach((step, index) => lines.push(`${index + 1}. ${sanitizeModelText(step, 400)}`));
      lines.push('');
    }
    lines.push('**Verification status:** unverified. AI reasoning is advisory. PRØTOCOL validated cited file paths, line bounds, and references, but did not reproduce the issue or execute tests. No issue was closed, relabeled, edited, or commented on.');
    lines.push('');
  }

  if (input.sourceFiles.length > 0) {
    lines.push('### Repository context retrieved');
    lines.push('');
    lines.push('| File | Retrieved | Reason |');
    lines.push('| --- | --- | --- |');
    for (const file of input.sourceFiles) {
      lines.push(`| \`${escapeCell(file.path)}\` | ${file.retrieved ? `yes${file.lines !== undefined ? ` (${file.lines} lines)` : ''}` : 'no'} | ${escapeCell(sanitizeModelText(file.reason, 240))} |`);
    }
    lines.push('');
  }

  if (input.warnings.length > 0) {
    lines.push('### Validation warnings and limitations');
    lines.push('');
    for (const warning of [...new Set(input.warnings)].slice(0, 25)) {
      lines.push(`- ${sanitizeModelText(warning, 400)}`);
    }
    lines.push('');
  }

  lines.push('---');
  lines.push('<sub>PRØTOCOL issue triage is read-only and advisory. It does not close, relabel, edit, or comment on issues. No tests, builds, or reproduction commands were executed.</sub>');
  lines.push('');
  return lines.join('\n');
}

export async function runIssueTriageFlow(options: RunTriageOptions): Promise<RunTriageResult> {
  const { client, config, owner, repo, issueNumber, logger } = options;
  const base: RunTriageResult = {
    skipped: true,
    issueNumber,
    analysisComplete: false,
    warnings: [],
    retrievedFiles: 0,
    relatedItems: 0,
    relatedCommits: 0
  };
  if (!config.general.enabled || !config.issues.enabled || !config.issues.triage.enabled) {
    return { ...base, reason: 'Issue triage is disabled in configuration.' };
  }

  let issue: IssueInfo;
  try {
    issue = await client.getIssue(owner, repo, issueNumber);
  } catch (error) {
    return { ...base, skipped: false, reason: `Could not retrieve issue #${issueNumber}: ${errorMessage(error)}` };
  }
  if (issue.pull_request) {
    return { ...base, reason: `Item #${issueNumber} is a pull request, not an issue.` };
  }

  const warnings: string[] = [];
  const secrets = options.secrets ?? [];
  const now = options.now ?? new Date();
  const rawComments = await client.listIssueComments(owner, repo, issueNumber).catch((error) => {
    warnings.push(`Issue comments could not be retrieved: ${errorMessage(error)}`);
    return [] as Array<Record<string, unknown>>;
  });
  const usableComments: TriageIssueComment[] = rawComments
    .filter((comment) => {
      const body = typeof comment.body === 'string' ? comment.body : '';
      if (!body.trim() || body.includes('<!-- protocol:')) return false;
      const author = normalizeCommentAuthor(comment.user);
      return !isAutomatedAuthor(author);
    })
    .map((comment) => ({
      author: normalizeCommentAuthor(comment.user),
      body: String(comment.body ?? ''),
      ...(typeof comment.created_at === 'string' ? { createdAt: comment.created_at } : {})
    }));
  const maxComments = config.issues.triage.max_comments;
  let comments: TriageIssueComment[] = usableComments;
  let commentsTruncated = false;
  if (usableComments.length > maxComments) {
    commentsTruncated = true;
    if (maxComments === 0) comments = [];
    else {
      const head = usableComments.slice(0, Math.min(5, maxComments));
      const tail = usableComments.slice(Math.max(head.length, usableComments.length - (maxComments - head.length)));
      comments = [...head, ...tail];
    }
  }

  const repoInfo = await client.getRepository(owner, repo);
  let ref = repoInfo.defaultBranch;
  try {
    ref = await client.getBranchHead(owner, repo, repoInfo.defaultBranch);
  } catch (error) {
    warnings.push(`Could not resolve the default branch head; using branch name ${repoInfo.defaultBranch}: ${errorMessage(error)}`);
  }

  let treeAvailable = false;
  let treePaths: string[] = [];
  try {
    const tree = await client.getTree(owner, repo, ref);
    treePaths = tree.entries.filter((entry) => entry.type === 'blob').map((entry) => entry.path).filter(isEligibleContextPath);
    treeAvailable = true;
    if (tree.truncated) warnings.push('The repository tree response was truncated; some repository paths may be missing.');
  } catch (error) {
    warnings.push(`Repository tree could not be retrieved; file-level investigation is limited: ${errorMessage(error)}`);
  }

  const issueText = `${issue.title}\n${issue.body ?? ''}\n${comments.map((comment) => comment.body).join('\n')}`;
  const candidateFiles = rankContextCandidates(treePaths, issueText, config.issues.triage.max_context_files);
  let remainingBudget = config.issues.triage.context_char_budget;
  const sourceFiles: Array<{ path: string; reason: string; content: string }> = [];
  const retrievedFiles = new Map<string, number>();
  for (const candidate of candidateFiles) {
    if (remainingBudget <= 500) break;
    if (isSensitivePath(candidate.path)) continue;
    try {
      const fetched = await client.getContent(owner, repo, candidate.path, ref);
      if (!fetched || fetched.text.includes('\0')) continue;
      const clipped = truncate(fetched.text, Math.min(16_000, remainingBudget));
      sourceFiles.push({ path: candidate.path, reason: candidate.reason, content: clipped });
      retrievedFiles.set(candidate.path, clipped.split(/\r?\n/).length);
      remainingBudget -= clipped.length;
    } catch (error) {
      logger.debug(`Triage context fetch skipped for ${candidate.path}: ${errorMessage(error)}`);
    }
  }
  if (sourceFiles.length === 0) warnings.push('No repository source files were retrieved for issue context.');

  const titleTokens = tokenizeText(`${issue.title}\n${issue.body ?? ''}`);
  const richTokens = new Set(issueTokens(issueText));

  const [pullsResult, issuesResult, recentCommitsResult] = await Promise.all([
    client.listPulls(owner, repo, { state: 'all', limit: 50 }).catch((error) => {
      warnings.push(`Related pull requests could not be listed: ${errorMessage(error)}`);
      return [] as PullRequestInfo[];
    }),
    client.listIssues(owner, repo, { state: 'all', limit: 100 }).catch((error) => {
      warnings.push(`Related issues could not be listed: ${errorMessage(error)}`);
      return [] as IssueInfo[];
    }),
    client.listCommits(owner, repo, { perPage: 30 }).catch((error) => {
      warnings.push(`Recent commits could not be listed: ${errorMessage(error)}`);
      return [];
    })
  ]);

  interface RankedRelated {
    item: {
      kind: 'issue' | 'pull_request';
      number: number;
      title: string;
      state: string;
      merged: boolean;
      url: string;
      body: string;
    };
    explicit: boolean;
    similarity: number;
  }
  const relatedCandidates: RankedRelated[] = [];
  for (const pull of pullsResult) {
    const text = `${pull.title}\n${pull.body ?? ''}`;
    const explicit = referencesNumber(text, issueNumber) || referencesNumber(issueText, pull.number);
    const similarity = Math.max(jaccardSimilarity(titleTokens, tokenizeText(text)), jaccardSimilarity(richTokens, new Set(issueTokens(text))));
    if (!explicit && similarity < 0.2) continue;
    relatedCandidates.push({
      explicit,
      similarity,
      item: {
        kind: 'pull_request',
        number: pull.number,
        title: pull.title,
        state: pull.state,
        merged: Boolean(pull.merged_at ?? pull.merged),
        url: pull.html_url,
        body: pull.body ?? ''
      }
    });
  }
  for (const other of issuesResult) {
    if (other.number === issueNumber) continue;
    const text = `${other.title}\n${other.body ?? ''}`;
    const explicit = referencesNumber(text, issueNumber) || referencesNumber(issueText, other.number);
    const similarity = Math.max(jaccardSimilarity(titleTokens, tokenizeText(text)), jaccardSimilarity(richTokens, new Set(issueTokens(text))));
    if (!explicit && similarity < 0.25) continue;
    relatedCandidates.push({
      explicit,
      similarity,
      item: {
        kind: 'issue',
        number: other.number,
        title: other.title,
        state: other.state,
        merged: false,
        url: other.html_url,
        body: other.body ?? ''
      }
    });
  }
  relatedCandidates.sort(
    (a, b) =>
      Number(b.explicit) - Number(a.explicit) || b.similarity - a.similarity || b.item.number - a.item.number
  );
  const relatedItems = relatedCandidates.slice(0, config.issues.triage.max_related_items).map((entry) => entry.item);

  const commitMap = new Map<string, { sha: string; message: string }>();
  for (const pull of relatedCandidates.filter((entry) => entry.item.kind === 'pull_request' && entry.explicit).slice(0, 3)) {
    try {
      const commits = await client.listPullCommits(owner, repo, pull.item.number);
      for (const commit of commits.slice(0, 20)) {
        if (!commitMap.has(commit.sha)) commitMap.set(commit.sha, { sha: commit.sha, message: commit.message });
      }
    } catch (error) {
      warnings.push(`Commits for related pull request #${pull.item.number} could not be retrieved: ${errorMessage(error)}`);
    }
  }
  for (const commit of recentCommitsResult) {
    if (commitMap.has(commit.sha)) continue;
    if (referencesNumber(commit.message, issueNumber) || commitMap.size < 10) {
      commitMap.set(commit.sha, commit);
    }
  }
  const relatedCommits = [...commitMap.values()].slice(0, 20);

  const promptTreePaths = [
    ...sourceFiles.map((file) => file.path),
    ...treePaths.filter((filePath) => !sourceFiles.some((file) => file.path === filePath))
  ].slice(0, 400);

  const aiManager =
    options.aiManager ??
    new AIProviderManager({
      ...(options.env ? { env: options.env } : {}),
      ...(options.apiKeyInput !== undefined ? { apiKeyInput: options.apiKeyInput } : {}),
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      ...(options.sleepFn ? { sleepFn: options.sleepFn } : {}),
      logger
    });

  const aiResult = await runIssueTriage({
    config,
    promptInput: {
      repository: `${owner}/${repo}`,
      issue,
      comments: comments.map((comment) => ({ ...comment, body: redactSensitiveText(comment.body, secrets) })),
      commentsTruncated,
      defaultBranch: repoInfo.defaultBranch,
      ref,
      treePaths: promptTreePaths,
      sourceFiles,
      relatedItems,
      relatedCommits,
      repositoryGuidance: config.repository_guidance,
      maxIssueChars: config.issues.triage.max_issue_chars
    },
    ...(options.secrets ? { secrets: options.secrets } : {}),
    ...(options.apiKeyInput ? { apiKeyInput: options.apiKeyInput } : {}),
    ...(options.env ? { env: options.env } : {}),
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.sleepFn ? { sleepFn: options.sleepFn } : {}),
    logger,
    aiManager
  });

  let verifiedResult: TriageOutput | undefined;
  const allWarnings = [...warnings];
  if (aiResult.result) {
    const contributorComments = comments
      .filter((comment) => !isAutomatedAuthor(comment.author))
      .map((comment) => comment.author);
    const verification = verifyTriageOutput(aiResult.result, {
      issueNumber,
      treeAvailable,
      treePaths,
      retrievedFiles,
      relatedItems: relatedItems.map((item) => ({
        kind: item.kind,
        number: item.number,
        merged: item.merged,
        state: item.state
      })),
      relatedCommits,
      contributorComments
    });
    verifiedResult = verification.output;
    allWarnings.push(...verification.warnings);
  } else if (aiResult.status.enabled) {
    allWarnings.push(
      `AI triage did not produce a valid result: ${aiResult.status.detail ?? 'provider unavailable or response rejected'}`
    );
  } else {
    allWarnings.push('AI triage is disabled in configuration; no AI analysis was performed.');
  }

  const report = formatTriageReport({
    repository: `${owner}/${repo}`,
    issue,
    ref,
    defaultBranch: repoInfo.defaultBranch,
    commentsRetrieved: comments.length,
    commentsTotal: usableComments.length,
    sourceFiles: sourceFiles.map((file) => ({
      path: file.path,
      reason: file.reason,
      retrieved: true,
      lines: retrievedFiles.get(file.path) ?? file.content.split(/\r?\n/).length
    })),
    treeAvailable,
    relatedItems,
    relatedCommits,
    aiStatus: aiResult.status,
    aiOk: aiResult.ok,
    ...(aiResult.provider ? { provider: aiResult.provider } : {}),
    ...(aiResult.model ? { model: aiResult.model } : {}),
    ...(verifiedResult ? { result: verifiedResult } : {}),
    warnings: allWarnings,
    generatedAt: now.toISOString()
  });

  const stateDir = options.stateDir ?? process.env.PROTOCOL_STATE_DIR ?? '.protocol-state';
  const reportPath = options.reportPath ?? path.join(stateDir, 'triage-report.md');
  try {
    await mkdir(path.dirname(reportPath), { recursive: true });
    await writeFile(reportPath, report, 'utf8');
  } catch (error) {
    allWarnings.push(`Triage report could not be written to ${reportPath}: ${errorMessage(error)}`);
    logger.warn(`Could not write triage report: ${errorMessage(error)}`);
  }

  logger.info(
    `Issue #${issueNumber} triage: AI ${statusLabel(aiResult.status, aiResult.ok).toLowerCase()}, outcome=${verifiedResult?.outcome ?? 'none'}, files=${sourceFiles.length}, related=${relatedItems.length}.`
  );

  return {
    skipped: false,
    issueNumber,
    reportPath,
    markdown: report,
    aiStatus: aiResult.status,
    ...(verifiedResult ? { outcome: verifiedResult.outcome, result: verifiedResult } : {}),
    analysisComplete: Boolean(verifiedResult && aiResult.ok),
    ...(aiResult.provider ? { provider: aiResult.provider } : {}),
    ...(aiResult.model ? { model: aiResult.model } : {}),
    warnings: [...new Set(allWarnings)],
    retrievedFiles: sourceFiles.length,
    relatedItems: relatedItems.length,
    relatedCommits: relatedCommits.length
  };
}
