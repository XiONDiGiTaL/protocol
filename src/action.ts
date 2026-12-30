import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import type { ProtocolConfig } from './config.js';
import { ConfigError, defaultConfig, parseConfigText, validateConfig } from './config.js';
import { GitHubApiError, GitHubClient } from './github.js';
import { normalizeRepoPath } from './diff.js';
import {
  SUPPORTED_PULL_ACTIONS,
  validatePullEventEnvelope,
  validatePullSnapshot,
  type PullEventEnvelope
} from './pull.js';
import { Logger } from './logger.js';
import { runReview } from './review.js';
import { runPush } from './push.js';
import { runIssueIntelligence } from './issues.js';
import { runIssueTriageFlow } from './triage.js';
import { runRepositoryIntelligence } from './intelligence.js';
import { AIProviderManager, describeAIStatus } from './ai/provider.js';
import type { ProcessRunner } from './static/semgrep.js';
import type { PullRequestInfo } from './types.js';
import {
  errorMessage,
  parseBoolean,
  parseInteger,
  redactSensitiveText,
  shortSha,
  writeGitHubOutput
} from './util.js';

export type ActionMode = 'auto' | 'review' | 'issues' | 'triage' | 'intelligence' | 'push';
export type ActionRunMode = 'review' | 'issues' | 'triage' | 'intelligence' | 'push' | 'skip';

export interface RunActionOptions {
  env?: NodeJS.ProcessEnv;
  eventName?: string;
  eventPayload?: Record<string, unknown>;
  fetchImpl?: typeof fetch;
  sleepFn?: (ms: number) => Promise<void>;
  now?: Date;
  stateDir?: string;
  reportPath?: string;
  outputPath?: string;
  summaryPath?: string;
  logger?: Logger;
  semgrepRunner?: ProcessRunner;
}

export interface RunActionResult {
  ok: boolean;
  mode: ActionRunMode;
  skipped: boolean;
  reason?: string;
  labelsApplied?: string[];
  review?: Awaited<ReturnType<typeof runReview>>;
  push?: Awaited<ReturnType<typeof runPush>>;
  issues?: Awaited<ReturnType<typeof runIssueIntelligence>>;
  triage?: Awaited<ReturnType<typeof runIssueTriageFlow>>;
  intelligence?: Awaited<ReturnType<typeof runRepositoryIntelligence>>;
}

function parseRepository(value: string | undefined): { owner: string; repo: string } {
  const match = (value ?? '').trim().match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/);
  if (!match?.[1] || !match[2]) throw new Error('Repository must be in owner/name form (or set GITHUB_REPOSITORY).');
  return { owner: match[1], repo: match[2] };
}

function readEventPayload(options: RunActionOptions, env: NodeJS.ProcessEnv): Record<string, unknown> {
  if (options.eventPayload) return options.eventPayload;
  const eventPath = env.GITHUB_EVENT_PATH;
  if (!eventPath || !existsSync(eventPath)) return {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(eventPath, 'utf8'));
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function readInputs(env: NodeJS.ProcessEnv): {
  token: string;
  aiKey: string;
  mode: ActionMode;
  prNumber?: number;
  issueNumber?: number;
  configPath: string;
  force: boolean;
  aiProvider: string;
  aiModel: string;
  repository: string;
} {
  const rawMode = (env.INPUT_MODE ?? 'auto').trim().toLowerCase();
  if (!['auto', 'review', 'issues', 'triage', 'intelligence', 'push'].includes(rawMode)) {
    throw new Error('mode must be one of: auto, review, issues, triage, intelligence, push.');
  }
  const mode = rawMode as ActionMode;
  return {
    token: env.INPUT_GITHUB_TOKEN ?? env.GITHUB_TOKEN ?? '',
    aiKey: env.INPUT_AI_API_KEY ?? '',
    mode,
    prNumber: parseInteger(env.INPUT_PR_NUMBER),
    issueNumber: parseInteger(env.INPUT_ISSUE_NUMBER),
    configPath: env.INPUT_CONFIG_PATH ?? '.github/protocol.yml',
    force: parseBoolean(env.INPUT_FORCE, false),
    aiProvider: (env.INPUT_AI_PROVIDER ?? '').trim(),
    aiModel: (env.INPUT_AI_MODEL ?? '').trim(),
    repository: env.INPUT_REPOSITORY ?? env.GITHUB_REPOSITORY ?? ''
  };
}

function secretValues(env: NodeJS.ProcessEnv, config?: ProtocolConfig): string[] {
  const values = [
    env.INPUT_GITHUB_TOKEN,
    env.GITHUB_TOKEN,
    env.INPUT_AI_API_KEY,
    env.OPENROUTER_API_KEY,
    env.GROQ_API_KEY,
    env.NVIDIA_API_KEY,
    env.PROTOCOL_AI_API_KEY
  ];
  if (config?.pull_requests.ai.api_key_env) values.push(env[config.pull_requests.ai.api_key_env]);
  if (config) {
    for (const provider of Object.values(config.pull_requests.ai.providers ?? {})) {
      if (provider.api_key_env) values.push(env[provider.api_key_env]);
    }
  }
  return values.filter((value): value is string => Boolean(value && value.length >= 6));
}

function applyInputOverrides(config: ProtocolConfig, inputs: ReturnType<typeof readInputs>): ProtocolConfig {
  if (!inputs.aiProvider && !inputs.aiModel) return config;
  const updated = JSON.parse(JSON.stringify(config)) as ProtocolConfig;
  if (inputs.aiProvider) {
    const currentOrder =
      updated.pull_requests.ai.priority.length > 0
        ? updated.pull_requests.ai.priority
        : [updated.pull_requests.ai.provider, ...updated.pull_requests.ai.fallback];
    updated.pull_requests.ai.provider = inputs.aiProvider;
    updated.pull_requests.ai.priority = [
      inputs.aiProvider,
      ...currentOrder.filter((name) => name !== inputs.aiProvider)
    ];
  }
  if (inputs.aiModel) updated.pull_requests.ai.model = inputs.aiModel;
  try {
    return validateConfig(updated);
  } catch (error) {
    throw new ConfigError(`Action input override is invalid: ${errorMessage(error)}`);
  }
}

async function loadConfig(input: {
  client: GitHubClient;
  owner: string;
  repo: string;
  configPath: string;
  ref: string;
  inputs: ReturnType<typeof readInputs>;
}): Promise<ProtocolConfig> {
  const response = await input.client
    .getContent(input.owner, input.repo, input.configPath, input.ref)
    .catch((error) => {
      throw new Error(`Could not load configuration ${input.configPath} at ${shortSha(input.ref)}: ${errorMessage(error)}`);
    });
  const parsed = response ? parseConfigText(response.text) : defaultConfig();
  return applyInputOverrides(parsed, input.inputs);
}

function normalizeMode(input: string): ActionMode {
  const normalized = input.trim().toLowerCase();
  return (['auto', 'review', 'issues', 'triage', 'intelligence', 'push'].includes(normalized) ? normalized : 'auto') as ActionMode;
}

function appendSummary(path: string | undefined, markdown: string): void {
  if (!path) return;
  try {
    appendFileSync(path, `${markdown.endsWith('\n') ? markdown : `${markdown}\n`}`, 'utf8');
  } catch {
    // Step summaries are best-effort and must not fail the action.
  }
}

function pullNumberFrom(
  payload: Record<string, unknown>,
  fallback: number | undefined,
  eventName: string
): number | undefined {
  if (eventName === 'workflow_dispatch' && fallback !== undefined) return fallback;
  const pull = payload.pull_request;
  if (pull && typeof pull === 'object' && typeof (pull as Record<string, unknown>).number === 'number') {
    return (pull as Record<string, unknown>).number as number;
  }
  if (typeof payload.number === 'number' && payload.pull_request) return payload.number;
  return undefined;
}

function eventAction(payload: Record<string, unknown>): string {
  return typeof payload.action === 'string' ? payload.action : '';
}

interface PushEventInfo {
  branch: string;
  before: string;
  after: string;
  forced: boolean;
  deleted: boolean;
  initial: boolean;
  valid: boolean;
  reason?: string;
}

function readPushEvent(payload: Record<string, unknown>): PushEventInfo {
  const ref = typeof payload.ref === 'string' ? payload.ref : '';
  const before = typeof payload.before === 'string' ? payload.before : '';
  const after = typeof payload.after === 'string' ? payload.after : '';
  const deleted = payload.deleted === true;
  const forced = payload.forced === true;
  if (!ref.startsWith('refs/heads/')) {
    return { branch: '', before, after, forced, deleted, initial: false, valid: false, reason: 'Push is not for a branch ref (refs/heads/*).' };
  }
  const branch = ref.slice('refs/heads/'.length);
  if (deleted || /^0{40}$/.test(after) || !after) {
    return { branch, before, after, forced, deleted, initial: false, valid: false, reason: 'Branch deletion or missing resulting commit SHA is not analyzed.' };
  }
  if (!/^[0-9a-f]{40}$/i.test(after)) {
    return { branch, before, after, forced, deleted, initial: false, valid: false, reason: 'Push event did not contain a valid resulting commit SHA.' };
  }
  const initial = !before || /^0{40}$/.test(before);
  return { branch, before, after, forced, deleted, initial, valid: true };
}

export async function runAction(options: RunActionOptions = {}): Promise<RunActionResult> {
  const env = options.env ?? process.env;
  const outputsPath = options.outputPath ?? env.GITHUB_OUTPUT;
  const summaryPath = options.summaryPath ?? env.GITHUB_STEP_SUMMARY;
  const inputs = readInputs(env);
  const rawRequestedMode: ActionMode = inputs.mode;
  const requestedMode = inputs.mode;
  const eventName = options.eventName ?? env.GITHUB_EVENT_NAME ?? '';
  const payload = readEventPayload(options, env);
  const action = eventAction(payload);

  if (!inputs.token) throw new Error('github_token is required. Pass secrets.GITHUB_TOKEN or a token with the documented permissions.');
  if (inputs.prNumber !== undefined && (!Number.isInteger(inputs.prNumber) || inputs.prNumber <= 0)) {
    throw new Error('pr_number must be a positive integer.');
  }
  if (inputs.issueNumber !== undefined && (!Number.isInteger(inputs.issueNumber) || inputs.issueNumber <= 0)) {
    throw new Error('issue_number must be a positive integer.');
  }
  if (inputs.aiProvider && !/^[a-z][a-z0-9_-]*$/i.test(inputs.aiProvider)) {
    throw new Error('ai_provider contains unsupported characters.');
  }
  if (inputs.aiModel && !/^[A-Za-z0-9._:/@-]+$/.test(inputs.aiModel)) {
    throw new Error('ai_model contains unsupported characters.');
  }
  const configPath = normalizeRepoPath(inputs.configPath);
  if (!configPath) throw new Error('config_path must be a relative repository path without "..".');
  const repository = parseRepository(inputs.repository || env.INPUT_REPOSITORY || env.GITHUB_REPOSITORY);
  const apiBaseUrl = env.PROTOCOL_GITHUB_API_URL ?? env.GITHUB_API_URL ?? 'https://api.github.com';

  let planned: 'review' | 'issues' | 'triage' | 'intelligence' | 'push' | 'skip' = 'skip';
  let skipReason = '';
  let prNumber: number | undefined;
  let issueNumber: number | undefined;
  let pushInfo: PushEventInfo = { branch: '', before: '', after: '', forced: false, deleted: false, initial: false, valid: false };
  let pullEvent: PullEventEnvelope | undefined;

  const isPullEvent = eventName === 'pull_request' || eventName === 'pull_request_target';
  const supportedPullActions = new Set<string>(SUPPORTED_PULL_ACTIONS);

  if (requestedMode === 'review') {
    if (!['pull_request', 'pull_request_target', 'workflow_dispatch'].includes(eventName)) {
      planned = 'skip';
      skipReason = 'Review mode requires a pull_request, pull_request_target, or workflow_dispatch event.';
    } else {
      planned = 'review';
      prNumber = pullNumberFrom(payload, inputs.prNumber, eventName);
      if (prNumber === undefined) {
        if (eventName === 'workflow_dispatch' && !inputs.prNumber) skipReason = 'pr_number is required for a manual review.';
        else skipReason = 'No pull request number was found in the event or inputs.';
        planned = 'skip';
      } else if (isPullEvent) {
        const envelope = validatePullEventEnvelope({
          payload,
          owner: repository.owner,
          repo: repository.repo
        });
        if (!envelope.ok || envelope.prNumber === undefined) {
          planned = 'skip';
          skipReason = envelope.reason ?? 'Pull request event payload was not valid.';
        } else {
          pullEvent = envelope;
          prNumber = envelope.prNumber;
        }
      }
    }
  } else if (requestedMode === 'intelligence') {
    planned = 'intelligence';
  } else if (requestedMode === 'issues') {
    if (eventName !== 'issues' || action !== 'opened') {
      planned = 'skip';
      skipReason = 'Manual or non-opened issue classification is disabled. PRØTOCOL classifies only issues.opened events and never modifies existing issues.';
    } else {
      planned = 'issues';
      const issue = payload.issue;
      if (issue && typeof issue === 'object' && typeof (issue as Record<string, unknown>).number === 'number') {
        issueNumber = (issue as Record<string, unknown>).number as number;
      } else {
        planned = 'skip';
        skipReason = 'Issue event payload did not contain an issue number.';
      }
    }
  } else if (requestedMode === 'triage') {
    const payloadInputs = payload.inputs && typeof payload.inputs === 'object' ? (payload.inputs as Record<string, unknown>) : {};
    const payloadIssue = payload.issue;
    const fromPayload =
      payloadIssue && typeof payloadIssue === 'object' && typeof (payloadIssue as Record<string, unknown>).number === 'number'
        ? ((payloadIssue as Record<string, unknown>).number as number)
        : undefined;
    const fromDispatch =
      typeof payloadInputs.issue_number === 'string' || typeof payloadInputs.issue_number === 'number'
        ? Number(payloadInputs.issue_number)
        : undefined;
    issueNumber = inputs.issueNumber ?? fromDispatch ?? fromPayload;
    const eventAllowed = eventName === 'workflow_dispatch' || (eventName === 'issues' && action === 'opened');
    if (!eventAllowed) {
      planned = 'skip';
      skipReason = 'Triage mode requires workflow_dispatch with issue_number or an issues.opened event.';
    } else if (issueNumber === undefined || !Number.isInteger(issueNumber) || issueNumber <= 0) {
      planned = 'skip';
      skipReason = 'issue_number is required for triage mode.';
    } else {
      planned = 'triage';
    }
  } else if (requestedMode === 'push' || eventName === 'push') {
    if (eventName !== 'push') {
      planned = 'skip';
      skipReason = 'Push analysis requires a push event; manual push analysis is not supported.';
    } else {
      pushInfo = readPushEvent(payload);
      if (!pushInfo.valid) {
        planned = 'skip';
        skipReason = pushInfo.reason ?? 'Push event was not eligible.';
      } else {
        planned = 'push';
      }
    }
  } else if (isPullEvent) {
    if (supportedPullActions.has(action)) {
      const envelope = validatePullEventEnvelope({
        payload,
        owner: repository.owner,
        repo: repository.repo
      });
      if (!envelope.ok || envelope.prNumber === undefined) {
        planned = 'skip';
        skipReason = envelope.reason ?? 'Pull request event payload was not valid.';
      } else {
        planned = 'review';
        pullEvent = envelope;
        prNumber = envelope.prNumber;
      }
    } else {
      planned = 'skip';
      skipReason = `Pull request action "${action || 'unknown'}" is not supported. Supported actions: ${SUPPORTED_PULL_ACTIONS.join(', ')}.`;
    }
  } else if (eventName === 'issues') {
    if (action === 'opened') {
      planned = 'issues';
      const issue = payload.issue;
      if (issue && typeof issue === 'object' && typeof (issue as Record<string, unknown>).number === 'number') {
        issueNumber = (issue as Record<string, unknown>).number as number;
      } else {
        planned = 'skip';
        skipReason = 'Issue event payload did not contain an issue number.';
      }
    } else {
      planned = 'skip';
      skipReason = `Issue action "${action || 'unknown'}" is ignored. PRØTOCOL classifies only issues.opened and never modifies existing issues.`;
    }
  } else if (eventName === 'schedule') {
    planned = 'intelligence';
  } else if (eventName === 'workflow_dispatch') {
    const payloadInputs = payload.inputs && typeof payload.inputs === 'object' ? (payload.inputs as Record<string, unknown>) : {};
    const dispatchInput =
      rawRequestedMode !== 'auto'
        ? rawRequestedMode
        : typeof payloadInputs.mode === 'string'
          ? payloadInputs.mode
          : 'auto';
    const dispatchPr = inputs.prNumber ?? (typeof payloadInputs.pr_number === 'string' || typeof payloadInputs.pr_number === 'number' ? Number(payloadInputs.pr_number) : undefined);
    if (dispatchInput.trim().toLowerCase() === 'push') {
      planned = 'skip';
      skipReason = 'Push analysis runs only on push events; manual push analysis is not supported.';
    } else if (dispatchInput.trim().toLowerCase() === 'issues') {
      planned = 'skip';
      skipReason = 'Manual issue classification is disabled. PRØTOCOL classifies only newly opened issues.';
    } else if (dispatchInput.trim().toLowerCase() === 'triage') {
      const dispatchIssue =
        typeof payloadInputs.issue_number === 'string' || typeof payloadInputs.issue_number === 'number'
          ? Number(payloadInputs.issue_number)
          : undefined;
      const candidateIssue = inputs.issueNumber ?? dispatchIssue;
      if (candidateIssue === undefined || !Number.isInteger(candidateIssue) || candidateIssue <= 0) {
        planned = 'skip';
        skipReason = 'issue_number is required for triage mode.';
      } else {
        planned = 'triage';
        issueNumber = candidateIssue;
      }
    } else if (normalizeMode(dispatchInput) === 'intelligence') {
      planned = 'intelligence';
    } else if (dispatchPr !== undefined && Number.isInteger(dispatchPr) && dispatchPr > 0) {
      planned = 'review';
      prNumber = dispatchPr;
    } else {
      planned = 'skip';
      skipReason = 'Workflow dispatch requires a mode: review with pr_number, or intelligence.';
    }
  } else {
    planned = 'skip';
    skipReason = `Event "${eventName || 'unknown'}" does not trigger PRØTOCOL.`;
  }

  const initialSecrets = secretValues(env);
  let logger = options.logger ?? new Logger({ level: 'info', secrets: initialSecrets });
  for (const secret of initialSecrets) logger.mask(secret);

  if (planned === 'skip') {
    logger.info(`Skipping: ${skipReason}`);
    return { ok: true, mode: 'skip', skipped: true, reason: skipReason };
  }

  const client = new GitHubClient({
    token: inputs.token,
    apiBaseUrl,
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    logger
  });

  let configRef = '';
  let validatedPull: PullRequestInfo | undefined;
  if (planned === 'review') {
    if (prNumber === undefined) throw new Error('Internal error: missing pull request number.');
    try {
      validatedPull = await client.getPullRequest(repository.owner, repository.repo, prNumber);
    } catch (error) {
      if (error instanceof GitHubApiError) {
        const reason = `Could not retrieve pull request #${prNumber} from ${repository.owner}/${repository.repo}: ${errorMessage(error)}`;
        logger.warn(`Skipping: ${reason}`);
        return { ok: true, mode: 'skip', skipped: true, reason };
      }
      throw error;
    }
    const snapshot = validatePullSnapshot(validatedPull, repository.owner, repository.repo, prNumber);
    if (!snapshot.ok) {
      const reason = `Pull request #${prNumber} is not eligible for ${repository.owner}/${repository.repo}: ${snapshot.reason ?? 'target validation failed'}`;
      logger.info(`Skipping: ${reason}`);
      return { ok: true, mode: 'skip', skipped: true, reason };
    }
    if (
      pullEvent?.expectedHeadSha &&
      validatedPull.head.sha.toLowerCase() !== pullEvent.expectedHeadSha.toLowerCase()
    ) {
      const reason = `Event head SHA ${shortSha(pullEvent.expectedHeadSha)} is no longer the current head ${shortSha(validatedPull.head.sha)} of pull request #${prNumber}; a newer event will review the current commit.`;
      logger.info(`Skipping: ${reason}`);
      return { ok: true, mode: 'skip', skipped: true, reason };
    }
    configRef = validatedPull.base.sha;
    if (
      pullEvent?.expectedBaseSha &&
      validatedPull.base.sha.toLowerCase() !== pullEvent.expectedBaseSha.toLowerCase()
    ) {
      logger.debug(
        `Base branch moved from ${shortSha(pullEvent.expectedBaseSha)} to ${shortSha(validatedPull.base.sha)}; using the current PR base commit for configuration.`
      );
    }
    logger.debug(`Review target ${shortSha(validatedPull.head.sha)} on base ${shortSha(configRef)}.`);
  } else if (planned === 'push') {
    configRef = pushInfo.after;
  } else {
    const repoInfo = await client.getRepository(repository.owner, repository.repo);
    configRef = await client.getBranchHead(repository.owner, repository.repo, repoInfo.defaultBranch).catch(() => repoInfo.defaultBranch);
  }

  let config: ProtocolConfig;
  try {
    config = await loadConfig({
      client,
      owner: repository.owner,
      repo: repository.repo,
      configPath,
      ref: configRef,
      inputs
    });
  } catch (error) {
    if (error instanceof ConfigError) throw new Error(`Invalid ${configPath}: ${error.message}`);
    throw error;
  }

  const allSecrets = secretValues(env, config);
  if (!options.logger) {
    logger = new Logger({ level: config.general.log_level, secrets: allSecrets });
    for (const secret of allSecrets) logger.mask(secret);
  }
  if (!config.general.enabled) {
    logger.info('Skipping: PRØTOCOL is disabled in configuration.');
    return { ok: true, mode: 'skip', skipped: true, reason: 'PRØTOCOL is disabled in configuration.' };
  }

  const aiManager = new AIProviderManager({
    env,
    ...(inputs.aiKey ? { apiKeyInput: inputs.aiKey } : {}),
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.sleepFn ? { sleepFn: options.sleepFn } : {}),
    logger
  });

  if (planned === 'push') {
    const push = await runPush({
      client,
      config,
      owner: repository.owner,
      repo: repository.repo,
      branch: pushInfo.branch,
      before: pushInfo.before,
      after: pushInfo.after,
      forced: pushInfo.forced,
      initial: pushInfo.initial,
      logger,
      forceReanalysis: inputs.force,
      ...(inputs.aiKey ? { apiKeyInput: inputs.aiKey } : {}),
      env,
      secrets: allSecrets,
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      ...(options.sleepFn ? { sleepFn: options.sleepFn } : {}),
      ...(options.semgrepRunner ? { semgrepRunner: options.semgrepRunner } : {}),
      ...(options.now ? { now: options.now } : {}),
      aiManager
    });
    appendSummary(
      summaryPath,
      push.skipped
        ? [
            '## PRØTOCOL Push Analysis',
            '',
            `- Status: skipped — ${push.reason ?? 'no reason given'}`,
            `- Commit: \`${shortSha(pushInfo.after)}\` on \`${pushInfo.branch}\``
          ].join('\n')
        : [
            '## PRØTOCOL Push Analysis',
            '',
            `- Range: \`${shortSha(pushInfo.before || '0000000000000000000000000000000000000000')}..${shortSha(pushInfo.after)}\` on \`${pushInfo.branch}\``,
            `- Commits: ${push.commitsCount} · Files analyzed: ${push.analyzedFilesCount}/${push.filesCount}`,
            `- Open findings: ${push.openCount} (confirmed: ${push.confirmedCount}, advisory: ${push.advisoryCount}) · Resolved: ${push.resolvedFindings}`,
            `- Completeness: ${push.complete ? 'complete' : 'incomplete'} · Check: \`${push.checkConclusion ?? 'neutral'}\``,
            `- AI: ${describeAIStatus(push.aiStatus ?? { enabled: false, used: false, providers: [] })}`,
            ...(push.checkRunUrl ? [`- Check run: ${push.checkRunUrl}`] : [])
          ].join('\n')
    );
    const aiText = push.aiStatus ? describeAIStatus(push.aiStatus) : 'not_run';
    writeGitHubOutput(outputsPath, 'findings_count', String(push.openCount));
    writeGitHubOutput(outputsPath, 'open_count', String(push.openCount));
    writeGitHubOutput(outputsPath, 'review_event', push.skipped ? 'skipped' : 'push');
    writeGitHubOutput(outputsPath, 'check_conclusion', push.checkConclusion ?? (push.skipped ? 'skipped' : 'neutral'));
    writeGitHubOutput(outputsPath, 'ai_status', aiText);
    writeGitHubOutput(outputsPath, 'labels_applied', '');
    writeGitHubOutput(outputsPath, 'report_path', '');
    writeGitHubOutput(outputsPath, 'push_branch', pushInfo.branch);
    writeGitHubOutput(outputsPath, 'push_commit_sha', pushInfo.after);
    writeGitHubOutput(outputsPath, 'analysis_complete', String(push.complete));
    if (push.checkRunId !== undefined) writeGitHubOutput(outputsPath, 'check_run_id', String(push.checkRunId));
    if (push.checkRunUrl) writeGitHubOutput(outputsPath, 'check_run_url', push.checkRunUrl);
    return {
      ok: true,
      mode: push.skipped ? 'skip' : 'push',
      skipped: push.skipped,
      ...(push.reason ? { reason: push.reason } : {}),
      push
    };
  }

  if (planned === 'review') {
    if (prNumber === undefined) throw new Error('Internal error: missing pull request number.');
    const review = await runReview({
      client,
      config,
      owner: repository.owner,
      repo: repository.repo,
      prNumber,
      logger,
      forceReview: inputs.force,
      ...(validatedPull ? { initialPull: validatedPull } : {}),
      ...(inputs.aiKey ? { apiKeyInput: inputs.aiKey } : {}),
      env,
      secrets: allSecrets,
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      ...(options.sleepFn ? { sleepFn: options.sleepFn } : {}),
      ...(options.semgrepRunner ? { semgrepRunner: options.semgrepRunner } : {}),
      aiManager
    });
    if (review.skipped) {
      logger.info(`Review skipped: ${review.reason ?? 'no reason given'}`);
      writeGitHubOutput(outputsPath, 'findings_count', '0');
      writeGitHubOutput(outputsPath, 'open_count', '0');
      writeGitHubOutput(outputsPath, 'review_event', 'skipped');
      writeGitHubOutput(outputsPath, 'check_conclusion', 'skipped');
      writeGitHubOutput(outputsPath, 'ai_status', 'not_run');
      writeGitHubOutput(outputsPath, 'labels_applied', '');
      writeGitHubOutput(outputsPath, 'report_path', '');
      writeGitHubOutput(outputsPath, 'analysis_outcome', 'skipped');
      writeGitHubOutput(outputsPath, 'analysis_complete', 'false');
      return { ok: true, mode: 'skip', skipped: true, reason: review.reason, review };
    }
    const severityText = review.state
      ? (() => {
          const open = review.state.findings.filter((item) => item.status === 'open');
          return `critical ${open.filter((i) => i.severity === 'critical').length}, high ${open.filter((i) => i.severity === 'high').length}, medium ${open.filter((i) => i.severity === 'medium').length}, low ${open.filter((i) => i.severity === 'low').length}`;
        })()
      : '';
    appendSummary(
      summaryPath,
      [
        '## PRØTOCOL Review',
        '',
        `- Pull request: #${prNumber} at \`${shortSha(review.state?.headSha ?? configRef)}\``,
        `- Analysis outcome: \`${review.outcome ?? 'passed'}\`${review.draft ? ' · Draft' : ''}`,
        `- Open findings: ${review.openCount}${severityText ? ` (${severityText})` : ''}`,
        `- Review event: \`${review.reviewEvent ?? 'COMMENT'}\` · Check: \`${review.checkConclusion ?? 'success'}\``,
        `- AI: ${describeAIStatus(review.aiStatus ?? { enabled: false, used: false, providers: [] })}`,
        ...(review.reviewUrl ? [`- Review: ${review.reviewUrl}`] : [])
      ].join('\n')
    );
    writeGitHubOutput(outputsPath, 'findings_count', String(review.openCount));
    writeGitHubOutput(outputsPath, 'open_count', String(review.openCount));
    writeGitHubOutput(outputsPath, 'review_event', review.reviewEvent ?? '');
    writeGitHubOutput(outputsPath, 'check_conclusion', review.checkConclusion ?? '');
    writeGitHubOutput(outputsPath, 'ai_status', describeAIStatus(review.aiStatus ?? { enabled: false, used: false, providers: [] }));
    writeGitHubOutput(outputsPath, 'labels_applied', '');
    writeGitHubOutput(outputsPath, 'report_path', '');
    writeGitHubOutput(outputsPath, 'analysis_outcome', review.outcome ?? 'passed');
    writeGitHubOutput(outputsPath, 'analysis_complete', String(review.analysisComplete ?? false));
    if (review.reviewUrl) writeGitHubOutput(outputsPath, 'review_url', review.reviewUrl);
    return { ok: true, mode: 'review', skipped: false, review };
  }

  if (planned === 'issues') {
    if (issueNumber === undefined) throw new Error('Internal error: missing issue number.');
    const issues = await runIssueIntelligence({
      client,
      config,
      owner: repository.owner,
      repo: repository.repo,
      issueNumber,
      eventName,
      triggerAction: action,
      logger,
      stateDir: options.stateDir ?? env.PROTOCOL_STATE_DIR ?? '.protocol-state',
      ...(inputs.aiKey ? { apiKeyInput: inputs.aiKey } : {}),
      env,
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      ...(options.sleepFn ? { sleepFn: options.sleepFn } : {}),
      ...(options.now ? { now: options.now } : {}),
      aiManager
    });
    appendSummary(
      summaryPath,
      [
        '## PRØTOCOL Issue Classification',
        '',
        `- Issue: #${issueNumber}`,
        issues.skipped
          ? `- Status: skipped — ${issues.reason ?? 'no reason given'}`
          : `- Classified labels: ${issues.labelsClassified.length > 0 ? issues.labelsClassified.map((label) => `\`${label}\``).join(', ') : 'none'}`,
        ...(!issues.skipped
          ? [
              `- Labels added: ${issues.labelsAdded.length > 0 ? issues.labelsAdded.map((label) => `\`${label}\``).join(', ') : 'none'}`,
              `- Classification comment: ${issues.commentPosted ? 'posted' : 'not posted'}`,
              ...(issues.missingLabels.length > 0 ? [`- Missing labels not applied: ${issues.missingLabels.map((label) => `\`${label}\``).join(', ')}`] : [])
            ]
          : [])
      ].join('\n')
    );
    writeGitHubOutput(outputsPath, 'findings_count', '0');
    writeGitHubOutput(outputsPath, 'open_count', '0');
    writeGitHubOutput(outputsPath, 'review_event', '');
    writeGitHubOutput(outputsPath, 'check_conclusion', '');
    writeGitHubOutput(outputsPath, 'ai_status', issues.aiStatus ? describeAIStatus(issues.aiStatus) : 'not_run');
    writeGitHubOutput(outputsPath, 'labels_applied', issues.labelsClassified.join(','));
    writeGitHubOutput(outputsPath, 'report_path', '');
    return { ok: true, mode: 'issues', skipped: issues.skipped, ...(issues.reason ? { reason: issues.reason } : {}), labelsApplied: issues.labelsClassified, issues };
  }

  if (planned === 'triage') {
    if (issueNumber === undefined) throw new Error('Internal error: missing issue number.');
    const triage = await runIssueTriageFlow({
      client,
      config,
      owner: repository.owner,
      repo: repository.repo,
      issueNumber,
      logger,
      stateDir: options.stateDir ?? env.PROTOCOL_STATE_DIR ?? '.protocol-state',
      ...(options.reportPath ? { reportPath: options.reportPath } : {}),
      ...(inputs.aiKey ? { apiKeyInput: inputs.aiKey } : {}),
      env,
      secrets: allSecrets,
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      ...(options.sleepFn ? { sleepFn: options.sleepFn } : {}),
      ...(options.now ? { now: options.now } : {}),
      aiManager
    });
    const aiLabel = triage.aiStatus ? describeAIStatus(triage.aiStatus) : 'not_run';
    const triageStatus = triage.skipped
      ? 'skipped'
      : triage.analysisComplete
        ? 'completed'
        : triage.aiStatus && !triage.aiStatus.enabled
          ? 'disabled'
          : triage.aiStatus?.providers.some((provider) => provider.outcome === 'invalid_response' && provider.cause === 'protocol')
            ? 'failed'
            : triage.reason && !triage.reportPath
              ? 'failed'
              : 'unavailable';
    appendSummary(
      summaryPath,
      triage.skipped
        ? [
            '## PRØTOCOL Issue Triage',
            '',
            `- Issue: #${issueNumber}`,
            `- Status: skipped - ${triage.reason ?? 'no reason given'}`
          ].join('\n')
        : (triage.markdown ?? [
            '## PRØTOCOL Issue Triage',
            '',
            `- Issue: #${issueNumber}`,
            `- Status: ${triageStatus}${triage.reason ? ` - ${triage.reason}` : ''}`,
            `- AI: ${aiLabel}`
          ].join('\n'))
    );
    writeGitHubOutput(outputsPath, 'findings_count', '0');
    writeGitHubOutput(outputsPath, 'open_count', '0');
    writeGitHubOutput(outputsPath, 'review_event', '');
    writeGitHubOutput(outputsPath, 'check_conclusion', '');
    writeGitHubOutput(outputsPath, 'ai_status', aiLabel);
    writeGitHubOutput(outputsPath, 'labels_applied', '');
    writeGitHubOutput(outputsPath, 'report_path', triage.reportPath ?? '');
    writeGitHubOutput(outputsPath, 'analysis_outcome', triage.outcome ?? triageStatus);
    writeGitHubOutput(outputsPath, 'analysis_complete', String(triage.analysisComplete));
    writeGitHubOutput(outputsPath, 'triage_status', triageStatus);
    writeGitHubOutput(outputsPath, 'triage_outcome', triage.outcome ?? '');
    return {
      ok: true,
      mode: triage.skipped ? 'skip' : 'triage',
      skipped: triage.skipped,
      ...(triage.reason ? { reason: triage.reason } : {}),
      triage
    };
  }

  const intelligence = await runRepositoryIntelligence({
    client,
    config,
    owner: repository.owner,
    repo: repository.repo,
    logger,
    stateDir: options.stateDir ?? env.PROTOCOL_STATE_DIR ?? '.protocol-state',
    ...(options.reportPath ? { reportPath: options.reportPath } : {}),
    ...(options.now ? { now: options.now } : {}),
    ...(inputs.aiKey ? { apiKeyInput: inputs.aiKey } : {}),
    env,
    secrets: allSecrets,
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.sleepFn ? { sleepFn: options.sleepFn } : {}),
    aiManager
  });
  if (intelligence.skipped) {
    logger.info(`Repository intelligence skipped: ${intelligence.reason ?? 'no reason given'}`);
    return { ok: true, mode: 'skip', skipped: true, reason: intelligence.reason, intelligence };
  }
  appendSummary(summaryPath, intelligence.markdown ?? '');
  writeGitHubOutput(outputsPath, 'findings_count', '0');
  writeGitHubOutput(outputsPath, 'open_count', '0');
  writeGitHubOutput(outputsPath, 'review_event', '');
  writeGitHubOutput(outputsPath, 'check_conclusion', '');
  writeGitHubOutput(
    outputsPath,
    'ai_status',
    intelligence.aiStatus ? describeAIStatus(intelligence.aiStatus) : 'not_used'
  );
  writeGitHubOutput(outputsPath, 'labels_applied', '');
  writeGitHubOutput(outputsPath, 'report_path', intelligence.reportPath ?? '');
  return { ok: true, mode: 'intelligence', skipped: false, intelligence };
}

export function redactError(error: unknown, env: NodeJS.ProcessEnv): string {
  return redactSensitiveText(errorMessage(error), secretValues(env));
}
