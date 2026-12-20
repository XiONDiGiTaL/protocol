import type { ProtocolConfig } from './config.js';
import type { GitHubClient } from './github.js';
import type { Logger } from './logger.js';
import { buildDiffIndex, normalizeRepoPath, type DiffIndex } from './diff.js';
import {
  dedupeCurrentFindings,
  finalizeFindings,
  reconcileFindings,
  type AnalysisCompleteness
} from './findings.js';
import { runAIPush } from './ai/push.js';
import { AIProviderManager, isOperationEnabled } from './ai/provider.js';
import { scanSecrets } from './static/secrets.js';
import { scanPatterns } from './static/patterns.js';
import { runSemgrep, type ProcessRunner } from './static/semgrep.js';
import { scanDependencies } from './static/dependencies.js';
import {
  PUSH_ANALYSIS_VERSION,
  PUSH_CHECK_NAME,
  buildPushAnnotations,
  existingPushRunForCommit,
  findPreviousPushState,
  formatPushCheck,
  pushExternalId
} from './push-report.js';
import {
  CATEGORIES,
  meetsSeverity,
  severityRank,
  type AIStatus,
  type CheckAnnotation,
  type ClassifiedFinding,
  type CommitDetails,
  type Finding,
  type PullRequestFile,
  type RawFinding,
  type RelatedCommit,
  type ReviewState,
  type ReviewStateFinding,
  type ToolStatus
} from './types.js';
import { errorMessage, isSensitivePath, shortSha } from './util.js';

export interface RunPushOptions {
  client: GitHubClient;
  config: ProtocolConfig;
  owner: string;
  repo: string;
  branch: string;
  before: string;
  after: string;
  forced?: boolean;
  initial?: boolean;
  logger: Logger;
  forceReanalysis?: boolean;
  apiKeyInput?: string;
  env?: NodeJS.ProcessEnv;
  secrets?: string[];
  fetchImpl?: typeof fetch;
  sleepFn?: (ms: number) => Promise<void>;
  semgrepRunner?: ProcessRunner;
  aiManager?: AIProviderManager;
  now?: Date;
}

export interface RunPushResult {
  skipped: boolean;
  reason?: string;
  checkRunId?: number;
  checkRunUrl?: string;
  checkConclusion?: 'success' | 'failure' | 'neutral';
  findingsCount: number;
  openCount: number;
  confirmedCount: number;
  advisoryCount: number;
  newFindings: number;
  recurringFindings: number;
  resolvedFindings: number;
  regressionFindings: number;
  aiStatus?: AIStatus;
  state?: ReviewState;
  toolStatuses: ToolStatus[];
  complete: boolean;
  incompleteReasons: string[];
  notes: string[];
  commitsCount: number;
  filesCount: number;
  analyzedFilesCount: number;
  duplicateSkipped?: boolean;
  reanalyzed?: boolean;
}

interface PushRange {
  commits: RelatedCommit[];
  files: PullRequestFile[];
  initial: boolean;
  aborted: boolean;
  incompleteReasons: string[];
  notes: string[];
  rangeIncomplete: boolean;
}

const ZERO_SHA = /^0{40}$/;
const BINARY_EXTENSION = /\.(?:png|jpe?g|gif|webp|ico|pdf|zip|gz|tgz|tar|jar|exe|dll|bin|so|dylib|woff2?|ttf|otf|mp3|mp4|mov|avi|class|wasm)$/i;
const MANIFEST_BASENAME = /^(?:package-lock\.json|npm-shrinkwrap\.json|requirements(?:[-_.].*)?\.txt|go\.mod|cargo\.lock|gemfile\.lock)$/i;
const SENSITIVE_TEMP_PATH = /(?:^|\/)(?:\.env(?:\..*)?|\.git\/|id_rsa|id_ed25519)$/i;

function isSensitiveTempPath(filePath: string): boolean {
  const base = (filePath.split('/').pop() ?? '').toLowerCase();
  return base === '.env' || base.startsWith('.env.') || /\.(?:pem|key|p12|pfx)$/.test(base) || SENSITIVE_TEMP_PATH.test(filePath);
}

function skippedResult(reason: string, extra: Partial<RunPushResult> = {}): RunPushResult {
  return {
    skipped: true,
    reason,
    findingsCount: 0,
    openCount: 0,
    confirmedCount: 0,
    advisoryCount: 0,
    newFindings: 0,
    recurringFindings: 0,
    resolvedFindings: 0,
    regressionFindings: 0,
    toolStatuses: [],
    complete: true,
    incompleteReasons: [],
    notes: [],
    commitsCount: 0,
    filesCount: 0,
    analyzedFilesCount: 0,
    ...extra
  };
}

function firstLine(message: string): string {
  return (message.split(/\r?\n/)[0] ?? '').slice(0, 200);
}

async function collectCompare(
  client: GitHubClient,
  owner: string,
  repo: string,
  before: string,
  after: string,
  maxCommits: number
): Promise<{ commits: RelatedCommit[]; files: PullRequestFile[]; totalCommits: number; truncated: boolean; abortedReason?: string }> {
  const first = await client.compareCommits(owner, repo, before, after, 1, 100);
  const total = Math.max(first.total_commits, first.commits.length);
  if (total > maxCommits) {
    return {
      commits: first.commits,
      files: first.files,
      totalCommits: total,
      truncated: true,
      abortedReason: `Push range contains ${total} commit(s), exceeding push_analysis.max_commit_range (${maxCommits}); no files were analyzed.`
    };
  }
  const bySha = new Map<string, RelatedCommit>();
  for (const commit of first.commits) if (commit.sha) bySha.set(commit.sha, commit);
  let page = 2;
  while (bySha.size < total && page <= Math.ceil(total / 100) + 2) {
    const next = await client.compareCommits(owner, repo, before, after, page, 100);
    let added = 0;
    for (const commit of next.commits) {
      if (commit.sha && !bySha.has(commit.sha)) {
        bySha.set(commit.sha, commit);
        added += 1;
      }
    }
    if (added === 0) break;
    page += 1;
  }
  const commits = [...bySha.values()];
  const truncated = commits.length < total;
  const fileMap = new Map<string, PullRequestFile>();
  for (const file of first.files) fileMap.set(file.filename, file);
  if (first.files.length >= 300) {
    for (const commit of commits) {
      try {
        const details = await client.getCommitDetails(owner, repo, commit.sha);
        for (const file of details.files) {
          if (!fileMap.has(file.filename)) fileMap.set(file.filename, file);
        }
      } catch {
        // Coverage is reported incomplete below when any per-commit diff cannot be retrieved.
        return {
          commits,
          files: [...fileMap.values()],
          totalCommits: total,
          truncated: true
        };
      }
    }
  }
  return { commits, files: [...fileMap.values()], totalCommits: total, truncated };
}

async function collectInitial(
  client: GitHubClient,
  owner: string,
  repo: string,
  after: string,
  maxCommits: number
): Promise<PushRange> {
  const incompleteReasons: string[] = [];
  const notes: string[] = [];
  let details: CommitDetails;
  try {
    details = await client.getCommitDetails(owner, repo, after);
  } catch (error) {
    return {
      commits: [],
      files: [],
      initial: true,
      aborted: true,
      incompleteReasons: [`Could not retrieve the initial commit ${shortSha(after)}: ${errorMessage(error)}`],
      notes,
      rangeIncomplete: true
    };
  }
  const chain: RelatedCommit[] = [{ sha: after, message: details.message }];
  let parent: string | undefined = details.parents[0];
  while (parent) {
    if (chain.length >= maxCommits) {
      return {
        commits: chain,
        files: [],
        initial: true,
        aborted: true,
        incompleteReasons: [
          `Initial push history exceeds push_analysis.max_commit_range (${maxCommits}); no files were analyzed.`
        ],
        notes,
        rangeIncomplete: true
      };
    }
    try {
      const summary = await client.getCommitSummary(owner, repo, parent);
      chain.push({ sha: parent, message: summary.message });
      parent = summary.parents[0];
    } catch (error) {
      return {
        commits: chain,
        files: [],
        initial: true,
        aborted: true,
        incompleteReasons: [`Could not walk initial push history at ${shortSha(parent)}: ${errorMessage(error)}`],
        notes,
        rangeIncomplete: true
      };
    }
  }
  const commits = [...chain].reverse();
  const tree = await client.getTree(owner, repo, after);
  if (tree.truncated) {
    incompleteReasons.push('The repository tree response was truncated by GitHub; initial push coverage is incomplete.');
  }
  const files: PullRequestFile[] = tree.entries
    .filter((entry) => entry.type === 'blob')
    .map((entry) => ({
      filename: entry.path,
      status: 'added' as const,
      additions: 0,
      deletions: 0,
      changes: 0
    }));
  notes.push(`Initial push analyzed the full resulting tree at ${shortSha(after)} (${files.length} file(s)).`);
  if (details.truncated) incompleteReasons.push('The resulting commit file listing was truncated by GitHub.');
  return {
    commits,
    files,
    initial: true,
    aborted: false,
    incompleteReasons,
    notes,
    rangeIncomplete: tree.truncated
  };
}

async function collectRange(
  client: GitHubClient,
  owner: string,
  repo: string,
  before: string,
  after: string,
  initial: boolean,
  forced: boolean,
  maxCommits: number
): Promise<PushRange> {
  const notes: string[] = [];
  const incompleteReasons: string[] = [];
  if (initial || ZERO_SHA.test(before)) {
    const initialRange = await collectInitial(client, owner, repo, after, maxCommits);
    return { ...initialRange };
  }
  try {
    const compare = await collectCompare(client, owner, repo, before, after, maxCommits);
    if (compare.abortedReason) {
      return {
        commits: compare.commits,
        files: [],
        initial: false,
        aborted: true,
        incompleteReasons: [compare.abortedReason],
        notes,
        rangeIncomplete: true
      };
    }
    if (compare.truncated) {
      incompleteReasons.push('The GitHub compare response did not return the full commit/file range; analysis is incomplete.');
    }
    if (compare.files.length >= 300) {
      notes.push('The compare API returned its 300-file page; changed files were supplemented from per-commit diffs.');
    }
    if (forced) notes.push('Force push detected. History tracking uses the prior commit check run when available.');
    return {
      commits: compare.commits,
      files: compare.files,
      initial: false,
      aborted: false,
      incompleteReasons,
      notes,
      rangeIncomplete: compare.truncated
    };
  } catch (error) {
    if (!forced) {
      return {
        commits: [],
        files: [],
        initial: false,
        aborted: true,
        incompleteReasons: [`Could not compare ${shortSha(before)}...${shortSha(after)}: ${errorMessage(error)}`],
        notes,
        rangeIncomplete: true
      };
    }
    try {
      const details = await client.getCommitDetails(owner, repo, after);
      const parent = details.parents[0];
      let files = details.files;
      let commits: RelatedCommit[] = [{ sha: after, message: details.message }];
      if (parent) {
        const compare = await collectCompare(client, owner, repo, parent, after, maxCommits);
        if (compare.abortedReason) {
          return {
            commits: compare.commits,
            files: [],
            initial: false,
            aborted: true,
            incompleteReasons: [compare.abortedReason],
            notes,
            rangeIncomplete: true
          };
        }
        files = compare.files;
        commits = compare.commits.length > 0 ? compare.commits : commits;
      }
      return {
        commits,
        files,
        initial: false,
        aborted: false,
        incompleteReasons: [
          `The original base commit ${shortSha(before)} could not be compared after the force push. Analysis fell back to parent ${shortSha(parent ?? after)}..${shortSha(after)} and is incomplete for the original pushed range.`
        ],
        notes,
        rangeIncomplete: true
      };
    } catch (fallbackError) {
      return {
        commits: [],
        files: [],
        initial: false,
        aborted: true,
        incompleteReasons: [
          `Could not compare ${shortSha(before)}...${shortSha(after)}: ${errorMessage(error)}`,
          `Force-push parent fallback also failed: ${errorMessage(fallbackError)}`
        ],
        notes,
        rangeIncomplete: true
      };
    }
  }
}

function emptyAI(enabled: boolean, detail: string): AIStatus {
  return { enabled, used: false, detail, providers: [] };
}

function reconcileCompleteness(completeness: AnalysisCompleteness, rangeIncomplete: boolean): AnalysisCompleteness {
  if (!rangeIncomplete) return completeness;
  return { ai: false, secretScan: false, patternScan: false, semgrep: false, dependencyScan: false };
}

function mergeHistoryFindings(
  reconciled: ReviewStateFinding[],
  previous: ReviewStateFinding[] | undefined,
  inScope: Set<string>
): ReviewStateFinding[] {
  const merged = new Map<string, ReviewStateFinding>();
  if (previous) {
    for (const finding of previous) {
      if (!inScope.has(finding.path)) merged.set(finding.fingerprint, finding);
    }
  }
  for (const finding of reconciled) merged.set(finding.fingerprint, finding);
  const list = [...merged.values()];
  list.sort((a, b) => {
    const order = (status: ReviewStateFinding['status']): number =>
      status === 'open' ? 0 : status === 'false_positive' ? 1 : 2;
    const byStatus = order(a.status) - order(b.status);
    if (byStatus !== 0) return byStatus;
    const bySeverity = severityRank(a.severity) - severityRank(b.severity);
    if (bySeverity !== 0) return bySeverity;
    return a.path.localeCompare(b.path) || a.line - b.line;
  });
  return list.slice(0, 100);
}

export async function runPush(options: RunPushOptions): Promise<RunPushResult> {
  const { client, config, owner, repo, branch, after, logger } = options;
  const repository = `${owner}/${repo}`;
  const pushConfig = config.push_analysis;
  if (!config.general.enabled) return skippedResult('PRØTOCOL is disabled in configuration.');
  if (!pushConfig.enabled) return skippedResult('Push analysis is disabled in configuration.');
  if (!pushConfig.repositories.some((item) => item.toLowerCase() === repository.toLowerCase())) {
    return skippedResult(
      `Repository ${repository} is not enabled for push analysis. Add it to push_analysis.repositories to opt in.`
    );
  }
  if (!pushConfig.branches.includes(branch)) {
    return skippedResult(`Branch ${branch} is not enabled for push analysis (push_analysis.branches).`);
  }
  if (!/^[0-9a-f]{40}$/i.test(after)) {
    return skippedResult('Push event did not contain a valid resulting commit SHA.');
  }
  const now = options.now ?? new Date();
  const nowIso = now.toISOString();
  const before = options.before && /^[0-9a-f]{40}$/i.test(options.before) && !ZERO_SHA.test(options.before) ? options.before : '';
  const initial = Boolean(options.initial) || !before;
  const forced = Boolean(options.forced);
  const externalId = pushExternalId(repository, branch, after, PUSH_ANALYSIS_VERSION);
  const emptyRange = !initial && before === after;

  let afterRuns: Array<Record<string, unknown>> = [];
  try {
    afterRuns = await client.listCheckRuns(owner, repo, after, {
      checkName: PUSH_CHECK_NAME,
      filter: 'all'
    });
  } catch (error) {
    logger.debug(`Could not list existing push check runs for ${shortSha(after)}: ${errorMessage(error)}`);
  }
  const existingCurrent = existingPushRunForCommit(afterRuns, { expectedExternalId: externalId });
  const existingAny = existingPushRunForCommit(afterRuns, { allowAnyVersion: true });
  const existingToUpdate = existingCurrent ?? existingAny;
  const forceReanalysis = Boolean(options.forceReanalysis) || forced;
  if (existingCurrent && !forceReanalysis && pushConfig.reanalysis !== 'always') {
    const conclusion = typeof existingCurrent.conclusion === 'string' ? existingCurrent.conclusion : undefined;
    return skippedResult(
      `Commit ${shortSha(after)} already has a ${PUSH_CHECK_NAME} check run for analysis version ${PUSH_ANALYSIS_VERSION}; duplicate analysis suppressed.`,
      {
        duplicateSkipped: true,
        ...(conclusion === 'success' || conclusion === 'failure' || conclusion === 'neutral'
          ? { checkConclusion: conclusion }
          : {})
      }
    );
  }
  if (existingAny && !existingCurrent && !forceReanalysis && pushConfig.reanalysis === 'never') {
    return skippedResult(
      `Commit ${shortSha(after)} already has a ${PUSH_CHECK_NAME} check run and push_analysis.reanalysis is never; reanalysis suppressed.`,
      { duplicateSkipped: true }
    );
  }

  let previousState: ReviewState | null = null;
  const historyNotes: string[] = [];
  if (!initial && before && before !== after) {
    try {
      const beforeRuns = await client.listCheckRuns(owner, repo, before, {
        checkName: PUSH_CHECK_NAME,
        filter: 'all'
      });
      const history = findPreviousPushState(beforeRuns, {
        repository,
        branch,
        analysisVersion: PUSH_ANALYSIS_VERSION
      });
      if (history) previousState = history.state;
      else historyNotes.push(`No prior ${PUSH_CHECK_NAME} history marker was found at ${shortSha(before)} for analysis version ${PUSH_ANALYSIS_VERSION}.`);
    } catch (error) {
      historyNotes.push(`Could not load previous push history at ${shortSha(before)}: ${errorMessage(error)}`);
    }
  }

  const range = emptyRange
    ? ({
        commits: [],
        files: [],
        initial: false,
        aborted: false,
        incompleteReasons: [],
        notes: ['Push range is empty (before and after are the same commit); no files were analyzed.'],
        rangeIncomplete: false
      } as PushRange)
    : await collectRange(client, owner, repo, before, after, initial, forced, pushConfig.max_commit_range);
  const incompleteReasons = [...range.incompleteReasons];
  const notes = [...historyNotes, ...range.notes];
  const commits = range.commits;
  const allFiles = range.files;
  const totalChangedFiles = allFiles.length;

  let state: ReviewState = previousState
    ? {
        ...previousState,
        headSha: after,
        reviewedAt: nowIso,
        run: previousState.run + 1
      }
    : { version: 1, headSha: after, reviewedAt: nowIso, run: 1, findings: [] };
  let toolStatuses: ToolStatus[] = [];
  let classified: ClassifiedFinding[] = [];
  let diff: DiffIndex = buildDiffIndex([]);
  const changedContents = new Map<string, string>();
  let analyzedFilesCount = 0;
  let complete = false;
  let aiStatus: AIStatus = emptyAI(false, 'No analysis was run.');
  let aiSummary = '';
  let currentFindings: Finding[] = [];

  const createOrUpdateCheck = async (input: {
    conclusion: 'success' | 'failure' | 'neutral';
    checkState: ReviewState;
    annotations: CheckAnnotation[];
    aiSummaryText?: string;
  }): Promise<RunPushResult> => {
    const formatted = formatPushCheck({
      repository,
      branch,
      before: before || '0000000000000000000000000000000000000000',
      after,
      forced,
      initial,
      commits,
      files: allFiles,
      totalChangedFiles,
      analyzedFiles: analyzedFilesCount,
      classified,
      state: input.checkState,
      aiStatus,
      toolStatuses,
      complete,
      incompleteReasons,
      notes,
      analysisVersion: PUSH_ANALYSIS_VERSION,
      checkConclusion: input.conclusion,
      config,
      ...(aiSummaryText ? { aiSummary: aiSummaryText } : {})
    });
    const existingId = existingToUpdate && typeof existingToUpdate.id === 'number' ? existingToUpdate.id : undefined;
    const existingOutput =
      existingToUpdate && existingToUpdate.output && typeof existingToUpdate.output === 'object'
        ? (existingToUpdate.output as Record<string, unknown>)
        : {};
    const hadAnnotations = Array.isArray(existingOutput.annotations) && existingOutput.annotations.length > 0;
    const outputAnnotations = hadAnnotations ? [] : input.annotations;
    const output = {
      title: formatted.title,
      summary: formatted.summary,
      text: formatted.text,
      ...(outputAnnotations.length > 0 ? { annotations: outputAnnotations } : {})
    };
    let runResponse: Record<string, unknown>;
    let reanalyzed = false;
    if (existingId !== undefined) {
      reanalyzed = true;
      try {
        runResponse = await client.updateCheckRun(owner, repo, existingId, {
          name: PUSH_CHECK_NAME,
          status: 'completed',
          conclusion: input.conclusion,
          completed_at: nowIso,
          external_id: externalId,
          output
        });
      } catch (error) {
        logger.warn(`Could not update push check run ${existingId}; creating a replacement: ${errorMessage(error)}`);
        runResponse = await client.createCheckRun(owner, repo, {
          name: PUSH_CHECK_NAME,
          head_sha: after,
          status: 'completed',
          conclusion: input.conclusion,
          completed_at: nowIso,
          external_id: externalId,
          output
        });
      }
    } else {
      runResponse = await client.createCheckRun(owner, repo, {
        name: PUSH_CHECK_NAME,
        head_sha: after,
        status: 'completed',
        conclusion: input.conclusion,
        completed_at: nowIso,
        external_id: externalId,
        output
      });
    }
    const open = classified.filter((item) => item.state !== 'resolved' && item.state !== 'false_positive');
    const confirmed = open.filter((item) => item.finding.source === 'deterministic').length;
    const advisory = open.filter((item) => item.finding.source === 'ai').length;
    const result: RunPushResult = {
      skipped: false,
      ...(typeof runResponse.id === 'number' ? { checkRunId: runResponse.id } : {}),
      ...(typeof runResponse.html_url === 'string' ? { checkRunUrl: runResponse.html_url } : {}),
      checkConclusion: input.conclusion,
      findingsCount: currentFindings.length,
      openCount: open.length,
      confirmedCount: confirmed,
      advisoryCount: advisory,
      newFindings: classified.filter((item) => item.state === 'new').length,
      recurringFindings: classified.filter((item) => item.state === 'existing' || item.state === 'persisting').length,
      resolvedFindings: classified.filter((item) => item.state === 'resolved').length,
      regressionFindings: classified.filter((item) => item.state === 'regression').length,
      aiStatus,
      state: input.checkState,
      toolStatuses,
      complete,
      incompleteReasons,
      notes,
      commitsCount: commits.length,
      filesCount: totalChangedFiles,
      analyzedFilesCount,
      ...(reanalyzed ? { reanalyzed: true } : {})
    };
    return result;
  };

  if (range.aborted) {
    complete = false;
    toolStatuses = [{ name: 'push-range', status: 'failed', detail: incompleteReasons[0] ?? 'Push range could not be analyzed completely.' }];
    aiStatus = emptyAI(false, 'Analysis did not run for the aborted push range.');
    state = previousState
      ? { ...state, findings: previousState.findings }
      : state;
    return createOrUpdateCheck({ conclusion: 'neutral', checkState: state, annotations: [] });
  }

  if (emptyRange) {
    complete = true;
    toolStatuses = [{ name: 'push-range', status: 'skipped', detail: 'Empty range; no files were analyzed.' }];
    aiStatus = emptyAI(false, 'Empty push range; no AI analysis was needed.');
    return createOrUpdateCheck({ conclusion: 'success', checkState: state, annotations: [] });
  }

  let filesToAnalyze = allFiles;
  if (allFiles.length > pushConfig.max_changed_files) {
    incompleteReasons.push(
      `Changed files (${allFiles.length}) exceed push_analysis.max_changed_files (${pushConfig.max_changed_files}); analyzed the first ${pushConfig.max_changed_files} file(s).`
    );
    filesToAnalyze = allFiles.slice(0, pushConfig.max_changed_files);
  }
  analyzedFilesCount = filesToAnalyze.length;
  diff = buildDiffIndex(filesToAnalyze);

  let contentLimitExceeded = false;
  let retrievalFailed = false;
  let retrievedChars = 0;
  let binaryFiles = 0;
  const skippedContentPaths: string[] = [];
  for (const file of diff.list) {
    if (file.status === 'removed') continue;
    if (BINARY_EXTENSION.test(file.path)) {
      binaryFiles += 1;
      continue;
    }
    if (contentLimitExceeded) {
      skippedContentPaths.push(file.path);
      continue;
    }
    try {
      const content = await client.getContent(owner, repo, file.path, after);
      if (!content) {
        retrievalFailed = true;
        incompleteReasons.push(`Could not retrieve content for \`${file.path}\` at ${shortSha(after)}.`);
        continue;
      }
      if (content.text.includes('\0')) {
        binaryFiles += 1;
        continue;
      }
      if (retrievedChars + content.text.length > pushConfig.max_retrieved_content) {
        contentLimitExceeded = true;
        incompleteReasons.push(
          `Retrieved content limit push_analysis.max_retrieved_content (${pushConfig.max_retrieved_content} characters) was reached at \`${file.path}\`; remaining files were not content-scanned.`
        );
        skippedContentPaths.push(file.path);
        continue;
      }
      retrievedChars += content.text.length;
      changedContents.set(file.path, content.text);
    } catch (error) {
      retrievalFailed = true;
      incompleteReasons.push(`Could not retrieve content for \`${file.path}\`: ${errorMessage(error)}`);
    }
  }
  if (binaryFiles > 0) notes.push(`${binaryFiles} binary file(s) were skipped for text analysis.`);
  if (skippedContentPaths.length > 0) {
    notes.push(
      `${skippedContentPaths.length} file(s) were not content-scanned after the configured limit: ${skippedContentPaths.slice(0, 10).join(', ')}${skippedContentPaths.length > 10 ? ', …' : ''}.`
    );
  }
  if (initial) {
    notes.push('Initial push content scans treat every retrieved file as newly added.');
  }

  const deterministicRaw: RawFinding[] = [];
  const completeness: AnalysisCompleteness = {
    ai: false,
    secretScan: true,
    patternScan: true,
    semgrep: true,
    dependencyScan: true
  };
  const scannedFiles = [...changedContents.entries()].filter(([filePath]) => {
    const diffFile = diff.files.get(filePath);
    return Boolean(diffFile && diffFile.status !== 'removed');
  });
  const scanInputFor = (filePath: string, content: string) => {
    const diffFile = diff.files.get(filePath);
    if (!diffFile || !diffFile.patch) return { path: filePath, content };
    return { path: filePath, content, addedLines: diffFile.addedLines };
  };

  if (config.pull_requests.review.secret_scan.enabled) {
    try {
      let count = 0;
      for (const [filePath, content] of scannedFiles) {
        const found = scanSecrets(scanInputFor(filePath, content));
        deterministicRaw.push(...found);
        count += found.length;
      }
      toolStatuses.push({
        name: 'secret-scan',
        status: 'executed',
        detail: `${scannedFiles.length} changed text file(s) scanned`,
        findings: count
      });
    } catch (error) {
      completeness.secretScan = false;
      toolStatuses.push({ name: 'secret-scan', status: 'failed', detail: errorMessage(error) });
    }
  } else {
    toolStatuses.push({ name: 'secret-scan', status: 'skipped', detail: 'Disabled in configuration.' });
  }

  if (config.pull_requests.review.pattern_scan.enabled) {
    try {
      let count = 0;
      for (const [filePath, content] of scannedFiles) {
        const found = scanPatterns(scanInputFor(filePath, content));
        deterministicRaw.push(...found);
        count += found.length;
      }
      toolStatuses.push({
        name: 'pattern-scan',
        status: 'executed',
        detail: `${scannedFiles.length} changed text file(s) scanned`,
        findings: count
      });
    } catch (error) {
      completeness.patternScan = false;
      toolStatuses.push({ name: 'pattern-scan', status: 'failed', detail: errorMessage(error) });
    }
  } else {
    toolStatuses.push({ name: 'pattern-scan', status: 'skipped', detail: 'Disabled in configuration.' });
  }

  if (config.pull_requests.review.semgrep.enabled) {
    try {
      const semgrepFiles = scannedFiles
        .filter(([filePath, content]) => !isSensitiveTempPath(filePath) && !isSensitivePath(filePath) && content.length < 400_000)
        .map(([filePath, content]) => ({ path: filePath, content }));
      if (semgrepFiles.length === 0) {
        toolStatuses.push({ name: 'semgrep', status: 'skipped', detail: 'No eligible retrieved text files to scan.' });
      } else {
        const semgrep = await runSemgrep({
          files: semgrepFiles,
          config: config.pull_requests.review.semgrep.config,
          timeoutMs: config.pull_requests.review.semgrep.timeout_ms,
          ...(options.semgrepRunner ? { runner: options.semgrepRunner } : {})
        });
        deterministicRaw.push(...semgrep.findings);
        toolStatuses.push(semgrep.status);
        if (semgrep.status.status !== 'executed') {
          completeness.semgrep = false;
          incompleteReasons.push(`Semgrep did not run: ${semgrep.status.detail ?? semgrep.status.status}.`);
        }
      }
    } catch (error) {
      completeness.semgrep = false;
      toolStatuses.push({ name: 'semgrep', status: 'failed', detail: errorMessage(error) });
      incompleteReasons.push(`Semgrep failed: ${errorMessage(error)}.`);
    }
  } else {
    toolStatuses.push({ name: 'semgrep', status: 'skipped', detail: 'Disabled in configuration.' });
  }

  if (config.pull_requests.review.dependency_scan.enabled) {
    try {
      const manifests = scannedFiles
        .filter(([filePath]) => MANIFEST_BASENAME.test(filePath.split('/').pop() ?? ''))
        .map(([filePath, content]) => ({ path: filePath, content }));
      if (manifests.length === 0) {
        toolStatuses.push({ name: 'dependency-scan', status: 'skipped', detail: 'No changed pinned dependency manifests were found.' });
      } else {
        const dependencyScan = await scanDependencies({
          files: manifests,
          endpoint: config.pull_requests.review.dependency_scan.endpoint,
          ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {})
        });
        deterministicRaw.push(...dependencyScan.findings);
        toolStatuses.push(dependencyScan.status);
        if (dependencyScan.status.status !== 'executed') {
          completeness.dependencyScan = false;
          incompleteReasons.push(`Dependency scan did not complete: ${dependencyScan.status.detail ?? dependencyScan.status.status}.`);
        }
      }
    } catch (error) {
      completeness.dependencyScan = false;
      toolStatuses.push({ name: 'dependency-scan', status: 'failed', detail: errorMessage(error) });
      incompleteReasons.push(`Dependency scan failed: ${errorMessage(error)}.`);
    }
  } else {
    toolStatuses.push({ name: 'dependency-scan', status: 'skipped', detail: 'Disabled in configuration.' });
  }

  if (contentLimitExceeded || retrievalFailed) {
    completeness.secretScan = false;
    completeness.patternScan = false;
    completeness.semgrep = false;
    completeness.dependencyScan = false;
  }

  const filteredDeterministic = deterministicRaw
    .filter((finding) => meetsSeverity(finding.severity, pushConfig.minimum_severity))
    .map((finding): RawFinding => ({ ...finding, classification: 'confirmed' }));
  const deterministicFindings = finalizeFindings(filteredDeterministic, {
    commitSha: after,
    diff,
    contents: changedContents
  });

  let aiFindings: Finding[] = [];
  const aiEnabled = pushConfig.ai.enabled && isOperationEnabled(config.pull_requests.ai, 'push');
  if (!aiEnabled) {
    aiStatus = emptyAI(false, !pushConfig.ai.enabled ? 'Disabled in push_analysis.ai configuration.' : 'AI push operation is disabled in configuration.');
    completeness.ai = true;
    toolStatuses.push({ name: 'ai-push-analysis', status: 'skipped', detail: aiStatus.detail ?? 'Disabled in configuration.' });
  } else if (diff.list.length === 0) {
    aiStatus = emptyAI(true, 'No changed files to analyze.');
    completeness.ai = true;
    toolStatuses.push({ name: 'ai-push-analysis', status: 'skipped', detail: 'No changed files to analyze.' });
  } else {
    const aiManager =
      options.aiManager ??
      new AIProviderManager({
        ...(options.env ? { env: options.env } : {}),
        ...(options.apiKeyInput !== undefined ? { apiKeyInput: options.apiKeyInput } : {}),
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
        ...(options.sleepFn ? { sleepFn: options.sleepFn } : {}),
        logger
      });
    const aiResult = await runAIPush({
      config,
      promptInput: {
        repository,
        branch,
        before: before || '0000000000000000000000000000000000000000',
        after,
        forced,
        initial,
        commits,
        files: filesToAnalyze,
        diff,
        changedContents,
        previousFindings: previousState?.findings.filter((item) => item.status === 'open') ?? [],
        toolStatuses,
        categories: [...CATEGORIES],
        contextCharBudget: config.pull_requests.review.context_char_budget
      },
      ...(options.secrets ? { secrets: options.secrets } : {}),
      ...(options.apiKeyInput ? { apiKeyInput: options.apiKeyInput } : {}),
      ...(options.env ? { env: options.env } : {}),
      logger,
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      ...(options.sleepFn ? { sleepFn: options.sleepFn } : {}),
      aiManager
    });
    aiStatus = aiResult.status;
    aiSummary = aiResult.summary;
    completeness.ai = aiResult.ok;
    aiFindings = finalizeFindings(aiResult.findings, {
      commitSha: after,
      diff,
      contents: changedContents
    });
    toolStatuses.push({
      name: 'ai-push-analysis',
      status: aiResult.ok ? 'executed' : aiStatus.enabled ? 'failed' : 'skipped',
      detail: aiResult.ok ? `AI advisory suggestions generated (${aiFindings.length})` : aiStatus.detail ?? 'AI unavailable',
      findings: aiFindings.length
    });
    if (!aiResult.ok) {
      incompleteReasons.push(`AI advisory analysis was unavailable: ${aiStatus.detail ?? 'provider unavailable'}.`);
    }
  }

  currentFindings = dedupeCurrentFindings([...deterministicFindings, ...aiFindings]);
  const scopePaths = new Set<string>();
  for (const file of diff.list) {
    scopePaths.add(file.path);
    if (file.previousPath) scopePaths.add(file.previousPath);
  }
  const previousInScope = previousState
    ? previousState.findings.filter((finding) => scopePaths.has(finding.path))
    : [];
  const previousForReconcile: ReviewState | null = previousState
    ? { ...previousState, findings: previousInScope }
    : null;
  const reconciled = reconcileFindings({
    previous: previousForReconcile,
    current: currentFindings,
    headSha: after,
    completeness: reconcileCompleteness(completeness, range.rangeIncomplete),
    falsePositiveFingerprints: new Set(config.pull_requests.review.false_positive_fingerprints),
    now: nowIso
  });
  classified = reconciled.classified;
  state = {
    ...reconciled.state,
    findings: mergeHistoryFindings(reconciled.state.findings, previousState?.findings, scopePaths)
  };

  complete =
    !range.rangeIncomplete &&
    !contentLimitExceeded &&
    !retrievalFailed &&
    completeness.secretScan &&
    completeness.patternScan &&
    completeness.semgrep &&
    completeness.dependencyScan &&
    completeness.ai;
  if (!complete && incompleteReasons.length === 0) {
    incompleteReasons.push('One or more configured analysis stages did not complete.');
  }
  const open = classified.filter((item) => item.state !== 'resolved' && item.state !== 'false_positive');
  const confirmedOpen = open.filter((item) => item.finding.source === 'deterministic');
  const advisoryOpen = open.filter((item) => item.finding.source === 'ai');
  const failing = confirmedOpen.some((item) =>
    meetsSeverity(item.finding.severity, pushConfig.fail_check_on)
  );
  const advisoryOnly = confirmedOpen.length === 0 && advisoryOpen.length > 0;
  const conclusion: 'success' | 'failure' | 'neutral' = failing
    ? 'failure'
    : !complete || advisoryOnly
      ? 'neutral'
      : 'success';
  const annotations = buildPushAnnotations({
    classified,
    diff,
    contents: changedContents,
    limit: pushConfig.check_annotation_limit,
    duplicateSuppression: pushConfig.duplicate_suppression
  });
  logger.info(
    `Push analysis ${shortSha(before || 'initial')}..${shortSha(after)}: ${open.length} open (${confirmedOpen.length} confirmed, ${advisoryOpen.length} advisory), ${classified.filter((item) => item.state === 'resolved').length} resolved, complete=${complete}, check=${conclusion}.`
  );
  return createOrUpdateCheck({
    conclusion,
    checkState: state,
    annotations,
    ...(aiSummary ? { aiSummaryText: aiSummary } : {})
  });
}
