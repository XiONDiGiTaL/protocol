import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { ProtocolConfig } from './config.js';
import { isBroadLabel } from './config.js';
import type { GitHubClient } from './github.js';
import type { Logger } from './logger.js';
import { runIssueClassification } from './ai/classify.js';
import type { AIProviderManager } from './ai/provider.js';
import {
  findIssueMarker,
  formatIssueClassificationComment
} from './reporting.js';
import {
  reactionSettingEmoji,
  syncIssueReactions
} from './reactions.js';
import type {
  AIStatus,
  GitHubLabel,
  IssueClassificationLabel,
  IssueInfo,
  IssueMarker
} from './types.js';
import { errorMessage, sha256 } from './util.js';

export interface RunIssuesOptions {
  client: GitHubClient;
  config: ProtocolConfig;
  owner: string;
  repo: string;
  issueNumber: number;
  eventName: string;
  triggerAction: string;
  logger: Logger;
  stateDir?: string;
  apiKeyInput?: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  sleepFn?: (ms: number) => Promise<void>;
  now?: Date;
  aiManager?: AIProviderManager;
}

export interface IssueReactionResult {
  enabled: boolean;
  outcome?: 'classified' | 'uncertain';
  statusEmoji?: string;
  inProgressReaction?: string;
  finalReaction?: string;
  removed?: string[];
  error?: string;
}

export interface RunIssuesResult {
  skipped: boolean;
  reason?: string;
  issueNumber: number;
  labelsClassified: string[];
  labelsAdded: string[];
  missingLabels: string[];
  labelsCreated: string[];
  commentPosted: boolean;
  aiStatus?: AIStatus;
  marker?: IssueMarker;
  reactions?: IssueReactionResult;
}

interface IssuesState {
  version: 1;
  issues: Record<string, { classifiedAt: string; labels: string[]; added: string[] }>;
}

async function readIssuesState(filePath: string): Promise<IssuesState> {
  try {
    const raw = JSON.parse(await readFile(filePath, 'utf8')) as Partial<IssuesState>;
    if (raw?.version === 1 && raw.issues && typeof raw.issues === 'object') {
      return { version: 1, issues: raw.issues };
    }
  } catch {
    // Missing or corrupt state must not prevent a newly opened issue from being handled.
  }
  return { version: 1, issues: {} };
}

async function writeIssuesState(filePath: string, state: IssuesState): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const entries = Object.entries(state.issues).slice(-500);
  await writeFile(filePath, JSON.stringify({ version: 1, issues: Object.fromEntries(entries) }, null, 2), 'utf8');
}

const LABEL_COLORS = ['1f6feb', 'a371f7', 'd29922', 'cf222e', '2da44e', '8250df', 'bf8700', '0969da'];

function labelColor(name: string): string {
  const digest = sha256(name);
  return LABEL_COLORS[Number.parseInt(digest.slice(0, 2), 16) % LABEL_COLORS.length] ?? '1f6feb';
}

function canonicalExistingLabel(
  name: string,
  existingByLower: Map<string, GitHubLabel>
): GitHubLabel | null {
  return existingByLower.get(name.toLowerCase()) ?? null;
}

function selectLabels(input: {
  suggestions: IssueClassificationLabel[];
  existingByLower: Map<string, GitHubLabel>;
  configuredLabels: ProtocolConfig['issues']['labels'];
  config: ProtocolConfig['issues']['classification'];
}): {
  selected: Array<{ name: string; confidence: number }>;
  missing: string[];
  toCreate: string[];
} {
  const { suggestions, existingByLower, configuredLabels, config } = input;
  const missing: string[] = [];
  const toCreate: string[] = [];
  const deduped = new Map<string, { name: string; confidence: number; existing: boolean; configured: boolean }>();

  for (const suggestion of [...suggestions].sort((a, b) => b.confidence - a.confidence)) {
    const existing = canonicalExistingLabel(suggestion.name, existingByLower);
    const configuredName = Object.keys(configuredLabels).find(
      (name) => name.toLowerCase() === suggestion.name.toLowerCase()
    );
    if (existing) {
      const key = existing.name.toLowerCase();
      const current = deduped.get(key);
      if (!current || suggestion.confidence > current.confidence) {
        deduped.set(key, { name: existing.name, confidence: suggestion.confidence, existing: true, configured: Boolean(configuredName) });
      }
      continue;
    }
    if (configuredName) {
      const key = configuredName.toLowerCase();
      if (!deduped.has(key)) {
        deduped.set(key, { name: configuredName, confidence: suggestion.confidence, existing: false, configured: true });
      }
      continue;
    }
    if (!missing.includes(suggestion.name)) missing.push(suggestion.name);
  }

  const all = [...deduped.values()];
  const high = all
    .filter((item) => item.confidence >= config.minimum_confidence && (item.existing || item.configured))
    .sort((a, b) => {
      if (b.confidence !== a.confidence) return b.confidence - a.confidence;
      const aBroad = isBroadLabel(a.name, configuredLabels);
      const bBroad = isBroadLabel(b.name, configuredLabels);
      if (aBroad !== bBroad) return aBroad ? 1 : -1;
      return a.name.localeCompare(b.name);
    });

  let selected: Array<{ name: string; confidence: number; existing: boolean }> = [];
  if (high.length > 0) {
    selected = config.allow_multiple_labels ? high : high.slice(0, 1);
  } else {
    // Medium confidence: only one unambiguous broad category that already exists.
    const mediumBroad = all
      .filter(
        (item) =>
          item.existing &&
          item.confidence >= config.medium_confidence &&
          item.confidence < config.minimum_confidence &&
          isBroadLabel(item.name, configuredLabels)
      )
      .sort((a, b) => b.confidence - a.confidence || a.name.localeCompare(b.name));
    const top = mediumBroad[0];
    const second = mediumBroad[1];
    if (top && (!second || top.confidence > second.confidence)) {
      selected = [top];
    }
  }

  selected = selected.slice(0, config.max_labels);

  for (const item of selected) {
    if (!item.existing) {
      if (config.create_missing_labels && configuredLabels[item.name]) {
        if (!toCreate.includes(item.name)) toCreate.push(item.name);
      } else {
        if (!missing.includes(item.name)) missing.push(item.name);
      }
    }
  }

  // Missing configured labels only get created when selected at high confidence
  // and create_missing_labels is explicitly true.
  const finalSelected = selected.filter((item) => item.existing || toCreate.includes(item.name));
  return {
    selected: finalSelected.map((item) => ({ name: item.name, confidence: item.confidence })),
    missing,
    toCreate
  };
}

function currentLabels(issue: IssueInfo): Set<string> {
  return new Set(issue.labels.map((label) => label.name.toLowerCase()));
}

export async function runIssueIntelligence(options: RunIssuesOptions): Promise<RunIssuesResult> {
  const { client, config, owner, repo, issueNumber, logger } = options;
  const baseResult: RunIssuesResult = {
    skipped: true,
    issueNumber,
    labelsClassified: [],
    labelsAdded: [],
    missingLabels: [],
    labelsCreated: [],
    commentPosted: false
  };

  if (!config.general.enabled || !config.issues.enabled) {
    return { ...baseResult, reason: 'Issue subsystem disabled in configuration.' };
  }
  if (options.eventName !== 'issues' || options.triggerAction !== 'opened') {
    return {
      ...baseResult,
      reason: 'PRØTOCOL classifies issues only on issues.opened; existing issues are never modified.'
    };
  }

  const issue = await client.getIssue(owner, repo, issueNumber);
  if (issue.pull_request) {
    return { ...baseResult, reason: 'This item is a pull request, not an issue.' };
  }

  const now = options.now ?? new Date();
  const createdAt = Date.parse(issue.created_at);
  const maxAgeMs = config.issues.classification.max_issue_age_minutes * 60_000;
  if (!Number.isFinite(createdAt) || now.getTime() - createdAt > maxAgeMs) {
    return {
      ...baseResult,
      reason: 'Issue is outside the new-issue classification window. PRØTOCOL never reclassifies existing issues.'
    };
  }

  const stateDir = options.stateDir ?? process.env.PROTOCOL_STATE_DIR ?? '.protocol-state';
  const statePath = path.join(stateDir, 'issues-classified.json');
  const state = await readIssuesState(statePath);
  const stateKey = `${owner}/${repo}#${issueNumber}`;
  if (state.issues[stateKey]) {
    return { ...baseResult, reason: `Issue #${issueNumber} was already classified once.` };
  }

  const comments = await client.listIssueComments(owner, repo, issueNumber);
  if (findIssueMarker(comments)) {
    return { ...baseResult, reason: `Issue #${issueNumber} already has a PRØTOCOL classification.` };
  }

  const reactionsEnabled = config.reactions.enabled && config.reactions.issues.enabled;
  const reactionResult: IssueReactionResult = { enabled: reactionsEnabled };
  const reactionIdentities: Array<string | null | undefined> = [];
  if (reactionsEnabled) {
    const trustedLogin = await client.getAuthenticatedLogin();
    reactionIdentities.push(trustedLogin, 'github-actions[bot]');
    try {
      const sync = await syncIssueReactions({
        client,
        owner,
        repo,
        issueNumber,
        desiredSetting: config.reactions.issues.in_progress,
        removePrevious: true,
        identities: reactionIdentities,
        logger
      });
      reactionResult.inProgressReaction = sync.applied;
      if (sync.appliedUserLogin) reactionIdentities.push(sync.appliedUserLogin);
      if (sync.errors.length > 0) reactionResult.error = sync.errors.join('; ');
    } catch (error) {
      reactionResult.error = errorMessage(error);
      logger.warn(`Could not apply in-progress reaction to issue #${issueNumber}: ${errorMessage(error)}. Classification will continue.`);
    }
  }

  const applyFinalIssueReaction = async (outcome: 'classified' | 'uncertain'): Promise<void> => {
    if (!reactionsEnabled) return;
    const setting =
      outcome === 'classified' ? config.reactions.issues.classified : config.reactions.issues.uncertain;
    reactionResult.outcome = outcome;
    reactionResult.statusEmoji = reactionSettingEmoji(setting);
    try {
      const sync = await syncIssueReactions({
        client,
        owner,
        repo,
        issueNumber,
        desiredSetting: setting,
        removePrevious: true,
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
      reactionResult.error = reactionResult.error
        ? `${reactionResult.error}; ${errorMessage(error)}`
        : errorMessage(error);
      logger.warn(`Could not apply final reaction to issue #${issueNumber}: ${errorMessage(error)}. Classification was still processed.`);
    }
  };

  const repoLabels = await client.listLabels(owner, repo);
  const existingByLower = new Map(repoLabels.map((label) => [label.name.toLowerCase(), label]));

  const classification = await runIssueClassification({
    config,
    issue,
    existingLabels: repoLabels.map((label) => ({ name: label.name, description: label.description ?? undefined })),
    ...(options.apiKeyInput ? { apiKeyInput: options.apiKeyInput } : {}),
    ...(options.env ? { env: options.env } : {}),
    logger,
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.sleepFn ? { sleepFn: options.sleepFn } : {}),
    ...(options.aiManager ? { aiManager: options.aiManager } : {})
  });

  if (!classification.result) {
    logger.warn(`Issue #${issueNumber} was not classified because AI review was unavailable. No labels were guessed.`);
    await applyFinalIssueReaction('uncertain');
    return {
      ...baseResult,
      skipped: false,
      reason: 'AI classification was unavailable. No labels were applied.',
      aiStatus: classification.status,
      ...(reactionsEnabled ? { reactions: reactionResult } : {})
    };
  }

  const selection = selectLabels({
    suggestions: classification.result.labels,
    existingByLower,
    configuredLabels: config.issues.labels,
    config: config.issues.classification
  });

  const created: string[] = [];
  for (const name of selection.toCreate) {
    if (existingByLower.has(name.toLowerCase())) continue;
    const configured = config.issues.labels[name];
    try {
      const label = await client.createLabel(owner, repo, {
        name,
        ...(configured?.description ? { description: configured.description } : {}),
        color: labelColor(name)
      });
      existingByLower.set(label.name.toLowerCase(), label);
      created.push(label.name);
    } catch (error) {
      logger.warn(`Could not create missing label "${name}": ${errorMessage(error)}. It was not applied.`);
    }
  }

  const selected = selection.selected.filter(
    (item) => existingByLower.has(item.name.toLowerCase()) || created.some((name) => name.toLowerCase() === item.name.toLowerCase())
  );
  const selectedNames = selected.map((item) => item.name);
  const alreadyApplied = currentLabels(issue);
  const toAdd = selectedNames.filter((name) => !alreadyApplied.has(name.toLowerCase()));
  const added: string[] = [];
  if (toAdd.length > 0) {
    await client.addLabelsToIssue(owner, repo, issueNumber, toAdd);
    added.push(...toAdd);
  }

  const marker: IssueMarker = {
    version: 1,
    issue: issueNumber,
    labels: selectedNames,
    ...(classification.result.component ? { component: classification.result.component } : {}),
    ...(classification.result.summary ? { summary: classification.result.summary } : {}),
    classifiedAt: now.toISOString(),
    sha: ''
  };

  let commentPosted = false;
  if (config.issues.classification.post_comment && selectedNames.length > 0) {
    try {
      await client.createIssueComment(
        owner,
        repo,
        issueNumber,
        formatIssueClassificationComment({
          labels: selectedNames,
          marker,
          summary: classification.result.summary
        })
      );
      commentPosted = true;
    } catch (error) {
      logger.warn(`Labels were applied, but the classification comment could not be posted: ${errorMessage(error)}`);
    }
  }

  state.issues[stateKey] = {
    classifiedAt: now.toISOString(),
    labels: selectedNames,
    added
  };
  try {
    await writeIssuesState(statePath, state);
  } catch (error) {
    logger.warn(`Could not persist local classification state: ${errorMessage(error)}`);
  }

  await applyFinalIssueReaction(selectedNames.length > 0 ? 'classified' : 'uncertain');
  logger.info(
    `Issue #${issueNumber}: classified labels [${selectedNames.join(', ') || 'none'}], added [${added.join(', ') || 'none'}].`
  );
  return {
    skipped: false,
    issueNumber,
    labelsClassified: selectedNames,
    labelsAdded: added,
    missingLabels: selection.missing,
    labelsCreated: created,
    commentPosted,
    aiStatus: classification.status,
    marker,
    ...(reactionsEnabled ? { reactions: reactionResult } : {})
  };
}
