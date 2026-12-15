import type {
  CreatedReview,
  ExistingCheck,
  GitHubLabel,
  IssueInfo,
  LinkedIssue,
  PullRequestFile,
  PullRequestInfo,
  RelatedCommit,
  RepoTreeEntry,
  GitHubReaction,
  RepositoryInfo,
  ReviewCommentInput
} from './types.js';
import { errorMessage, sleep, truncate } from './util.js';
import type { Logger } from './logger.js';

export class GitHubApiError extends Error {
  readonly status: number;
  readonly method: string;
  readonly path: string;
  readonly details?: string;

  constructor(method: string, path: string, status: number, details?: string) {
    super(`GitHub API ${method} ${path} failed with HTTP ${status}${details ? `: ${details}` : ''}`);
    this.name = 'GitHubApiError';
    this.status = status;
    this.method = method;
    this.path = path;
    this.details = details;
  }
}

export interface GitHubClientOptions {
  token: string;
  apiBaseUrl?: string;
  fetchImpl?: typeof fetch;
  logger?: Logger;
  maxRetries?: number;
  retryBaseDelayMs?: number;
  requestTimeoutMs?: number;
}

interface RequestOptions {
  body?: unknown;
  query?: Record<string, string | number | boolean | undefined | null>;
  allow404?: boolean;
  retry?: boolean;
}

interface GitHubResponse<T> {
  status: number;
  headers: Headers;
  data: T;
}

export class GitHubClient {
  private readonly token: string;
  private readonly apiBaseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly logger?: Logger;
  private readonly maxRetries: number;
  private readonly retryBaseDelayMs: number;
  private readonly requestTimeoutMs: number;
  private requestCounter = 0;
  private authenticatedLogin: string | null | undefined;

  constructor(options: GitHubClientOptions) {
    this.token = options.token;
    this.apiBaseUrl = (options.apiBaseUrl ?? 'https://api.github.com').replace(/\/+$/, '');
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.logger = options.logger;
    this.maxRetries = options.maxRetries ?? 2;
    this.retryBaseDelayMs = options.retryBaseDelayMs ?? 500;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30_000;
  }

  getRequestCount(): number {
    return this.requestCounter;
  }

  async getAuthenticatedLogin(): Promise<string | null> {
    if (this.authenticatedLogin !== undefined) return this.authenticatedLogin;
    try {
      const raw = await this.request<Record<string, unknown>>('GET', '/user', { retry: false });
      this.authenticatedLogin = typeof raw.login === 'string' ? raw.login : null;
    } catch {
      this.authenticatedLogin = null;
    }
    return this.authenticatedLogin;
  }

  private buildUrl(path: string, query?: RequestOptions['query']): string {
    const normalized = path.startsWith('/') ? path : `/${path}`;
    const url = new URL(`${this.apiBaseUrl}${normalized}`);
    if (query) {
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
      }
    }
    return url.toString();
  }

  private retryDelayMs(response: Headers, attempt: number): number {
    const retryAfter = response.get('retry-after');
    if (retryAfter) {
      const seconds = Number(retryAfter);
      if (Number.isFinite(seconds)) return Math.max(0, Math.min(seconds * 1_000, 10_000));
    }
    const reset = response.get('x-ratelimit-reset');
    if (reset) {
      const seconds = Number(reset);
      if (Number.isFinite(seconds)) {
        const wait = seconds * 1_000 - Date.now();
        if (wait > 0) return Math.min(wait, 10_000);
      }
    }
    return Math.min(this.retryBaseDelayMs * 2 ** attempt, 10_000);
  }

  async request<T>(method: string, path: string, options: RequestOptions = {}): Promise<T> {
    const url = this.buildUrl(path, options.query);
    const canRetry = options.retry ?? method === 'GET';
    const maxAttempts = canRetry ? this.maxRetries + 1 : 1;
    let lastError: unknown;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      this.requestCounter += 1;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.requestTimeoutMs);
      try {
        const headers: Record<string, string> = {
          Accept: 'application/vnd.github+json',
          'User-Agent': 'PRØTOCOL/1.0 (+https://github.com/XiONDiGiTaL/protocol)',
          'X-GitHub-Api-Version': '2022-11-28'
        };
        if (this.token) headers.Authorization = `Bearer ${this.token}`;
        if (options.body !== undefined) headers['Content-Type'] = 'application/json';

        const response = await this.fetchImpl(url, {
          method,
          headers,
          body: options.body === undefined ? undefined : JSON.stringify(options.body),
          signal: controller.signal
        });
        const text = await response.text();
        let data: unknown = undefined;
        if (text) {
          try {
            data = JSON.parse(text);
          } catch {
            data = text;
          }
        }

        if (response.ok) return data as T;
        if (response.status === 404 && options.allow404) return null as T;

        const details =
          typeof data === 'string'
            ? truncate(data, 300)
            : data && typeof data === 'object' && 'message' in data
              ? truncate(String((data as { message: unknown }).message), 300)
              : undefined;

        const retryable =
          response.status === 429 ||
          (response.status === 403 &&
            (response.headers.get('x-ratelimit-remaining') === '0' ||
              response.headers.get('retry-after') !== null)) ||
          response.status >= 500;
        if (retryable && attempt < maxAttempts - 1) {
          const delay = this.retryDelayMs(response.headers, attempt);
          this.logger?.debug(`GitHub API ${method} ${path} returned ${response.status}; retrying in ${delay}ms`);
          await sleep(delay);
          continue;
        }
        throw new GitHubApiError(method, path, response.status, details);
      } catch (error) {
        if (error instanceof GitHubApiError) throw error;
        lastError = error;
        const aborted = error instanceof Error && error.name === 'AbortError';
        if (attempt < maxAttempts - 1) {
          const delay = Math.min(this.retryBaseDelayMs * 2 ** attempt, 10_000);
          this.logger?.debug(`GitHub API ${method} ${path} ${aborted ? 'timed out' : 'failed'}; retrying in ${delay}ms`);
          await sleep(delay);
          continue;
        }
        if (aborted) throw new Error(`GitHub API ${method} ${path} timed out`);
        throw new Error(`GitHub API ${method} ${path} failed: ${errorMessage(error)}`);
      } finally {
        clearTimeout(timer);
      }
    }
    throw new Error(`GitHub API ${method} ${path} failed: ${errorMessage(lastError)}`);
  }

  private async paginate<T>(path: string, query: Record<string, string | number | undefined> = {}): Promise<T[]> {
    const results: T[] = [];
    const perPage = 100;
    for (let page = 1; page <= 30; page += 1) {
      const batch = await this.request<T[] | null>('GET', path, {
        query: { ...query, per_page: perPage, page }
      });
      if (!Array.isArray(batch) || batch.length === 0) break;
      results.push(...batch);
      if (batch.length < perPage) break;
    }
    return results;
  }

  async getRepository(owner: string, repo: string): Promise<RepositoryInfo> {
    const raw = await this.request<Record<string, unknown>>('GET', `/repos/${owner}/${repo}`);
    return {
      owner,
      repo,
      fullName: `${owner}/${repo}`,
      defaultBranch: String(raw.default_branch ?? 'main'),
      private: Boolean(raw.private)
    };
  }

  async getBranchHead(owner: string, repo: string, branch: string): Promise<string> {
    const encoded = branch.split('/').map(encodeURIComponent).join('/');
    const raw = await this.request<Record<string, unknown>>(
      'GET',
      `/repos/${owner}/${repo}/git/ref/heads/${encoded}`
    );
    const object = (raw.object ?? {}) as Record<string, unknown>;
    if (typeof object.sha !== 'string' || !object.sha) throw new Error(`Could not resolve branch ${branch}.`);
    return object.sha;
  }

  async getContent(
    owner: string,
    repo: string,
    filePath: string,
    ref?: string
  ): Promise<{ text: string; sha: string; size: number; path: string } | null> {
    const encoded = filePath
      .split('/')
      .filter((part) => part.length > 0)
      .map(encodeURIComponent)
      .join('/');
    const raw = await this.request<Record<string, unknown> | null>(
      'GET',
      `/repos/${owner}/${repo}/contents/${encoded}`,
      { query: { ref }, allow404: true }
    );
    if (!raw || Array.isArray(raw) || raw.type !== 'file') return null;
    if (typeof raw.content !== 'string') return null;
    const size = typeof raw.size === 'number' ? raw.size : 0;
    const text =
      raw.encoding === 'base64'
        ? Buffer.from(raw.content.replace(/\n/g, ''), 'base64').toString('utf8')
        : raw.content;
    return { text, sha: String(raw.sha ?? ''), size, path: filePath };
  }

  async getTree(owner: string, repo: string, ref: string): Promise<{ entries: RepoTreeEntry[]; truncated: boolean }> {
    const raw = await this.request<Record<string, unknown>>(
      'GET',
      `/repos/${owner}/${repo}/git/trees/${encodeURIComponent(ref)}`,
      { query: { recursive: 1 } }
    );
    const tree = Array.isArray(raw.tree) ? raw.tree : [];
    const entries: RepoTreeEntry[] = [];
    for (const item of tree) {
      if (!item || typeof item !== 'object') continue;
      const entry = item as Record<string, unknown>;
      if (typeof entry.path !== 'string') continue;
      const type = entry.type === 'tree' || entry.type === 'commit' ? entry.type : 'blob';
      entries.push({
        path: entry.path,
        type,
        ...(typeof entry.size === 'number' ? { size: entry.size } : {})
      });
    }
    return { entries, truncated: Boolean(raw.truncated) };
  }

  async getPullRequest(owner: string, repo: string, number: number): Promise<PullRequestInfo> {
    return this.request<PullRequestInfo>('GET', `/repos/${owner}/${repo}/pulls/${number}`);
  }

  async listPullFiles(owner: string, repo: string, number: number): Promise<PullRequestFile[]> {
    return this.paginate<PullRequestFile>(`/repos/${owner}/${repo}/pulls/${number}/files`);
  }

  async listPullCommits(owner: string, repo: string, number: number): Promise<RelatedCommit[]> {
    const raw = await this.paginate<Record<string, unknown>>(
      `/repos/${owner}/${repo}/pulls/${number}/commits`
    );
    return raw.map((commit) => {
      const commitData = (commit.commit ?? {}) as Record<string, unknown>;
      return {
        sha: String(commit.sha ?? ''),
        message: String(commitData.message ?? '')
      };
    });
  }

  async listReviews(owner: string, repo: string, number: number): Promise<Array<Record<string, unknown>>> {
    return this.paginate<Record<string, unknown>>(`/repos/${owner}/${repo}/pulls/${number}/reviews`);
  }

  async listReviewComments(owner: string, repo: string, number: number): Promise<Array<Record<string, unknown>>> {
    return this.paginate<Record<string, unknown>>(`/repos/${owner}/${repo}/pulls/${number}/comments`);
  }

  async listIssueComments(owner: string, repo: string, number: number): Promise<Array<Record<string, unknown>>> {
    return this.paginate<Record<string, unknown>>(`/repos/${owner}/${repo}/issues/${number}/comments`);
  }

  async createReview(
    owner: string,
    repo: string,
    number: number,
    input: {
      commit_id: string;
      body: string;
      event: 'COMMENT' | 'APPROVE' | 'REQUEST_CHANGES';
      comments?: ReviewCommentInput[];
    }
  ): Promise<CreatedReview> {
    return this.request<CreatedReview>('POST', `/repos/${owner}/${repo}/pulls/${number}/reviews`, {
      body: input
    });
  }

  async createIssueComment(
    owner: string,
    repo: string,
    number: number,
    body: string
  ): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>('POST', `/repos/${owner}/${repo}/issues/${number}/comments`, {
      body: { body }
    });
  }

  async updateIssueComment(
    owner: string,
    repo: string,
    commentId: number,
    body: string
  ): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>(
      'PATCH',
      `/repos/${owner}/${repo}/issues/comments/${commentId}`,
      { body: { body }, retry: true }
    );
  }

  async listIssueCommentReactions(owner: string, repo: string, commentId: number): Promise<GitHubReaction[]> {
    return this.paginate<GitHubReaction>(`/repos/${owner}/${repo}/issues/comments/${commentId}/reactions`);
  }

  async createIssueCommentReaction(
    owner: string,
    repo: string,
    commentId: number,
    content: string
  ): Promise<GitHubReaction> {
    return this.request<GitHubReaction>(
      'POST',
      `/repos/${owner}/${repo}/issues/comments/${commentId}/reactions`,
      { body: { content }, retry: true }
    );
  }

  async deleteIssueCommentReaction(
    owner: string,
    repo: string,
    commentId: number,
    reactionId: number
  ): Promise<void> {
    await this.request<unknown>(
      'DELETE',
      `/repos/${owner}/${repo}/issues/comments/${commentId}/reactions/${reactionId}`,
      { allow404: true, retry: true }
    );
  }

  async listIssueReactions(owner: string, repo: string, issueNumber: number): Promise<GitHubReaction[]> {
    return this.paginate<GitHubReaction>(`/repos/${owner}/${repo}/issues/${issueNumber}/reactions`);
  }

  async createIssueReaction(
    owner: string,
    repo: string,
    issueNumber: number,
    content: string
  ): Promise<GitHubReaction> {
    return this.request<GitHubReaction>(
      'POST',
      `/repos/${owner}/${repo}/issues/${issueNumber}/reactions`,
      { body: { content }, retry: true }
    );
  }

  async deleteIssueReaction(
    owner: string,
    repo: string,
    issueNumber: number,
    reactionId: number
  ): Promise<void> {
    await this.request<unknown>(
      'DELETE',
      `/repos/${owner}/${repo}/issues/${issueNumber}/reactions/${reactionId}`,
      { allow404: true, retry: true }
    );
  }

  async getIssue(owner: string, repo: string, number: number): Promise<IssueInfo> {
    return this.request<IssueInfo>('GET', `/repos/${owner}/${repo}/issues/${number}`);
  }

  async listLabels(owner: string, repo: string): Promise<GitHubLabel[]> {
    return this.paginate<GitHubLabel>(`/repos/${owner}/${repo}/labels`);
  }

  async addLabelsToIssue(
    owner: string,
    repo: string,
    number: number,
    labels: string[]
  ): Promise<GitHubLabel[]> {
    return this.request<GitHubLabel[]>('POST', `/repos/${owner}/${repo}/issues/${number}/labels`, {
      body: { labels }
    });
  }

  async createLabel(
    owner: string,
    repo: string,
    label: { name: string; description?: string; color: string }
  ): Promise<GitHubLabel> {
    return this.request<GitHubLabel>('POST', `/repos/${owner}/${repo}/labels`, { body: label });
  }

  async listIssues(
    owner: string,
    repo: string,
    options: {
      state?: 'open' | 'closed' | 'all';
      since?: string;
      sort?: 'created' | 'updated' | 'comments';
      direction?: 'asc' | 'desc';
      limit?: number;
    } = {}
  ): Promise<IssueInfo[]> {
    const perPage = 100;
    const limit = options.limit ?? 200;
    const results: IssueInfo[] = [];
    for (let page = 1; results.length < limit && page <= 10; page += 1) {
      const batch = await this.request<IssueInfo[]>('GET', `/repos/${owner}/${repo}/issues`, {
        query: {
          state: options.state ?? 'all',
          since: options.since,
          sort: options.sort ?? 'updated',
          direction: options.direction ?? 'desc',
          per_page: perPage,
          page
        }
      });
      if (!Array.isArray(batch) || batch.length === 0) break;
      results.push(...batch);
      if (batch.length < perPage) break;
    }
    return results.filter((issue) => !issue.pull_request).slice(0, limit);
  }

  async listPulls(
    owner: string,
    repo: string,
    options: { state?: 'open' | 'closed' | 'all'; limit?: number } = {}
  ): Promise<PullRequestInfo[]> {
    const perPage = 100;
    const limit = options.limit ?? 50;
    const results: PullRequestInfo[] = [];
    for (let page = 1; results.length < limit && page <= 5; page += 1) {
      const batch = await this.request<PullRequestInfo[]>('GET', `/repos/${owner}/${repo}/pulls`, {
        query: {
          state: options.state ?? 'all',
          sort: 'updated',
          direction: 'desc',
          per_page: perPage,
          page
        }
      });
      if (!Array.isArray(batch) || batch.length === 0) break;
      results.push(...batch);
      if (batch.length < perPage) break;
    }
    return results.slice(0, limit);
  }

  async getCheckRuns(
    owner: string,
    repo: string,
    ref: string
  ): Promise<{ total_count: number; check_runs: Array<Record<string, unknown>> }> {
    const raw = await this.request<Record<string, unknown>>(
      'GET',
      `/repos/${owner}/${repo}/commits/${encodeURIComponent(ref)}/check-runs`,
      { query: { per_page: 100 } }
    );
    const runs = Array.isArray(raw.check_runs) ? raw.check_runs : [];
    return { total_count: Number(raw.total_count ?? runs.length), check_runs: runs as Array<Record<string, unknown>> };
  }

  async createCheckRun(
    owner: string,
    repo: string,
    input: {
      name: string;
      head_sha: string;
      status: 'completed';
      conclusion: 'success' | 'failure' | 'neutral';
      completed_at: string;
      output: { title: string; summary: string; text?: string };
    }
  ): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>('POST', `/repos/${owner}/${repo}/check-runs`, {
      body: input
    });
  }

  async searchIssues(
    query: string,
    perPage = 10
  ): Promise<Array<Record<string, unknown>>> {
    const raw = await this.request<Record<string, unknown>>('GET', '/search/issues', {
      query: { q: query, per_page: perPage }
    });
    return Array.isArray(raw.items) ? (raw.items as Array<Record<string, unknown>>) : [];
  }

  async createIssue(
    owner: string,
    repo: string,
    input: { title: string; body: string }
  ): Promise<IssueInfo> {
    return this.request<IssueInfo>('POST', `/repos/${owner}/${repo}/issues`, { body: input });
  }

  async updateIssue(
    owner: string,
    repo: string,
    number: number,
    input: { title?: string; body?: string; state?: 'open' | 'closed' }
  ): Promise<IssueInfo> {
    return this.request<IssueInfo>('PATCH', `/repos/${owner}/${repo}/issues/${number}`, { body: input });
  }

  async getJson<T>(url: string): Promise<T> {
    const response = await this.fetchImpl(url, {
      headers: {
        Accept: 'application/json',
        'User-Agent': 'PRØTOCOL/1.0'
      }
    });
    if (!response.ok) throw new Error(`HTTP ${response.status} from ${url}`);
    return (await response.json()) as T;
  }
}

export function toExistingCheck(raw: Record<string, unknown>): ExistingCheck {
  const app = (raw.app ?? {}) as Record<string, unknown>;
  return {
    name: String(raw.name ?? app.slug ?? 'check'),
    status: String(raw.status ?? 'unknown'),
    conclusion: raw.conclusion === null || raw.conclusion === undefined ? null : String(raw.conclusion),
    ...(typeof raw.html_url === 'string' ? { url: raw.html_url } : {})
  };
}

export async function fetchLinkedIssue(
  client: GitHubClient,
  owner: string,
  repo: string,
  number: number
): Promise<LinkedIssue | null> {
  const raw = await client.request<Record<string, unknown> | null>(
    'GET',
    `/repos/${owner}/${repo}/issues/${number}`,
    { allow404: true }
  );
  if (!raw) return null;
  if (raw.pull_request) return null;
  const labels = Array.isArray(raw.labels)
    ? raw.labels
        .map((label) => (typeof label === 'string' ? label : String((label as Record<string, unknown>).name ?? '')))
        .filter((name) => name.length > 0)
    : [];
  return {
    number: Number(raw.number ?? number),
    title: String(raw.title ?? ''),
    body: String(raw.body ?? ''),
    state: String(raw.state ?? 'unknown'),
    labels,
    html_url: String(raw.html_url ?? '')
  };
}
