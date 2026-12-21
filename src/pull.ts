import type { PullRequestInfo } from './types.js';
import { isRecord } from './util.js';

export const SUPPORTED_PULL_ACTIONS = [
  'opened',
  'reopened',
  'synchronize',
  'ready_for_review',
  'converted_to_draft',
  'review_requested'
] as const;

export type SupportedPullAction = (typeof SUPPORTED_PULL_ACTIONS)[number];

const COMMIT_SHA = /^[0-9a-f]{40}$/i;
const REPO_FULL_NAME = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const REPO_PART = /^[A-Za-z0-9_.-]+$/;

export function isValidCommitSha(value: unknown): value is string {
  return typeof value === 'string' && COMMIT_SHA.test(value);
}

export function parseRepoFullName(value: unknown): { owner: string; repo: string } | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 200 || !REPO_FULL_NAME.test(trimmed)) return null;
  const [owner, repo] = trimmed.split('/');
  if (!owner || !repo || owner === '.' || owner === '..' || repo === '.' || repo === '..') return null;
  return { owner, repo };
}

export function normalizeRepoKey(owner: string, repo: string): string {
  return `${owner}/${repo}`.toLowerCase();
}

export function repositoryMatches(
  value: unknown,
  owner: string,
  repo: string,
  expectedLogin?: unknown
): boolean {
  const parsed = parseRepoFullName(value);
  if (!parsed) return false;
  if (`${parsed.owner}/${parsed.repo}`.toLowerCase() !== normalizeRepoKey(owner, repo)) return false;
  if (typeof expectedLogin === 'string' && expectedLogin.trim()) {
    if (parsed.owner.toLowerCase() !== owner.toLowerCase()) return false;
    if (expectedLogin.toLowerCase() !== owner.toLowerCase()) return false;
  }
  return true;
}

function checkRepositoryRecord(
  record: unknown,
  owner: string,
  repo: string,
  path: string
): string | null {
  if (!isRecord(record)) return `${path} is missing repository identity.`;
  if (!repositoryMatches(record.full_name, owner, repo)) {
    return `${path}.full_name does not match the target repository ${owner}/${repo}.`;
  }
  if (isRecord(record.owner) && typeof record.owner.login === 'string' && record.owner.login.trim()) {
    if (record.owner.login.toLowerCase() !== owner.toLowerCase()) {
      return `${path}.owner.login does not match the target repository owner ${owner}.`;
    }
  } else if (record.owner !== undefined && record.owner !== null && !isRecord(record.owner)) {
    return `${path}.owner is invalid.`;
  }
  if (record.owner !== undefined && record.owner !== null && isRecord(record.owner)) {
    if (typeof record.owner.login === 'string' && !REPO_PART.test(record.owner.login)) {
      return `${path}.owner.login is invalid.`;
    }
  }
  return null;
}

export interface PullEventEnvelope {
  ok: boolean;
  reason?: string;
  action?: SupportedPullAction;
  prNumber?: number;
  expectedHeadSha?: string;
  expectedBaseSha?: string;
}

/**
 * Validates a pull request event before any API request or write. The API
 * snapshot is validated again with validatePullSnapshot; the base repository
 * is the only eligibility rule and the head repository may be any repository
 * (or null when GitHub reports a deleted fork).
 */
export function validatePullEventEnvelope(input: {
  payload: Record<string, unknown>;
  owner: string;
  repo: string;
}): PullEventEnvelope {
  const { payload, owner, repo } = input;
  const pull = payload.pull_request;
  if (!isRecord(pull)) return { ok: false, reason: 'Pull request event payload did not contain pull_request.' };
  const actionRaw = typeof payload.action === 'string' ? payload.action : '';
  if (!(SUPPORTED_PULL_ACTIONS as readonly string[]).includes(actionRaw)) {
    return {
      ok: false,
      reason: `Pull request action "${actionRaw || 'unknown'}" is not supported. Supported actions: ${SUPPORTED_PULL_ACTIONS.join(', ')}.`
    };
  }
  const action = actionRaw as SupportedPullAction;

  const pullNumber = pull.number;
  const topNumber = payload.number;
  if (pullNumber !== undefined && (!Number.isInteger(pullNumber) || (pullNumber as number) <= 0)) {
    return { ok: false, reason: 'Pull request payload number is invalid.' };
  }
  if (topNumber !== undefined && (!Number.isInteger(topNumber) || (topNumber as number) <= 0)) {
    return { ok: false, reason: 'Event payload number is invalid.' };
  }
  if (pullNumber === undefined && topNumber === undefined) {
    return { ok: false, reason: 'Pull request payload did not contain a number.' };
  }
  if (pullNumber !== undefined && topNumber !== undefined && pullNumber !== topNumber) {
    return { ok: false, reason: 'Event payload and pull_request.number do not match.' };
  }
  const number = (pullNumber ?? topNumber) as number;

  const base = pull.base;
  const head = pull.head;
  if (!isRecord(base) || !isRecord(head)) {
    return { ok: false, reason: 'Pull request payload did not contain base and head metadata.' };
  }
  if (!isValidCommitSha(base.sha) || !isValidCommitSha(head.sha)) {
    return { ok: false, reason: 'Pull request payload did not contain valid base and head commit SHAs.' };
  }

  const repository = payload.repository;
  if (repository !== undefined) {
    if (!isRecord(repository)) return { ok: false, reason: 'Event repository metadata is invalid.' };
    if (repository.full_name !== undefined && !repositoryMatches(repository.full_name, owner, repo)) {
      return { ok: false, reason: 'Event repository does not match the target repository.' };
    }
    if (isRecord(repository.owner) && typeof repository.owner.login === 'string' && repository.owner.login.trim()) {
      if (repository.owner.login.toLowerCase() !== owner.toLowerCase()) {
        return { ok: false, reason: 'Event repository owner does not match the target repository owner.' };
      }
    }
  }

  if (base.repo !== undefined) {
    const baseError = checkRepositoryRecord(base.repo, owner, repo, 'pull_request.base.repo');
    if (baseError) return { ok: false, reason: baseError };
    if (isRecord(repository) && isRecord(base.repo)) {
      const repositoryId = repository.id;
      const baseRepoId = base.repo.id;
      if (
        typeof repositoryId === 'number' &&
        typeof baseRepoId === 'number' &&
        repositoryId !== baseRepoId
      ) {
        return { ok: false, reason: 'Pull request base repository id does not match the target repository id.' };
      }
    }
  }

  if (head.repo !== undefined && head.repo !== null) {
    if (!isRecord(head.repo)) return { ok: false, reason: 'Pull request head repository metadata is invalid.' };
    if (typeof head.repo.full_name !== 'string' || !parseRepoFullName(head.repo.full_name)) {
      return { ok: false, reason: 'Pull request head repository metadata is invalid.' };
    }
    if (isRecord(head.repo.owner) && typeof head.repo.owner.login === 'string') {
      if (head.repo.owner.login.trim() && !REPO_PART.test(head.repo.owner.login)) {
        return { ok: false, reason: 'Pull request head repository owner is invalid.' };
      }
    }
  }

  return {
    ok: true,
    action,
    prNumber: number,
    expectedHeadSha: head.sha,
    expectedBaseSha: base.sha
  };
}

export interface PullSnapshotValidation {
  ok: boolean;
  reason?: string;
}

/**
 * Validates the API snapshot of a pull request. The base repository and owner
 * must be the target repository; the head repository is intentionally not
 * restricted.
 */
export function validatePullSnapshot(
  pull: PullRequestInfo,
  owner: string,
  repo: string,
  expectedNumber: number
): PullSnapshotValidation {
  if (!isRecord(pull)) return { ok: false, reason: 'Pull request API response is invalid.' };
  if (!Number.isInteger(pull.number) || pull.number <= 0 || pull.number !== expectedNumber) {
    return { ok: false, reason: 'Pull request API response number does not match the requested number.' };
  }
  if (!pull.base || typeof pull.base !== 'object') {
    return { ok: false, reason: 'Pull request API response did not contain base metadata.' };
  }
  if (!pull.head || typeof pull.head !== 'object') {
    return { ok: false, reason: 'Pull request API response did not contain head metadata.' };
  }
  const baseError = checkRepositoryRecord(pull.base.repo, owner, repo, 'pull_request.base.repo');
  if (baseError) return { ok: false, reason: baseError };
  if (!isValidCommitSha(pull.base.sha)) {
    return { ok: false, reason: 'Pull request API response did not contain a valid base commit SHA.' };
  }
  if (!isValidCommitSha(pull.head.sha)) {
    return { ok: false, reason: 'Pull request API response did not contain a valid head commit SHA.' };
  }
  if (pull.head.repo !== null && pull.head.repo !== undefined) {
    const headError = checkHeadRepository(pull.head.repo);
    if (headError) return { ok: false, reason: headError };
  }
  if (typeof pull.base.ref !== 'string' || !pull.base.ref.trim()) {
    return { ok: false, reason: 'Pull request API response did not contain a base branch.' };
  }
  if (typeof pull.head.ref !== 'string' || !pull.head.ref.trim()) {
    return { ok: false, reason: 'Pull request API response did not contain a head branch.' };
  }
  return { ok: true };
}

function checkHeadRepository(repo: unknown): string | null {
  if (!isRecord(repo)) return 'Pull request head repository metadata is invalid.';
  if (typeof repo.full_name !== 'string' || !parseRepoFullName(repo.full_name)) {
    return 'Pull request head repository metadata is invalid.';
  }
  if (isRecord(repo.owner) && typeof repo.owner.login === 'string' && repo.owner.login.trim()) {
    if (!REPO_PART.test(repo.owner.login)) return 'Pull request head repository owner is invalid.';
  } else if (repo.owner !== undefined && repo.owner !== null && !isRecord(repo.owner)) {
    return 'Pull request head repository owner is invalid.';
  }
  return null;
}
