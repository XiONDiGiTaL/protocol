import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  LEGACY_ACTIONS_APP_ID,
  LEGACY_ACTIONS_APP_SLUG,
  LEGACY_ACTIONS_BOT_LOGIN,
  PROTOCOL_REVIEWS_APP_ID,
  PROTOCOL_REVIEWS_APP_SLUG,
  PROTOCOL_REVIEWS_BOT_LOGIN,
  encodeStateMarker,
  findLatestReviewState,
  isTrustedGitHubAuthor,
  isTrustedHistoryApp
} from '../src/reporting.js';
import {
  PUSH_ANALYSIS_VERSION,
  PUSH_CHECK_NAME,
  encodePushHistory,
  existingPushRunForCommit,
  findPreviousPushState
} from '../src/push-report.js';
import type { PushAnalysisState, ReviewState } from '../src/types.js';

const HEAD = 'a'.repeat(40);
const PUSH_HEAD = 'b'.repeat(40);

function reviewState(headSha: string, run: number): ReviewState {
  return {
    version: 1,
    headSha,
    reviewedAt: '2026-12-21T00:00:00.000Z',
    run,
    findings: []
  };
}

function review(
  user: Record<string, unknown>,
  run: number,
  extra: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    user,
    body: `PRØTOCOL review\n${encodeStateMarker(reviewState(HEAD, run))}`,
    ...extra
  };
}

function pushHistory(commitSha: string): PushAnalysisState {
  return {
    version: 1,
    repository: 'XiONDiGiTaL/protocol',
    branch: 'main',
    commitSha,
    analysisVersion: PUSH_ANALYSIS_VERSION,
    state: {
      version: 1,
      headSha: commitSha,
      reviewedAt: '2026-12-21T00:00:00.000Z',
      run: 3,
      findings: []
    }
  };
}

function pushOutput(): string {
  return `## PRØTOCOL Push Analysis\n${encodePushHistory(pushHistory(PUSH_HEAD))}`;
}

function pushRun(
  id: number,
  app: Record<string, unknown> | undefined,
  name = PUSH_CHECK_NAME,
  externalId = 'external-1'
): Record<string, unknown> {
  return {
    id,
    name,
    external_id: externalId,
    output: { text: pushOutput() },
    ...(app ? { app } : {})
  };
}

test('review author trust accepts only PRØTOCOL Reviews, legacy github-actions, and exact authenticated users', () => {
  const appBot = { login: PROTOCOL_REVIEWS_BOT_LOGIN, type: 'Bot' };
  const app = { id: PROTOCOL_REVIEWS_APP_ID, slug: PROTOCOL_REVIEWS_APP_SLUG };
  const legacyBot = { login: LEGACY_ACTIONS_BOT_LOGIN, type: 'Bot' };
  const legacyApp = { id: LEGACY_ACTIONS_APP_ID, slug: LEGACY_ACTIONS_APP_SLUG };
  const otherBot = { login: 'other-bot[bot]', type: 'Bot' };

  assert.equal(isTrustedGitHubAuthor(appBot, null), true);
  assert.equal(isTrustedGitHubAuthor(appBot, null, app), true);
  assert.equal(isTrustedGitHubAuthor(appBot, null, { id: 9999, slug: 'other-app' }), false);
  assert.equal(isTrustedGitHubAuthor(appBot, null, { id: PROTOCOL_REVIEWS_APP_ID, slug: 'other-app' }), false);
  assert.equal(isTrustedGitHubAuthor(appBot, PROTOCOL_REVIEWS_BOT_LOGIN), true);

  assert.equal(isTrustedGitHubAuthor(legacyBot, null), true);
  assert.equal(isTrustedGitHubAuthor(legacyBot, null, legacyApp), true);
  assert.equal(isTrustedGitHubAuthor(legacyBot, null, app), false);

  assert.equal(isTrustedGitHubAuthor(otherBot, null), false);
  assert.equal(isTrustedGitHubAuthor(otherBot, 'other-bot[bot]'), false);
  assert.equal(isTrustedGitHubAuthor(otherBot, PROTOCOL_REVIEWS_BOT_LOGIN), false);
  assert.equal(isTrustedGitHubAuthor({ login: 'evil-bot[bot]' }, 'evil-bot[bot]'), false);
  assert.equal(isTrustedGitHubAuthor({ login: 'renovate[bot]', type: 'Bot' }, 'maintainer'), false);
  assert.equal(isTrustedGitHubAuthor(appBot, 'maintainer', legacyApp), false);

  const human = { login: 'maintainer', type: 'User' };
  assert.equal(isTrustedGitHubAuthor(human, 'maintainer'), true);
  assert.equal(isTrustedGitHubAuthor(human, null), false);
  assert.equal(isTrustedGitHubAuthor(human, 'someone-else'), false);
});

test('review history ignores markers from other bots while keeping trusted App and legacy history readable', () => {
  const trustedApp = review(
    { login: PROTOCOL_REVIEWS_BOT_LOGIN, type: 'Bot' },
    2,
    { performed_via_github_app: { id: PROTOCOL_REVIEWS_APP_ID, slug: PROTOCOL_REVIEWS_APP_SLUG } }
  );
  const legacy = review({ login: LEGACY_ACTIONS_BOT_LOGIN, type: 'Bot' }, 1);
  const otherBot = review({ login: 'other-bot[bot]', type: 'Bot' }, 99);
  const otherUser = review({ login: 'attacker', type: 'User' }, 100);
  const wrongApp = review(
    { login: PROTOCOL_REVIEWS_BOT_LOGIN, type: 'Bot' },
    101,
    { performed_via_github_app: { id: 9999, slug: 'other-app' } }
  );

  assert.equal(findLatestReviewState([legacy], null)?.run, 1);
  assert.equal(findLatestReviewState([trustedApp], null)?.run, 2);
  assert.equal(findLatestReviewState([legacy, otherBot], null)?.run, 1);
  assert.equal(findLatestReviewState([legacy, otherUser], null)?.run, 1);
  assert.equal(findLatestReviewState([legacy, otherBot], 'other-bot[bot]')?.run, 1);
  assert.equal(findLatestReviewState([otherBot], 'other-bot[bot]'), null);
  assert.equal(findLatestReviewState([trustedApp, otherBot], PROTOCOL_REVIEWS_BOT_LOGIN)?.run, 2);
  assert.equal(findLatestReviewState([wrongApp], null), null);
});

test('check-run app trust accepts only PRØTOCOL Reviews and legacy GitHub Actions identities', () => {
  assert.equal(isTrustedHistoryApp({ id: PROTOCOL_REVIEWS_APP_ID, slug: PROTOCOL_REVIEWS_APP_SLUG }), true);
  assert.equal(isTrustedHistoryApp({ id: PROTOCOL_REVIEWS_APP_ID }), true);
  assert.equal(isTrustedHistoryApp({ slug: PROTOCOL_REVIEWS_APP_SLUG }), true);
  assert.equal(isTrustedHistoryApp({ id: LEGACY_ACTIONS_APP_ID, slug: LEGACY_ACTIONS_APP_SLUG }), true);
  assert.equal(isTrustedHistoryApp({ id: LEGACY_ACTIONS_APP_ID }), true);
  assert.equal(isTrustedHistoryApp({ slug: LEGACY_ACTIONS_APP_SLUG }), true);
  assert.equal(isTrustedHistoryApp({ id: PROTOCOL_REVIEWS_APP_ID, slug: 'other-app' }), false);
  assert.equal(isTrustedHistoryApp({ id: 9999, slug: PROTOCOL_REVIEWS_APP_SLUG }), false);
  assert.equal(isTrustedHistoryApp({ id: LEGACY_ACTIONS_APP_ID, slug: PROTOCOL_REVIEWS_APP_SLUG }), false);
  assert.equal(isTrustedHistoryApp({ id: 9999, slug: 'other-app' }), false);
  assert.equal(isTrustedHistoryApp({}), false);
  assert.equal(isTrustedHistoryApp(null), false);
  assert.equal(isTrustedHistoryApp(undefined), false);
});

test('push history ignores check runs from other apps and keeps trusted App and legacy history readable', () => {
  const app = { id: PROTOCOL_REVIEWS_APP_ID, slug: PROTOCOL_REVIEWS_APP_SLUG };
  const legacy = { id: LEGACY_ACTIONS_APP_ID, slug: LEGACY_ACTIONS_APP_SLUG };
  const other = { id: 9999, slug: 'other-bot' };
  const input = {
    repository: 'XiONDiGiTaL/protocol',
    branch: 'main',
    analysisVersion: PUSH_ANALYSIS_VERSION
  };

  assert.equal(findPreviousPushState([pushRun(1, app)], input)?.state.run, 3);
  assert.equal(findPreviousPushState([pushRun(1, legacy)], input)?.state.run, 3);
  assert.equal(findPreviousPushState([pushRun(1, other)], input), null);
  assert.equal(findPreviousPushState([pushRun(1, undefined)], input), null);
  assert.equal(findPreviousPushState([pushRun(1, { id: PROTOCOL_REVIEWS_APP_ID, slug: 'other-bot' })], input), null);
  assert.equal(findPreviousPushState([pushRun(1, { id: 9999, slug: PROTOCOL_REVIEWS_APP_SLUG })], input), null);
  assert.equal(findPreviousPushState([pushRun(1, app, 'Other Check')], input), null);
  assert.equal(findPreviousPushState([pushRun(1, app), pushRun(2, other)], input)?.state.run, 3);
});

test('duplicate push run lookup ignores check runs from other apps', () => {
  const app = { id: PROTOCOL_REVIEWS_APP_ID, slug: PROTOCOL_REVIEWS_APP_SLUG };
  const legacy = { id: LEGACY_ACTIONS_APP_ID, slug: LEGACY_ACTIONS_APP_SLUG };
  const other = { id: 9999, slug: 'other-bot' };

  assert.equal(existingPushRunForCommit([pushRun(1, app)], { expectedExternalId: 'external-1' })?.id, 1);
  assert.equal(existingPushRunForCommit([pushRun(1, legacy)], { expectedExternalId: 'external-1' })?.id, 1);
  assert.equal(existingPushRunForCommit([pushRun(1, other)], { expectedExternalId: 'external-1' }), null);
  assert.equal(existingPushRunForCommit([pushRun(1, undefined)], { expectedExternalId: 'external-1' }), null);
  assert.equal(
    existingPushRunForCommit([pushRun(1, app, PUSH_CHECK_NAME, 'other-external')], { expectedExternalId: 'external-1' }),
    null
  );
  assert.equal(existingPushRunForCommit([pushRun(1, app, 'Other Check')], { allowAnyVersion: true }), null);
  assert.equal(existingPushRunForCommit([pushRun(1, app), pushRun(2, other)], { allowAnyVersion: true })?.id, 1);
});
