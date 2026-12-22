import type { ProtocolConfig } from './config.js';
import type { GitHubApiError, GitHubClient } from './github.js';
import type { Logger } from './logger.js';
import { anchorFinding } from './diff.js';
import { retrieveReviewContext } from './context.js';
import {
  dedupeCurrentFindings,
  finalizeFindings,
  reconcileFindings,
  severityCounts,
  type AnalysisCompleteness
} from './findings.js';
import { runAIReview } from './ai/review.js';
import { AIProviderManager, isOperationEnabled } from './ai/provider.js';
import { scanSecrets } from './static/secrets.js';
import { scanPatterns } from './static/patterns.js';
import { runSemgrep, type ProcessRunner } from './static/semgrep.js';
import { scanDependencies } from './static/dependencies.js';
import {
  findLatestReviewState,
  formatInlineComment,
  formatPrSummaryComment,
  formatReviewSummary,
  isTrustedGitHubAuthor
} from './reporting.js';
import {
  preparePrSummaryComment,
  reactionSettingEmoji,
  syncCommentReactions
} from './reactions.js';
import {
  meetsSeverity,
  type AIStatus,
  type ClassifiedFinding,
  type Finding,
  type PullRequestFile,
  type PullRequestInfo,
  type RawFinding,
  type ReviewCommentInput,
  type ReviewOutcome,
  type ReviewState,
  type Severity,
  type ToolStatus
} from './types.js';
import { validatePullSnapshot } from './pull.js';
import { errorMessage, shortSha } from './util.js';

export interface RunReviewOptions {
  client: GitHubClient;
  config: ProtocolConfig;
  owner: string;
  repo: string;
  prNumber: number;
  logger: Logger;
  forceReview?: boolean;
  initialPull?: PullRequestInfo;
  apiKeyInput?: string;
  env?: NodeJS.ProcessEnv;
  secrets?: string[];
  fetchImpl?: typeof fetch;
  sleepFn?: (ms: number) => Promise<void>;
  semgrepRunner?: ProcessRunner;
  aiManager?: AIProviderManager;
}

export interface ReviewReactionResult {
  enabled: boolean;
  outcome?: 'clean' | 'changes_required' | 'warning';
  analysisOutcome?: ReviewOutcome;
  statusEmoji?: string;
  inProgressReaction?: string;
  finalReaction?: string;
  removed?: string[];
  summaryCommentId?: number;
  summaryCommentUrl?: string;
  summaryCommentUpdated?: boolean;
  error?: string;
}

export interface RunReviewResult {
  skipped: boolean;
  reason?: string;
  reviewEvent?: string;
  policyEvent?: string;
  checkConclusion?: string;
  findingsCount: number;
  openCount: number;
  newFindings: number;
  resolvedFindings: number;
  inlineComments: number;
  aiStatus?: AIStatus;
  state?: ReviewState;
  outcome?: ReviewOutcome;
  analysisComplete?: boolean;
  incompleteReasons?: string[];
  blockedReasons?: string[];
  draft?: boolean;
  headRepositoryNotes?: string[];
  reviewBody?: string;
  reviewUrl?: string;
  toolStatuses: ToolStatus[];
  reactions?: ReviewReactionResult;
}

function emptyAIStatus(config: ProtocolConfig, detail: string, skipped = false): AIStatus {
  return {
    enabled: isOperationEnabled(config.pull_requests.ai, 'review'),
    used: false,
    ...(skipped ? { skipped: true } : {}),
    detail,
    providers: []
  };
}

function filterRawForPolicy(raw: RawFinding[], config: ProtocolConfig): RawFinding[] {
  const categories = new Set(config.pull_requests.review.categories);
  return raw
    .filter((finding) => categories.has(finding.category))
    .filter((finding) => meetsSeverity(finding.severity, config.pull_requests.review.minimum_severity));
}

function isOwnPullRequest(pull: PullRequestInfo, trustedLogin: string | null): boolean {
  const author = pull.user?.login?.trim().toLowerCase();
  if (!author) return true;
  if (author === 'github-actions[bot]' || author === 'protocol[bot]') return true;
  if (trustedLogin && author === trustedLogin.trim().toLowerCase()) return true;
  return false;
}

function hasExistingReviewDecision(
  reviews: Array<Record<string, unknown>>,
  trustedLogin: string | null,
  headSha: string
): boolean {
  return reviews.some((review) => {
    if (String(review.commit_id ?? '') !== headSha) return false;
    const state = String(review.state ?? '').toUpperCase();
    if (state !== 'APPROVED' && state !== 'CHANGES_REQUESTED') return false;
    return isTrustedGitHubAuthor(review.user, trustedLogin, review.performed_via_github_app);
  });
}

export async function runReview(options: RunReviewOptions): Promise<RunReviewResult> {
  const { client, config, owner, repo, prNumber, logger } = options;
  if (!config.general.enabled || !config.pull_requests.enabled) {
    logger.info('PR review is disabled in configuration.');
    return { skipped: true, reason: 'Pull request subsystem disabled.', findingsCount: 0, openCount: 0, newFindings: 0, resolvedFindings: 0, inlineComments: 0, toolStatuses: [] };
  }

  const pull = options.initialPull ?? (await client.getPullRequest(owner, repo, prNumber));
  const snapshotValidation = validatePullSnapshot(pull, owner, repo, prNumber);
  if (!snapshotValidation.ok) {
    throw new Error(
      `Pull request #${prNumber} target validation failed: ${snapshotValidation.reason ?? 'invalid pull request metadata'}`
    );
  }
  if (pull.state !== 'open' && !options.forceReview) {
    logger.info(`Skipping review: pull request #${prNumber} is ${pull.state}.`);
    return { skipped: true, reason: `Pull request is ${pull.state}.`, findingsCount: 0, openCount: 0, newFindings: 0, resolvedFindings: 0, inlineComments: 0, toolStatuses: [] };
  }

  const trustedLogin = await client.getAuthenticatedLogin();
  const earlyIncompleteReasons: string[] = [];
  const earlyBlockedReasons: string[] = [];
  let reviews: Awaited<ReturnType<GitHubClient['listReviews']>> = [];
  try {
    reviews = await client.listReviews(owner, repo, prNumber);
  } catch (error) {
    earlyIncompleteReasons.push(
      'Review history could not be read; duplicate suppression and finding-history reconciliation may be incomplete.'
    );
    logger.warn(`Could not read review history; continuing without stored findings: ${errorMessage(error)}`);
  }
  const previousState = findLatestReviewState(reviews, trustedLogin);
  const headSha = pull.head.sha;
  const draft = Boolean(pull.draft);
  if (previousState?.headSha === headSha && Boolean(previousState.draft) === draft && !options.forceReview) {
    logger.info(`Skipping review: commit ${shortSha(headSha)} already has a PRØTOCOL review.`);
    return {
      skipped: true,
      reason: `Commit ${shortSha(headSha)} was already reviewed.`,
      findingsCount: 0,
      openCount: 0,
      newFindings: 0,
      resolvedFindings: 0,
      inlineComments: 0,
      toolStatuses: [],
      state: previousState
    };
  }

  const reactionsEnabled = config.reactions.enabled && config.reactions.pull_requests.enabled;
  const reactionResult: ReviewReactionResult = { enabled: reactionsEnabled };
  const reactionIdentities: Array<string | null | undefined> = [];
  if (trustedLogin) reactionIdentities.push(trustedLogin);
  let summaryCommentId: number | undefined;

  let files: PullRequestFile[] = [];
  try {
    files = await client.listPullFiles(owner, repo, prNumber);
  } catch (error) {
    earlyBlockedReasons.push('The changed-file list could not be retrieved from GitHub; changed files could not be analyzed.');
    logger.warn(`Could not retrieve changed files; posting a blocked analysis: ${errorMessage(error)}`);
  }
  logger.info(`Reviewing ${owner}/${repo}#${prNumber} at ${shortSha(headSha)} (${files.length} changed file(s)).`);
  const context = await retrieveReviewContext({
    client,
    owner,
    repo,
    pull,
    files,
    config,
    previousState,
    logger
  });

  const incompleteReasons = [...earlyIncompleteReasons, ...context.incompleteReasons];
  const blockedReasons = [...earlyBlockedReasons, ...context.blockedReasons];
  if (files.length === 0 && earlyBlockedReasons.length === 0) {
    incompleteReasons.push('No changed files were returned for this pull request; no code or AI review was performed.');
  }
  const toolStatuses: ToolStatus[] = [];
  const deterministicRaw: RawFinding[] = [];
  const completeness: AnalysisCompleteness = {
    ai: false,
    secretScan: false,
    patternScan: false,
    semgrep: false,
    dependencyScan: false
  };

  const activeChangedFiles = [...context.changedContents.entries()].filter(([filePath]) => {
    const diffFile = context.diff.files.get(filePath);
    return diffFile && diffFile.status !== 'removed';
  });

  if (config.pull_requests.review.secret_scan.enabled) {
    try {
      const targetFiles = activeChangedFiles.filter(([filePath]) => !/\.(?:png|jpe?g|gif|webp|ico|pdf|zip|gz|jar|exe|bin|so|dylib|lock)$/i.test(filePath));
      let count = 0;
      for (const [filePath, content] of targetFiles) {
        const diffFile = context.diff.files.get(filePath);
        if (!diffFile) continue;
        const found = scanSecrets({ path: filePath, content, addedLines: diffFile.addedLines });
        deterministicRaw.push(...found);
        count += found.length;
      }
      toolStatuses.push({
        name: 'secret-scan',
        status: 'executed',
        detail: `${targetFiles.length} changed file(s) scanned`,
        findings: count
      });
      completeness.secretScan = true;
    } catch (error) {
      toolStatuses.push({ name: 'secret-scan', status: 'failed', detail: errorMessage(error) });
    }
  } else {
    toolStatuses.push({ name: 'secret-scan', status: 'skipped', detail: 'Disabled in configuration.' });
  }

  if (config.pull_requests.review.pattern_scan.enabled) {
    try {
      let count = 0;
      for (const [filePath, content] of activeChangedFiles) {
        const diffFile = context.diff.files.get(filePath);
        if (!diffFile) continue;
        const found = scanPatterns({ path: filePath, content, addedLines: diffFile.addedLines });
        deterministicRaw.push(...found);
        count += found.length;
      }
      toolStatuses.push({
        name: 'pattern-scan',
        status: 'executed',
        detail: `${activeChangedFiles.length} changed file(s) scanned`,
        findings: count
      });
      completeness.patternScan = true;
    } catch (error) {
      toolStatuses.push({ name: 'pattern-scan', status: 'failed', detail: errorMessage(error) });
    }
  } else {
    toolStatuses.push({ name: 'pattern-scan', status: 'skipped', detail: 'Disabled in configuration.' });
  }

  if (config.pull_requests.review.semgrep.enabled) {
    try {
      const semgrepFiles = [...context.changedContents.entries()]
        .filter(([filePath, content]) => {
          const diffFile = context.diff.files.get(filePath);
          return diffFile && diffFile.status !== 'removed' && !isSensitivePathForTemp(filePath) && content.length < 400_000;
        })
        .map(([filePath, content]) => ({ path: filePath, content }));
      const semgrep = await runSemgrep({
        files: semgrepFiles,
        config: config.pull_requests.review.semgrep.config,
        timeoutMs: config.pull_requests.review.semgrep.timeout_ms,
        ...(options.semgrepRunner ? { runner: options.semgrepRunner } : {})
      });
      deterministicRaw.push(...semgrep.findings);
      toolStatuses.push(semgrep.status);
      completeness.semgrep = semgrep.status.status === 'executed';
    } catch (error) {
      toolStatuses.push({ name: 'semgrep', status: 'failed', detail: errorMessage(error) });
    }
  } else {
    toolStatuses.push({ name: 'semgrep', status: 'skipped', detail: 'Disabled in configuration.' });
  }

  if (config.pull_requests.review.dependency_scan.enabled) {
    try {
      const dependencyScan = await scanDependencies({
        files: context.dependencyManifests,
        endpoint: config.pull_requests.review.dependency_scan.endpoint,
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {})
      });
      deterministicRaw.push(...dependencyScan.findings);
      toolStatuses.push(dependencyScan.status);
      completeness.dependencyScan = dependencyScan.status.status === 'executed';
    } catch (error) {
      toolStatuses.push({ name: 'dependency-scan', status: 'failed', detail: errorMessage(error) });
    }
  } else {
    toolStatuses.push({ name: 'dependency-scan', status: 'skipped', detail: 'Disabled in configuration.' });
  }

  const deterministicFindings = finalizeFindings(filterRawForPolicy(deterministicRaw, config), {
    commitSha: headSha,
    diff: context.diff,
    contents: context.changedContents
  });

  let aiStatus: AIStatus;
  let aiSummary = '';
  let aiFindings: Finding[] = [];
  if (context.diff.list.length === 0) {
    aiStatus = emptyAIStatus(config, 'No applicable changed files to analyze.', true);
    toolStatuses.push({ name: 'ai-review', status: 'skipped', detail: 'No applicable changed files to analyze.' });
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
    const aiResult = await runAIReview({
      config,
      promptInput: {
        pull,
        diff: context.diff,
        changedContents: context.changedContents,
        contextFiles: context.contextFiles,
        manifests: context.promptManifests,
        linkedIssues: context.linkedIssues,
        commits: context.commits,
        previousFindings: previousState?.findings.filter((item) => item.status === 'open') ?? [],
        checks: context.checks,
        categories: config.pull_requests.review.categories,
        minConfidence: config.pull_requests.ai.min_confidence,
        contextCharBudget: config.pull_requests.review.context_char_budget,
        repositoryGuidance: config.repository_guidance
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
      commitSha: headSha,
      diff: context.diff,
      contents: context.changedContents
    });
    toolStatuses.push({
      name: 'ai-review',
      status: aiResult.ok ? 'executed' : aiStatus.enabled ? 'failed' : 'skipped',
      detail: aiResult.ok
        ? `AI suggestions generated (${aiFindings.length})`
        : aiStatus.detail ?? 'AI unavailable',
      findings: aiFindings.length
    });
  }

  for (const tool of toolStatuses) {
    if (tool.status === 'failed') {
      incompleteReasons.push(`Analysis tool ${tool.name} failed: ${tool.detail ?? 'unknown error'}.`);
    }
  }
  const semgrepStatus = toolStatuses.find((tool) => tool.name === 'semgrep');
  if (
    config.pull_requests.review.semgrep.enabled &&
    semgrepStatus?.status === 'skipped' &&
    /not installed|not executable/i.test(semgrepStatus.detail ?? '')
  ) {
    incompleteReasons.push('Semgrep is enabled in configuration but is not installed or not executable in this runner.');
  }
  if (context.diff.list.length > 0 && aiStatus.enabled && !completeness.ai) {
    incompleteReasons.push(`AI advisory analysis was unavailable: ${aiStatus.detail ?? 'provider unavailable'}.`);
  }

  const currentFindings = dedupeCurrentFindings([...deterministicFindings, ...aiFindings]);
  const reconciled = reconcileFindings({
    previous: previousState,
    current: currentFindings,
    headSha,
    completeness,
    falsePositiveFingerprints: new Set(config.pull_requests.review.false_positive_fingerprints),
    now: new Date().toISOString(),
    draft
  });
  const { classified, state } = reconciled;

  const currentForPolicy = classified.filter((item) => item.state !== 'resolved' && item.state !== 'persisting' && item.state !== 'false_positive');
  const stillOpen = classified.filter((item) => item.state !== 'resolved' && item.state !== 'false_positive');
  const checkThreshold = config.pull_requests.review.fail_check_on;
  const checkFails = currentForPolicy.some((item) => meetsSeverity(item.finding.severity, checkThreshold));
  const hasBlockedReasons = blockedReasons.length > 0;
  const hasIncompleteReasons = incompleteReasons.length > 0;
  const outcome: ReviewOutcome = checkFails
    ? 'failed'
    : hasBlockedReasons
      ? 'blocked'
      : hasIncompleteReasons
        ? 'incomplete'
        : 'passed';
  const checkConclusion: 'success' | 'failure' | 'neutral' =
    checkFails ? 'failure' : outcome === 'passed' ? 'success' : 'neutral';

  const reviewDecisions = config.reactions.review_decisions;
  const legacyPolicy = config.pull_requests.review.policy;
  const approvePolicy =
    legacyPolicy === 'approve_when_clean' ||
    reviewDecisions.mode === 'approve_when_clean' ||
    reviewDecisions.approve_when_clean;
  const requestThreshold: Severity | null =
    legacyPolicy === 'request_changes'
      ? config.pull_requests.review.request_changes_on
      : reviewDecisions.mode === 'request_changes'
        ? config.pull_requests.review.request_changes_on
        : reviewDecisions.request_changes_on_high_severity
          ? 'high'
          : null;
  const ownPullRequest = isOwnPullRequest(pull, trustedLogin);
  let reviewEvent: 'COMMENT' | 'APPROVE' | 'REQUEST_CHANGES' = 'COMMENT';
  if (stillOpen.length === 0) {
    if (approvePolicy && draft) {
      logger.info('Skipping APPROVE review: draft pull requests are not approved.');
    } else if (approvePolicy && (hasBlockedReasons || hasIncompleteReasons)) {
      logger.info(`Skipping APPROVE review: analysis outcome is ${outcome}, not a complete pass.`);
    } else if (approvePolicy && ownPullRequest) {
      logger.info('Skipping APPROVE review: PRØTOCOL does not approve its own pull requests.');
    } else if (approvePolicy) {
      reviewEvent = 'APPROVE';
    }
  } else if (
    requestThreshold !== null &&
    currentForPolicy.some((item) => meetsSeverity(item.finding.severity, requestThreshold))
  ) {
    reviewEvent = 'REQUEST_CHANGES';
  }
  if (reviewEvent !== 'COMMENT' && hasExistingReviewDecision(reviews, trustedLogin, headSha)) {
    logger.info(`Skipping duplicate ${reviewEvent} review for ${shortSha(headSha)}; posting a COMMENT review instead.`);
    reviewEvent = 'COMMENT';
  }

  const openSeverityCounts = severityCounts(stillOpen.map((item) => item.finding));
  const hasBlockingFindings = stillOpen.some(
    (item) => item.finding.severity === 'critical' || item.finding.severity === 'high'
  );
  const reactionOutcome: 'clean' | 'changes_required' | 'warning' =
    stillOpen.length === 0
      ? outcome === 'passed'
        ? 'clean'
        : 'warning'
      : hasBlockingFindings
        ? 'changes_required'
        : 'warning';
  const finalReactionSetting =
    reactionOutcome === 'clean'
      ? config.reactions.pull_requests.approved
      : reactionOutcome === 'changes_required'
        ? config.reactions.pull_requests.denied
        : config.reactions.pull_requests.warning;

  const inlineComments: ReviewCommentInput[] = [];
  const inlineLimit = config.pull_requests.review.max_inline_comments;
  for (const item of classified) {
    if (inlineComments.length >= inlineLimit) break;
    if (item.state === 'resolved' || item.state === 'persisting' || item.state === 'false_positive') continue;
    if (config.pull_requests.review.duplicate_suppression && item.state === 'existing') continue;
    const file = context.diff.files.get(item.finding.path);
    if (!file) continue;
    const anchor = anchorFinding(file, item.finding.line, item.finding.endLine);
    if (!anchor) continue;
    if (file.status === 'removed' && anchor.side !== 'LEFT') continue;
    inlineComments.push({
      path: item.finding.path,
      line: anchor.line,
      side: anchor.side,
      ...(anchor.startLine !== undefined
        ? { start_line: anchor.startLine, start_side: anchor.startSide ?? anchor.side }
        : {}),
      body: formatInlineComment(item)
    });
  }

  const skippedSensitive = context.skippedSensitive;
  const baseSummaryInput = {
    classified,
    state,
    headSha,
    aiStatus,
    toolStatuses,
    checks: context.checks,
    config,
    aiSummary,
    checkConclusion,
    skippedSensitive,
    outcome,
    draft,
    incompleteReasons,
    blockedReasons,
    headRepositoryNotes: context.headRepositoryNotes,
    securitySensitiveChanges: context.securitySensitiveChanges,
    skippedBinaryFiles: context.skippedBinaryFiles,
    repository: `${owner}/${repo}`,
    pullNumber: prNumber,
    changedFiles: files.length,
    retrievedFiles: context.changedContents.size,
    analyzedFiles: activeChangedFiles.length
  };
  let reviewBody = formatReviewSummary({ ...baseSummaryInput, reviewEvent });

  // Revalidate the pull request immediately before any write. A newer commit
  // or draft-state change makes this analysis stale; never publish stale
  // results over newer state.
  let latestPull: PullRequestInfo;
  try {
    latestPull = await client.getPullRequest(owner, repo, prNumber);
  } catch (error) {
    logger.warn(`Could not revalidate pull request #${prNumber} before publication; skipping all writes: ${errorMessage(error)}`);
    return {
      skipped: true,
      reason: `Could not revalidate pull request #${prNumber} before publication; stale or unverified results were not published.`,
      findingsCount: 0,
      openCount: 0,
      newFindings: 0,
      resolvedFindings: 0,
      inlineComments: 0,
      toolStatuses,
      ...(previousState ? { state: previousState } : {}),
      analysisComplete: false
    };
  }
  const latestSnapshot = validatePullSnapshot(latestPull, owner, repo, prNumber);
  if (!latestSnapshot.ok) {
    throw new Error(
      `Pull request #${prNumber} target validation failed before publication: ${latestSnapshot.reason ?? 'invalid pull request metadata'}`
    );
  }
  if (latestPull.head.sha.toLowerCase() !== headSha.toLowerCase()) {
    logger.info(
      `Skipping review publication: head SHA changed from ${shortSha(headSha)} to ${shortSha(latestPull.head.sha)} during analysis.`
    );
    return {
      skipped: true,
      reason: `Pull request head changed from ${shortSha(headSha)} to ${shortSha(latestPull.head.sha)} during analysis; stale review results were not published. A fresh run for the current commit is required.`,
      findingsCount: 0,
      openCount: 0,
      newFindings: 0,
      resolvedFindings: 0,
      inlineComments: 0,
      toolStatuses,
      ...(previousState ? { state: previousState } : {}),
      analysisComplete: false
    };
  }
  if (Boolean(latestPull.draft) !== draft) {
    logger.info('Skipping review publication: pull request draft status changed during analysis.');
    return {
      skipped: true,
      reason: 'Pull request draft status changed during analysis; stale review results were not published. A fresh run is required.',
      findingsCount: 0,
      openCount: 0,
      newFindings: 0,
      resolvedFindings: 0,
      inlineComments: 0,
      toolStatuses,
      ...(previousState ? { state: previousState } : {}),
      analysisComplete: false
    };
  }
  if (latestPull.state !== pull.state) {
    logger.info('Skipping review publication: pull request state changed during analysis.');
    return {
      skipped: true,
      reason: `Pull request state changed from ${pull.state} to ${latestPull.state} during analysis; stale review results were not published.`,
      findingsCount: 0,
      openCount: 0,
      newFindings: 0,
      resolvedFindings: 0,
      inlineComments: 0,
      toolStatuses,
      ...(previousState ? { state: previousState } : {}),
      analysisComplete: false
    };
  }

  if (reactionsEnabled) {
    try {
      const summary = await preparePrSummaryComment({
        client,
        owner,
        repo,
        prNumber,
        trustedLogin,
        headSha,
        displayEmoji: reactionSettingEmoji(config.reactions.pull_requests.in_progress),
        run: (previousState?.run ?? 0) + 1
      });
      summaryCommentId = summary.commentId;
      reactionResult.summaryCommentId = summary.commentId;
      if (summary.htmlUrl) reactionResult.summaryCommentUrl = summary.htmlUrl;
      if (summary.authorLogin) reactionIdentities.push(summary.authorLogin);
      try {
        const sync = await syncCommentReactions({
          client,
          owner,
          repo,
          commentId: summary.commentId,
          desiredSetting: config.reactions.pull_requests.in_progress,
          removePrevious: config.reactions.pull_requests.remove_previous,
          identities: reactionIdentities,
          logger
        });
        reactionResult.inProgressReaction = sync.applied;
        if (sync.appliedUserLogin) reactionIdentities.push(sync.appliedUserLogin);
        if (sync.errors.length > 0) reactionResult.error = sync.errors.join('; ');
      } catch (error) {
        reactionResult.error = errorMessage(error);
        logger.warn(`Could not apply in-progress reaction: ${errorMessage(error)}. The review will continue.`);
      }
    } catch (error) {
      reactionResult.error = errorMessage(error);
      logger.warn(`Could not create or update the PRØTOCOL PR summary comment: ${errorMessage(error)}. The review will continue without reactions.`);
    }
  }

  let createdReview;
  try {
    createdReview = await client.createReview(owner, repo, prNumber, {
      commit_id: headSha,
      body: reviewBody,
      event: reviewEvent,
      ...(inlineComments.length > 0 ? { comments: inlineComments } : {})
    });
  } catch (error) {
    const status = (error as Partial<GitHubApiError>).status;
    if (reviewEvent !== 'COMMENT' && (status === 403 || status === 422)) {
      logger.warn(`GitHub rejected review event ${reviewEvent} (HTTP ${status}); falling back to a COMMENT review.`);
      reviewEvent = 'COMMENT';
      reviewBody = formatReviewSummary({
        ...baseSummaryInput,
        reviewEvent: 'COMMENT (policy event was rejected by GitHub)'
      });
      createdReview = await client.createReview(owner, repo, prNumber, {
        commit_id: headSha,
        body: reviewBody,
        event: 'COMMENT',
        ...(inlineComments.length > 0 ? { comments: inlineComments } : {})
      });
    } else if (inlineComments.length > 0 && status === 422) {
      logger.warn('GitHub rejected one or more inline anchors (HTTP 422); posting the review summary without inline comments.');
      inlineComments.length = 0;
      reviewBody = formatReviewSummary({
        ...baseSummaryInput,
        reviewEvent: `${reviewEvent} (inline comments were rejected by GitHub)`
      });
      createdReview = await client.createReview(owner, repo, prNumber, {
        commit_id: headSha,
        body: reviewBody,
        event: reviewEvent
      });
    } else {
      throw error;
    }
  }

  const counts = severityCounts(currentForPolicy.map((item) => item.finding));
  const openCount = stillOpen.length;
  try {
    await client.createCheckRun(owner, repo, {
      name: 'PRØTOCOL / Review',
      head_sha: headSha,
      status: 'completed',
      conclusion: checkConclusion,
      completed_at: new Date().toISOString(),
      output: {
        title:
          outcome === 'blocked'
            ? 'PRØTOCOL: analysis blocked'
            : outcome === 'incomplete'
              ? 'PRØTOCOL: analysis incomplete'
              : openCount === 0
                ? 'PRØTOCOL: no actionable findings'
                : `PRØTOCOL: ${openCount} open finding(s)`,
        summary: `Reviewed ${shortSha(headSha)}. Analysis outcome: ${outcome}${draft ? ' (draft)' : ''}. Open: ${openCount} (critical ${counts.critical}, high ${counts.high}, medium ${counts.medium}, low ${counts.low}). Check threshold: ${checkThreshold}.${outcome === 'blocked' || outcome === 'incomplete' ? ' Analysis was not complete; see the review summary for limits.' : ''}`
      }
    });
  } catch (error) {
    logger.warn(`Could not create PRØTOCOL check run: ${errorMessage(error)}. The review was still posted.`);
  }

  if (reactionsEnabled) {
    reactionResult.outcome = reactionOutcome;
    reactionResult.analysisOutcome = outcome;
    reactionResult.statusEmoji = reactionSettingEmoji(finalReactionSetting);
    if (summaryCommentId !== undefined) {
      const reviewUrl =
        createdReview?.html_url && /^https?:\/\//i.test(createdReview.html_url) ? createdReview.html_url : undefined;
      try {
        await client.updateIssueComment(
          owner,
          repo,
          summaryCommentId,
          formatPrSummaryComment({
            status: reactionOutcome,
            emoji: reactionSettingEmoji(finalReactionSetting),
            headSha,
            run: state.run,
            reviewEvent,
            checkConclusion,
            changesRequired: checkConclusion === 'failure' || reviewEvent === 'REQUEST_CHANGES',
            counts: openSeverityCounts,
            openCount,
            analysisOutcome: outcome,
            draft,
            incompleteReasons,
            blockedReasons,
            ...(reviewUrl ? { reviewUrl } : {})
          })
        );
        reactionResult.summaryCommentUpdated = true;
      } catch (error) {
        logger.warn(`Could not update the PRØTOCOL PR summary comment: ${errorMessage(error)}.`);
        reactionResult.error = reactionResult.error
          ? `${reactionResult.error}; ${errorMessage(error)}`
          : errorMessage(error);
      }
      try {
        const sync = await syncCommentReactions({
          client,
          owner,
          repo,
          commentId: summaryCommentId,
          desiredSetting: finalReactionSetting,
          removePrevious: config.reactions.pull_requests.remove_previous,
          identities: reactionIdentities,
          logger
        });
        reactionResult.finalReaction = sync.applied;
        if (sync.removed.length > 0) reactionResult.removed = sync.removed;
        if (sync.appliedUserLogin) reactionIdentities.push(sync.appliedUserLogin);
        if (sync.errors.length > 0) {
          const combined = sync.errors.join('; ');
          reactionResult.error = reactionResult.error ? `${reactionResult.error}; ${combined}` : combined;
        }
      } catch (error) {
        logger.warn(`Could not apply the final PRØTOCOL reaction: ${errorMessage(error)}. The review was still posted.`);
        reactionResult.error = reactionResult.error
          ? `${reactionResult.error}; ${errorMessage(error)}`
          : errorMessage(error);
      }
    }
  }

  const newFindings = classified.filter((item) => item.state === 'new' || item.state === 'regression').length;
  const resolvedFindings = classified.filter((item) => item.state === 'resolved').length;
  logger.info(
    `Review posted: outcome=${outcome}${draft ? ' draft' : ''}, ${openCount} open, ${newFindings} new/regression, ${resolvedFindings} resolved, ${inlineComments.length} inline comment(s), check=${checkConclusion}.`
  );

  return {
    skipped: false,
    reviewEvent,
    policyEvent: config.pull_requests.review.policy,
    checkConclusion,
    findingsCount: currentFindings.length,
    openCount,
    newFindings,
    resolvedFindings,
    inlineComments: inlineComments.length,
    aiStatus,
    state,
    outcome,
    analysisComplete: blockedReasons.length === 0 && incompleteReasons.length === 0,
    incompleteReasons,
    blockedReasons,
    draft,
    headRepositoryNotes: context.headRepositoryNotes,
    reviewBody,
    ...(createdReview?.html_url ? { reviewUrl: createdReview.html_url } : {}),
    toolStatuses,
    ...(reactionsEnabled ? { reactions: reactionResult } : {})
  };
}

function isSensitivePathForTemp(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  const base = lower.split('/').pop() ?? '';
  return base === '.env' || base.startsWith('.env.') || /\.(?:pem|key|p12|pfx)$/.test(base);
}
