import type { GitHubClient } from './github.js';
import type { Logger } from './logger.js';
import type { GitHubReaction } from './types.js';
import { errorMessage, isRecord } from './util.js';
import {
  PR_SUMMARY_MARKER,
  formatPrSummaryComment,
  isTrustedGitHubAuthor
} from './reporting.js';

/**
 * Reaction content values supported by GitHub's REST and GraphQL APIs.
 * GitHub has no checkmark, X, warning, or magnifying-glass reaction content.
 */
export const GITHUB_REACTION_CONTENTS = [
  '+1',
  '-1',
  'laugh',
  'confused',
  'heart',
  'hooray',
  'rocket',
  'eyes'
] as const;

export type GitHubReactionContent = (typeof GITHUB_REACTION_CONTENTS)[number];

export const GITHUB_REACTION_EMOJI: Record<GitHubReactionContent, string> = {
  '+1': '👍',
  '-1': '👎',
  laugh: '😄',
  confused: '😕',
  heart: '❤️',
  hooray: '🎉',
  rocket: '🚀',
  eyes: '👀'
};

/**
 * PRØTOCOL semantic reaction names from the documented convention table.
 * GitHub cannot display these as native reactions, so each alias resolves to
 * the closest supported GitHub reaction content and keeps its exact emoji for
 * the PRØTOCOL summary comment status badge.
 */
export const SEMANTIC_REACTION_ALIASES = {
  white_check_mark: { emoji: '✅', github: 'rocket' },
  x: { emoji: '❌', github: 'confused' },
  warning: { emoji: '⚠️', github: 'confused' },
  mag: { emoji: '🔍', github: 'eyes' }
} as const satisfies Record<string, { emoji: string; github: GitHubReactionContent }>;

export type SemanticReactionAlias = keyof typeof SEMANTIC_REACTION_ALIASES;
export type ReactionSetting = GitHubReactionContent | SemanticReactionAlias;

export const REACTION_SETTINGS: readonly ReactionSetting[] = [
  ...GITHUB_REACTION_CONTENTS,
  ...(Object.keys(SEMANTIC_REACTION_ALIASES) as SemanticReactionAlias[])
];

export function isGitHubReactionContent(value: string): value is GitHubReactionContent {
  return (GITHUB_REACTION_CONTENTS as readonly string[]).includes(value);
}

export function isReactionSetting(value: string): value is ReactionSetting {
  return (REACTION_SETTINGS as readonly string[]).includes(value);
}

export function reactionSettingEmoji(setting: ReactionSetting): string {
  if (isGitHubReactionContent(setting)) return GITHUB_REACTION_EMOJI[setting];
  return SEMANTIC_REACTION_ALIASES[setting].emoji;
}

export function resolveGitHubReactionContent(setting: ReactionSetting): GitHubReactionContent {
  if (isGitHubReactionContent(setting)) return setting;
  return SEMANTIC_REACTION_ALIASES[setting].github;
}

export interface ReactionSyncResult {
  desired?: GitHubReactionContent;
  applied?: GitHubReactionContent;
  appliedUserLogin?: string;
  removed: GitHubReactionContent[];
  kept: boolean;
  errors: string[];
}

type ReactionAdapter = {
  list: () => Promise<GitHubReaction[]>;
  create: (content: GitHubReactionContent) => Promise<GitHubReaction>;
  remove: (reactionId: number) => Promise<void>;
};

function normalizeIdentities(identities: Array<string | null | undefined>): Set<string> {
  const result = new Set<string>();
  for (const identity of identities) {
    const normalized = identity?.trim().toLowerCase();
    if (normalized) result.add(normalized);
  }
  return result;
}

function isOwnReaction(reaction: GitHubReaction, identities: Set<string>): boolean {
  const login = reaction.user?.login?.trim().toLowerCase();
  return Boolean(login && identities.has(login));
}

async function syncReactions(input: {
  adapter: ReactionAdapter;
  desiredSetting: ReactionSetting | null;
  removePrevious: boolean;
  identities: Array<string | null | undefined>;
  logger: Logger;
  label: string;
}): Promise<ReactionSyncResult> {
  const result: ReactionSyncResult = { removed: [], kept: false, errors: [] };
  const desired = input.desiredSetting ? resolveGitHubReactionContent(input.desiredSetting) : undefined;
  if (desired) result.desired = desired;
  const identities = normalizeIdentities(input.identities);
  let reactions: GitHubReaction[] = [];
  let listed = false;
  try {
    reactions = await input.adapter.list();
    listed = true;
  } catch (error) {
    result.errors.push(errorMessage(error));
    input.logger.warn(`Could not list reactions for ${input.label}: ${errorMessage(error)}`);
  }

  let hasDesired = false;
  if (listed) {
    for (const reaction of reactions) {
      if (!isOwnReaction(reaction, identities)) continue;
      if (desired && reaction.content === desired) {
        hasDesired = true;
        continue;
      }
      if (!input.removePrevious) continue;
      try {
        await input.adapter.remove(reaction.id);
        if (isGitHubReactionContent(reaction.content)) result.removed.push(reaction.content);
      } catch (error) {
        result.errors.push(errorMessage(error));
        input.logger.warn(`Could not remove a PRØTOCOL reaction from ${input.label}: ${errorMessage(error)}`);
      }
    }
  }

  if (desired) {
    if (hasDesired) {
      result.applied = desired;
      result.kept = true;
    } else {
      try {
        const created = await input.adapter.create(desired);
        const createdContent = created?.content ?? desired;
        result.applied = isGitHubReactionContent(createdContent) ? createdContent : desired;
        if (created?.user?.login) result.appliedUserLogin = created.user.login;
      } catch (error) {
        result.errors.push(errorMessage(error));
        input.logger.warn(`Could not apply reaction ${desired} to ${input.label}: ${errorMessage(error)}`);
      }
    }
  }

  return result;
}

export async function syncCommentReactions(input: {
  client: GitHubClient;
  owner: string;
  repo: string;
  commentId: number;
  desiredSetting: ReactionSetting | null;
  removePrevious: boolean;
  identities: Array<string | null | undefined>;
  logger: Logger;
}): Promise<ReactionSyncResult> {
  return syncReactions({
    adapter: {
      list: () => input.client.listIssueCommentReactions(input.owner, input.repo, input.commentId),
      create: (content) => input.client.createIssueCommentReaction(input.owner, input.repo, input.commentId, content),
      remove: (reactionId) => input.client.deleteIssueCommentReaction(input.owner, input.repo, input.commentId, reactionId)
    },
    desiredSetting: input.desiredSetting,
    removePrevious: input.removePrevious,
    identities: input.identities,
    logger: input.logger,
    label: `PRØTOCOL summary comment #${input.commentId}`
  });
}

export async function syncIssueReactions(input: {
  client: GitHubClient;
  owner: string;
  repo: string;
  issueNumber: number;
  desiredSetting: ReactionSetting | null;
  removePrevious: boolean;
  identities: Array<string | null | undefined>;
  logger: Logger;
}): Promise<ReactionSyncResult> {
  return syncReactions({
    adapter: {
      list: () => input.client.listIssueReactions(input.owner, input.repo, input.issueNumber),
      create: (content) => input.client.createIssueReaction(input.owner, input.repo, input.issueNumber, content),
      remove: (reactionId) => input.client.deleteIssueReaction(input.owner, input.repo, input.issueNumber, reactionId)
    },
    desiredSetting: input.desiredSetting,
    removePrevious: input.removePrevious,
    identities: input.identities,
    logger: input.logger,
    label: `issue #${input.issueNumber}`
  });
}

export interface PrSummaryContext {
  commentId: number;
  htmlUrl?: string;
  authorLogin?: string;
}

export async function preparePrSummaryComment(input: {
  client: GitHubClient;
  owner: string;
  repo: string;
  prNumber: number;
  trustedLogin: string | null;
  headSha: string;
  displayEmoji: string;
  run?: number;
}): Promise<PrSummaryContext> {
  const comments = await input.client.listIssueComments(input.owner, input.repo, input.prNumber);
  const existing = comments.find(
    (comment) =>
      typeof comment.body === 'string' &&
      comment.body.includes(PR_SUMMARY_MARKER) &&
      isTrustedGitHubAuthor(comment.user, input.trustedLogin, comment.performed_via_github_app)
  );
  const body = formatPrSummaryComment({
    status: 'in_progress',
    emoji: input.displayEmoji,
    headSha: input.headSha,
    ...(input.run ? { run: input.run } : {})
  });

  if (existing) {
    const commentId = typeof existing.id === 'number' ? existing.id : Number(existing.id);
    if (!Number.isInteger(commentId) || commentId <= 0) {
      throw new Error('Existing PRØTOCOL summary comment has no valid id.');
    }
    await input.client.updateIssueComment(input.owner, input.repo, commentId, body);
    const authorLogin =
      isRecord(existing.user) && typeof existing.user.login === 'string' ? existing.user.login : undefined;
    return {
      commentId,
      ...(typeof existing.html_url === 'string' && existing.html_url ? { htmlUrl: existing.html_url } : {}),
      ...(authorLogin ? { authorLogin } : {})
    };
  }

  const created = await input.client.createIssueComment(input.owner, input.repo, input.prNumber, body);
  const commentId = typeof created.id === 'number' ? created.id : Number(created.id);
  if (!Number.isInteger(commentId) || commentId <= 0) {
    throw new Error('New PRØTOCOL summary comment has no valid id.');
  }
  const authorLogin =
    isRecord(created.user) && typeof created.user.login === 'string' ? created.user.login : undefined;
  return {
    commentId,
    ...(typeof created.html_url === 'string' && created.html_url ? { htmlUrl: created.html_url } : {}),
    ...(authorLogin ? { authorLogin } : {})
  };
}
