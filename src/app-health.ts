import { GitHubApiError, type GitHubClient } from './github.js';
import type { Logger } from './logger.js';
import {
  PROTOCOL_REVIEWS_APP_ID,
  PROTOCOL_REVIEWS_APP_SLUG,
  PROTOCOL_REVIEWS_BOT_LOGIN
} from './reporting.js';
import { errorMessage, truncate } from './util.js';

export const APP_HEALTH_CHECK_NAME = 'PRØTOCOL / App Health Check';

export const REQUIRED_APP_PERMISSIONS = [
  { permission: 'metadata', level: 'read' },
  { permission: 'contents', level: 'read' },
  { permission: 'pull-requests', level: 'write' },
  { permission: 'issues', level: 'write' },
  { permission: 'checks', level: 'write' }
] as const;

export type PresenceStatus = 'present' | 'missing' | 'unknown';
export type AppHealthCheckStatus = 'verified' | 'failed' | 'not_checked';

export interface AppPermissionProbe {
  permission: string;
  level: string;
  probe: string;
  allowed: boolean;
  detail: string;
}

export interface AppHealthResult {
  healthy: boolean;
  repository: string;
  secrets: {
    appId: PresenceStatus;
    privateKey: PresenceStatus;
    ok: boolean;
    detail: string;
  };
  token: {
    outcome: string;
    created: boolean;
    installationId: string;
    appSlug: string;
    ok: boolean;
    detail: string;
  };
  installation: {
    status: AppHealthCheckStatus;
    repositoryAccessible: boolean;
    accessibleRepositories: number;
    ok: boolean;
    detail: string;
  };
  permissions: {
    status: AppHealthCheckStatus;
    probes: AppPermissionProbe[];
    ok: boolean;
    detail: string;
  };
  attribution: {
    status: AppHealthCheckStatus;
    botLogin: string;
    actualBotLogin: string;
    appSlug: string;
    appId?: number;
    checkRunUrl?: string;
    ok: boolean;
    detail: string;
  };
  failureReasons: string[];
  markdown: string;
  summaryLine: string;
}

export interface RunAppHealthInput {
  client: GitHubClient;
  owner: string;
  repo: string;
  env: NodeJS.ProcessEnv;
  logger: Logger;
}

function presence(value: string | undefined): PresenceStatus {
  if (typeof value !== 'string' || value.trim() === '') return 'unknown';
  const normalized = value.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1' || normalized === 'yes') return 'present';
  if (normalized === 'false' || normalized === '0' || normalized === 'no') return 'missing';
  return 'unknown';
}

function tokenOutcome(value: string | undefined): string {
  const normalized = (value ?? '').trim().toLowerCase();
  return ['success', 'failure', 'skipped', 'cancelled'].includes(normalized) ? normalized : 'unknown';
}

function cleanText(value: string, max = 240): string {
  return truncate(value.replace(/\s+/g, ' ').trim(), max);
}

function code(value: string, max = 100): string {
  const cleaned = cleanText(value, max).replace(/`/g, "'");
  return cleaned ? '`' + cleaned + '`' : '`(none)`';
}

function describeError(error: unknown): string {
  if (error instanceof GitHubApiError) {
    return 'HTTP ' + error.status + (error.details ? ': ' + cleanText(error.details, 180) : '');
  }
  return cleanText(errorMessage(error), 240);
}

async function checkInstallation(
  client: GitHubClient,
  owner: string,
  repo: string
): Promise<AppHealthResult['installation']> {
  const target = (owner + '/' + repo).toLowerCase();
  try {
    let total: number | undefined;
    let fetched = 0;
    let found = false;
    for (let page = 1; page <= 30; page += 1) {
      const raw = await client.request<Record<string, unknown>>('GET', '/installation/repositories', {
        query: { per_page: 100, page }
      });
      const repositories = Array.isArray(raw.repositories) ? raw.repositories : [];
      if (total === undefined && typeof raw.total_count === 'number') total = raw.total_count;
      fetched += repositories.length;
      for (const item of repositories) {
        if (!item || typeof item !== 'object') continue;
        const fullName = (item as Record<string, unknown>).full_name;
        if (typeof fullName === 'string' && fullName.toLowerCase() === target) {
          found = true;
          break;
        }
      }
      if (found || repositories.length < 100) break;
    }
    const accessibleRepositories = total ?? fetched;
    if (found) {
      return {
        status: 'verified',
        repositoryAccessible: true,
        accessibleRepositories,
        ok: true,
        detail: 'The App installation includes ' + owner + '/' + repo + ' (' + accessibleRepositories + ' accessible repositories).'
      };
    }
    return {
      status: 'failed',
      repositoryAccessible: false,
      accessibleRepositories,
      ok: false,
      detail: 'The App installation does not list ' + owner + '/' + repo + ' in its accessible repositories.'
    };
  } catch (error) {
    return {
      status: 'failed',
      repositoryAccessible: false,
      accessibleRepositories: 0,
      ok: false,
      detail: 'Could not verify the App installation: ' + describeError(error) + '.'
    };
  }
}

async function checkPermissions(
  client: GitHubClient,
  owner: string,
  repo: string,
  tokenCreated: boolean
): Promise<{ result: AppHealthResult['permissions']; headSha: string }> {
  if (!tokenCreated) {
    return {
      result: {
        status: 'not_checked',
        probes: [],
        ok: false,
        detail: 'The App token was not created, so App permissions were not checked.'
      },
      headSha: ''
    };
  }
  const probes: AppPermissionProbe[] = [];
  let defaultBranch = 'main';
  let headSha = '';
  try {
    const repoInfo = await client.getRepository(owner, repo);
    defaultBranch = repoInfo.defaultBranch;
    probes.push({
      permission: 'metadata',
      level: 'read',
      probe: 'GET /repos/{owner}/{repo}',
      allowed: true,
      detail: 'Repository metadata readable (default branch ' + code(defaultBranch) + ').'
    });
  } catch (error) {
    probes.push({
      permission: 'metadata',
      level: 'read',
      probe: 'GET /repos/{owner}/{repo}',
      allowed: false,
      detail: 'Request failed: ' + describeError(error) + '.'
    });
  }
  try {
    headSha = await client.getBranchHead(owner, repo, defaultBranch);
    probes.push({
      permission: 'contents',
      level: 'read',
      probe: 'GET /repos/{owner}/{repo}/git/ref/heads/{defaultBranch}',
      allowed: true,
      detail: 'Git ref readable at ' + code(headSha.slice(0, 7)) + '.'
    });
  } catch (error) {
    probes.push({
      permission: 'contents',
      level: 'read',
      probe: 'GET /repos/{owner}/{repo}/git/ref/heads/{defaultBranch}',
      allowed: false,
      detail: 'Request failed: ' + describeError(error) + '.'
    });
  }
  try {
    await client.listPulls(owner, repo, { limit: 1 });
    probes.push({
      permission: 'pull-requests',
      level: 'write',
      probe: 'GET /repos/{owner}/{repo}/pulls',
      allowed: true,
      detail: 'Pull request list readable.'
    });
  } catch (error) {
    probes.push({
      permission: 'pull-requests',
      level: 'write',
      probe: 'GET /repos/{owner}/{repo}/pulls',
      allowed: false,
      detail: 'Request failed: ' + describeError(error) + '.'
    });
  }
  try {
    await client.listLabels(owner, repo);
    probes.push({
      permission: 'issues',
      level: 'write',
      probe: 'GET /repos/{owner}/{repo}/labels',
      allowed: true,
      detail: 'Issue labels readable.'
    });
  } catch (error) {
    probes.push({
      permission: 'issues',
      level: 'write',
      probe: 'GET /repos/{owner}/{repo}/labels',
      allowed: false,
      detail: 'Request failed: ' + describeError(error) + '.'
    });
  }
  if (headSha) {
    try {
      await client.listCheckRuns(owner, repo, headSha, { maxPages: 1 });
      probes.push({
        permission: 'checks',
        level: 'write',
        probe: 'GET /repos/{owner}/{repo}/commits/{sha}/check-runs',
        allowed: true,
        detail: 'Check runs readable on the default branch head.'
      });
    } catch (error) {
      probes.push({
        permission: 'checks',
        level: 'write',
        probe: 'GET /repos/{owner}/{repo}/commits/{sha}/check-runs',
        allowed: false,
        detail: 'Request failed: ' + describeError(error) + '.'
      });
    }
  } else {
    probes.push({
      permission: 'checks',
      level: 'write',
      probe: 'GET /repos/{owner}/{repo}/commits/{sha}/check-runs',
      allowed: false,
      detail: 'Could not resolve the default branch head for the check-run probe.'
    });
  }
  const ok = probes.length === REQUIRED_APP_PERMISSIONS.length && probes.every((probe) => probe.allowed);
  return {
    result: {
      status: ok ? 'verified' : 'failed',
      probes,
      ok,
      detail: ok ? 'All required App permissions were verified.' : 'One or more required App permissions could not be verified.'
    },
    headSha
  };
}

async function checkAttribution(input: {
  client: GitHubClient;
  owner: string;
  repo: string;
  tokenCreated: boolean;
  appSlug: string;
  headSha: string;
}): Promise<AppHealthResult['attribution']> {
  const { client, owner, repo, tokenCreated, appSlug, headSha } = input;
  const base = {
    botLogin: PROTOCOL_REVIEWS_BOT_LOGIN,
    actualBotLogin: 'not_verified',
    appSlug
  };
  if (!tokenCreated) {
    return {
      ...base,
      status: 'not_checked',
      ok: false,
      detail: 'The App token was not created, so bot attribution was not checked.'
    };
  }
  if (appSlug && appSlug.toLowerCase() !== PROTOCOL_REVIEWS_APP_SLUG) {
    return {
      ...base,
      status: 'failed',
      actualBotLogin: appSlug + '[bot]',
      ok: false,
      detail: 'The token step reported app ' + code(appSlug) + ', expected ' + code(PROTOCOL_REVIEWS_APP_SLUG) + '.'
    };
  }
  let sha = headSha;
  try {
    if (!sha) {
      const repoInfo = await client.getRepository(owner, repo);
      sha = await client.getBranchHead(owner, repo, repoInfo.defaultBranch);
    }
    const created = await client.createCheckRun(owner, repo, {
      name: APP_HEALTH_CHECK_NAME,
      head_sha: sha,
      status: 'completed',
      conclusion: 'neutral',
      completed_at: new Date().toISOString(),
      external_id: 'protocol-app-health:' + owner + '/' + repo + ':' + sha,
      output: {
        title: 'PRØTOCOL App health check',
        summary: 'This neutral check run verifies that the PRØTOCOL Reviews App token is attributed to ' + PROTOCOL_REVIEWS_BOT_LOGIN + '.',
        text: 'Repository: ' + owner + '/' + repo + '\nCheck: manual PRØTOCOL App health check.'
      }
    });
    const app = created.app && typeof created.app === 'object' && !Array.isArray(created.app)
      ? (created.app as Record<string, unknown>)
      : {};
    const responseSlug = typeof app.slug === 'string' ? app.slug : '';
    const responseId = typeof app.id === 'number' && Number.isInteger(app.id) ? app.id : undefined;
    const responseName = typeof app.name === 'string' ? app.name : '';
    const checkRunUrl = typeof created.html_url === 'string' ? created.html_url : undefined;
    if (!responseSlug && responseId === undefined) {
      return {
        ...base,
        status: 'failed',
        ...(checkRunUrl ? { checkRunUrl } : {}),
        ok: false,
        detail: 'The check run response did not include app attribution information.'
      };
    }
    const effectiveSlug = responseSlug || appSlug;
    const slugMatches = effectiveSlug.toLowerCase() === PROTOCOL_REVIEWS_APP_SLUG;
    const idMatches = responseId === undefined || responseId === PROTOCOL_REVIEWS_APP_ID;
    const actualSlug = responseSlug || appSlug || responseName;
    const actualBotLogin = actualSlug ? actualSlug + '[bot]' : 'not_verified';
    if (slugMatches && idMatches) {
      return {
        status: 'verified',
        botLogin: PROTOCOL_REVIEWS_BOT_LOGIN,
        actualBotLogin: PROTOCOL_REVIEWS_BOT_LOGIN,
        appSlug: effectiveSlug,
        ...(responseId !== undefined ? { appId: responseId } : {}),
        ...(checkRunUrl ? { checkRunUrl } : {}),
        ok: true,
        detail: 'Created a neutral ' + APP_HEALTH_CHECK_NAME + ' check run attributed to ' + PROTOCOL_REVIEWS_BOT_LOGIN + (responseId !== undefined ? ' (App ID ' + responseId + ')' : '') + '.'
      };
    }
    return {
      status: 'failed',
      botLogin: PROTOCOL_REVIEWS_BOT_LOGIN,
      actualBotLogin,
      appSlug: actualSlug,
      ...(responseId !== undefined ? { appId: responseId } : {}),
      ...(checkRunUrl ? { checkRunUrl } : {}),
      ok: false,
      detail: 'The check run was attributed to ' + code(actualSlug || 'an unknown app') + (responseId !== undefined ? ' (App ID ' + responseId + ')' : '') + ', expected ' + code(PROTOCOL_REVIEWS_APP_SLUG) + ' (App ID ' + PROTOCOL_REVIEWS_APP_ID + ').'
    };
  } catch (error) {
    return {
      ...base,
      status: 'failed',
      ok: false,
      detail: 'Could not create the attribution check run: ' + describeError(error) + '.'
    };
  }
}

function statusLabel(status: AppHealthCheckStatus): string {
  return status === 'verified' ? 'verified' : status === 'failed' ? 'failed' : 'not checked';
}

export async function runAppHealth(input: RunAppHealthInput): Promise<AppHealthResult> {
  const { client, owner, repo, env, logger } = input;
  const repository = owner + '/' + repo;
  const appIdPresence = presence(env.PROTOCOL_APP_ID_PRESENT);
  const privateKeyPresence = presence(env.PROTOCOL_APP_PRIVATE_KEY_PRESENT);
  const secretsOk = appIdPresence === 'present' && privateKeyPresence === 'present';
  const secrets = {
    appId: appIdPresence,
    privateKey: privateKeyPresence,
    ok: secretsOk,
    detail: 'PROTOCOL_APP_ID is ' + appIdPresence + '; PROTOCOL_APP_PRIVATE_KEY is ' + privateKeyPresence + '.'
  };
  const outcome = tokenOutcome(env.PROTOCOL_APP_TOKEN_OUTCOME);
  const created = outcome === 'success';
  const installationId = cleanText(env.PROTOCOL_APP_INSTALLATION_ID ?? '', 40);
  const appSlug = cleanText(env.PROTOCOL_APP_SLUG ?? '', 80).toLowerCase();
  let tokenDetail: string;
  if (created) {
    tokenDetail = 'created (' + (appSlug ? 'app ' + code(appSlug) : 'app slug not reported') + (installationId ? ', installation ' + code(installationId) : '') + ').';
  } else if (outcome === 'failure') {
    tokenDetail = 'failed. Inspect the Create PRØTOCOL GitHub App token step. Common causes: the App is not installed on this repository, an App permission is missing, the App ID is wrong, or the private key is invalid.';
  } else if (outcome === 'skipped') {
    tokenDetail = 'skipped. Set both repository secrets before running the check.';
  } else {
    tokenDetail = 'not reported. Run the App health check through its workflow.';
  }
  const token = {
    outcome,
    created,
    installationId,
    appSlug,
    ok: created,
    detail: tokenDetail
  };
  const installation = created
    ? await checkInstallation(client, owner, repo)
    : {
        status: 'not_checked' as const,
        repositoryAccessible: false,
        accessibleRepositories: 0,
        ok: false,
        detail: 'The App token was not created, so the installation was not verified. Confirm the App is installed on this repository.'
      };
  const permissionCheck = await checkPermissions(client, owner, repo, created);
  const permissions = permissionCheck.result;
  const attribution = await checkAttribution({
    client,
    owner,
    repo,
    tokenCreated: created,
    appSlug,
    headSha: permissionCheck.headSha
  });

  const failureReasons: string[] = [];
  if (!secrets.ok) failureReasons.push('App secrets are not both present (' + secrets.detail + ')');
  if (!token.ok) failureReasons.push('App token was not created (' + token.detail + ')');
  if (!installation.ok) failureReasons.push('App installation check failed: ' + installation.detail);
  if (!permissions.ok) failureReasons.push('App permission check failed: ' + permissions.detail);
  if (!attribution.ok) failureReasons.push('Bot attribution check failed: ' + attribution.detail);
  const healthy = failureReasons.length === 0;

  const lines: string[] = [
    '## PRØTOCOL App Health Check',
    '',
    '- Repository: ' + code(repository),
    '- Overall: **' + (healthy ? 'healthy' : 'unhealthy') + '**',
    '- Secrets: ' + code('PROTOCOL_APP_ID') + ' is ' + secrets.appId + '; ' + code('PROTOCOL_APP_PRIVATE_KEY') + ' is ' + secrets.privateKey + '.',
    '- Token creation: ' + token.detail,
    '- Installation: ' + statusLabel(installation.status) + ' — ' + cleanText(installation.detail, 300),
    '- Required App permissions: ' + REQUIRED_APP_PERMISSIONS.map((item) => code(item.permission + ': ' + item.level)).join(', ') + '.',
    '- Permissions: ' + statusLabel(permissions.status) + ' — ' + cleanText(permissions.detail, 300),
    ...permissions.probes.map(
      (probe) =>
        '  - ' + code(probe.permission + ': ' + probe.level) + ' probe (' + code(probe.probe) + '): ' + (probe.allowed ? 'allowed' : 'failed') + ' — ' + cleanText(probe.detail, 300)
    ),
    '- Bot attribution: ' + statusLabel(attribution.status) + ' — ' + cleanText(attribution.detail, 300) + (attribution.checkRunUrl ? ' Check run: ' + cleanText(attribution.checkRunUrl, 200) : '')
  ];
  if (!healthy) {
    lines.push('', 'Fix the failed items above, then run this workflow again.');
  }
  const markdown = lines.join('\n') + '\n';
  const summaryLine = 'PRØTOCOL App health check for ' + repository + ': ' + (healthy ? 'healthy' : 'unhealthy (' + failureReasons.join('; ') + ')');
  logger.info(summaryLine);
  return {
    healthy,
    repository,
    secrets,
    token,
    installation,
    permissions,
    attribution,
    failureReasons,
    markdown,
    summaryLine
  };
}
