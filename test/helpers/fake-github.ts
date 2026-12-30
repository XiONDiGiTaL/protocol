import http from 'node:http';
import { createHash } from 'node:crypto';
import type { AddressInfo } from 'node:net';

export interface FakeContent {
  text: string;
}

export interface FakePullFile {
  filename: string;
  status: 'added' | 'modified' | 'removed' | 'renamed' | 'copied' | 'changed';
  patch?: string;
  previous_filename?: string;
  additions?: number;
  deletions?: number;
  changes?: number;
}

export interface FakePull {
  number: number;
  title: string;
  body?: string | null;
  state?: string;
  draft?: boolean;
  baseSha: string;
  baseRef?: string;
  baseRepo?: string | null;
  headSha: string;
  headRef?: string;
  headRepo?: string | null;
  user?: string;
  authorAssociation?: string;
  html_url?: string;
  created_at?: string;
  updated_at?: string;
  merged_at?: string | null;
  merged?: boolean;
  files: FakePullFile[];
}

export interface FakeGitHubOptions {
  owner?: string;
  repo?: string;
  mainSha?: string;
}

export interface FakeIssue {
  number: number;
  title: string;
  body?: string | null;
  state?: string;
  labels?: string[];
  created_at?: string;
  updated_at?: string;
  html_url?: string;
  user?: string;
  pull_request?: unknown;
}

interface FakeReviewComment {
  id: number;
  path: string;
  line: number;
  side: string;
  start_line?: number;
  start_side?: string;
  body: string;
  commit_id: string;
  user: Record<string, unknown>;
}

interface FakeReview {
  id: number;
  body: string;
  event: string;
  state: string;
  commit_id: string;
  user: Record<string, unknown>;
  performed_via_github_app?: Record<string, unknown>;
  submitted_at: string;
  html_url: string;
  comments: FakeReviewComment[];
}

interface FakeComment {
  id: number;
  body: string;
  user: Record<string, unknown>;
  performed_via_github_app?: Record<string, unknown>;
  created_at: string;
  html_url: string;
}

export interface FakeReaction {
  id: number;
  content: string;
  user: Record<string, unknown>;
  created_at: string;
}

const SUPPORTED_REACTION_CONTENTS = new Set(['+1', '-1', 'laugh', 'confused', 'heart', 'hooray', 'rocket', 'eyes']);

export interface RecordedRequest {
  method: string;
  path: string;
  query: Record<string, string>;
  body: unknown;
}

function base64(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64');
}

function sha(text: string): string {
  return createHash('sha1').update(text).digest('hex');
}

function paginate<T>(items: T[], query: Record<string, string>): T[] {
  const perPage = Number(query.per_page ?? '30');
  const page = Number(query.page ?? '1');
  return items.slice((page - 1) * perPage, page * perPage);
}

export class FakeGitHub {
  readonly owner: string;
  readonly repo: string;
  readonly token = 'test-github-token';
  readonly mainSha: string;
  bot = { login: 'github-actions[bot]', type: 'Bot' };
  app: Record<string, unknown> = { id: 15368, slug: 'github-actions', name: 'GitHub Actions' };

  repoInfo = { default_branch: 'main', private: false };
  refs!: Map<string, string>;
  contents = new Map<string, string>();
  externalContents = new Map<string, string>();
  externalRepoStatus = new Map<string, number>();
  routeFailures = new Map<string, number>();
  onRequest?: (request: RecordedRequest) => void | Promise<void>;
  pulls = new Map<number, FakePull>();
  pullCommits = new Map<number, Array<{ sha: string; commit: { message: string } }>>();
  reviews = new Map<number, FakeReview[]>();
  reviewComments = new Map<number, FakeReviewComment[]>();
  issueComments = new Map<number, FakeComment[]>();
  reactions = new Map<string, FakeReaction[]>();
  issues = new Map<number, FakeIssue>();
  labels = new Map<string, { name: string; description: string | null; color: string }>();
  checkRuns = new Map<string, Array<Record<string, unknown>>>();
  commits: Array<{ sha: string; commit: { message: string } }> = [];
  requestLog: RecordedRequest[] = [];
  rejectReviewEvents = new Set<string>();
  failCheckRunsStatus: number | null = null;
  failReactionsStatus: number | null = null;
  nextId = 1000;
  nextIssueNumber = 100;
  server!: http.Server;
  baseUrl = '';

  constructor(options: FakeGitHubOptions = {}) {
    this.owner = options.owner ?? 'XiONDiGiTaL';
    this.repo = options.repo ?? 'protocol';
    this.mainSha = options.mainSha ?? '1111111111111111111111111111111111111111';
    this.refs = new Map([['main', this.mainSha]]);
    this.labels.set('triage', { name: 'triage', description: 'Needs triage', color: 'ededed' });
  }

  private isTargetRepository(fullName: string): boolean {
    return fullName.toLowerCase() === `${this.owner}/${this.repo}`.toLowerCase();
  }

  setContent(ref: string, filePath: string, text: string, repoFullName?: string): void {
    if (repoFullName && !this.isTargetRepository(repoFullName)) {
      this.externalContents.set(`${repoFullName.toLowerCase()}:${ref}:${filePath}`, text);
      return;
    }
    this.contents.set(`${ref}:${filePath}`, text);
  }

  setExternalRepoStatus(repoFullName: string, status: number): void {
    this.externalRepoStatus.set(repoFullName.toLowerCase(), status);
  }

  failRoute(method: string, path: string, status: number): void {
    this.routeFailures.set(`${method.toUpperCase()} ${path}`, status);
  }

  getContent(ref: string, filePath: string): string | undefined {
    const resolved = this.refs.get(ref) ?? ref;
    return this.contents.get(`${resolved}:${filePath}`) ?? this.contents.get(`${ref}:${filePath}`);
  }

  seedDefaultConfig(yaml: string): void {
    this.setContent(this.mainSha, '.github/protocol.yml', yaml);
  }

  addLabel(name: string, description = '', color = '1f6feb'): void {
    this.labels.set(name.toLowerCase(), { name, description, color });
  }

  addPull(pull: FakePull): void {
    this.pulls.set(pull.number, pull);
    this.pullCommits.set(pull.number, [
      { sha: pull.headSha, commit: { message: `Commit for PR #${pull.number}` } }
    ]);
    if (!this.reviews.has(pull.number)) this.reviews.set(pull.number, []);
    if (!this.reviewComments.has(pull.number)) this.reviewComments.set(pull.number, []);
  }

  addPullReview(
    prNumber: number,
    review: Partial<FakeReview> & { body: string; event?: string }
  ): FakeReview {
    this.nextId += 1;
    const event = review.event ?? 'COMMENT';
    const state =
      event === 'APPROVE' || event === 'APPROVED'
        ? 'APPROVED'
        : event === 'REQUEST_CHANGES' || event === 'CHANGES_REQUESTED'
          ? 'CHANGES_REQUESTED'
          : 'COMMENTED';
    const stored: FakeReview = {
      id: this.nextId,
      body: review.body,
      event,
      state,
      commit_id: review.commit_id ?? '',
      user: review.user ?? this.bot,
      ...(review.performed_via_github_app ? { performed_via_github_app: review.performed_via_github_app } : {}),
      submitted_at: review.submitted_at ?? new Date().toISOString(),
      html_url: review.html_url ?? `https://github.com/${this.owner}/${this.repo}/pull/${prNumber}#pullrequestreview-${this.nextId}`,
      comments: review.comments ?? []
    };
    const list = this.reviews.get(prNumber) ?? [];
    list.push(stored);
    this.reviews.set(prNumber, list);
    return stored;
  }

  addIssue(issue: FakeIssue): void {
    this.issues.set(issue.number, {
      ...issue,
      state: issue.state ?? 'open',
      labels: issue.labels ?? [],
      created_at: issue.created_at ?? new Date().toISOString(),
      updated_at: issue.updated_at ?? issue.created_at ?? new Date().toISOString(),
      html_url: issue.html_url ?? `https://github.com/${this.owner}/${this.repo}/issues/${issue.number}`,
      user: issue.user ?? undefined
    });
  }

  addIssueComment(
    issueNumber: number,
    body: string,
    user: Record<string, unknown> = this.bot,
    performedViaGitHubApp?: Record<string, unknown>
  ): FakeComment {
    this.nextId += 1;
    const comment: FakeComment = {
      id: this.nextId,
      body,
      user,
      ...(performedViaGitHubApp ? { performed_via_github_app: performedViaGitHubApp } : {}),
      created_at: new Date().toISOString(),
      html_url: `https://github.com/${this.owner}/${this.repo}/issues/${issueNumber}#issuecomment-${this.nextId}`
    };
    const list = this.issueComments.get(issueNumber) ?? [];
    list.push(comment);
    this.issueComments.set(issueNumber, list);
    return comment;
  }

  addCommit(sha: string, message: string): void {
    this.commits.push({ sha, commit: { message } });
  }

  addCheckRun(sha: string, check: Record<string, unknown>): void {
    const list = this.checkRuns.get(sha) ?? [];
    this.nextId += 1;
    list.push({ id: this.nextId, app: { slug: 'ci' }, ...check });
    this.checkRuns.set(sha, list);
  }

  addIssueCommentReaction(
    commentId: number,
    content: string,
    user: Record<string, unknown> = { login: 'maintainer', type: 'User' }
  ): FakeReaction {
    return this.seedReaction(`issue-comment:${commentId}`, content, user);
  }

  addIssueReaction(
    issueNumber: number,
    content: string,
    user: Record<string, unknown> = { login: 'maintainer', type: 'User' }
  ): FakeReaction {
    return this.seedReaction(`issue:${issueNumber}`, content, user);
  }

  issueCommentReactions(commentId: number): FakeReaction[] {
    return this.reactions.get(`issue-comment:${commentId}`) ?? [];
  }

  issueReactions(issueNumber: number): FakeReaction[] {
    return this.reactions.get(`issue:${issueNumber}`) ?? [];
  }

  private seedReaction(key: string, content: string, user: Record<string, unknown>): FakeReaction {
    this.nextId += 1;
    const reaction: FakeReaction = {
      id: this.nextId,
      content,
      user,
      created_at: new Date().toISOString()
    };
    const list = this.reactions.get(key) ?? [];
    list.push(reaction);
    this.reactions.set(key, list);
    return reaction;
  }

  private findIssueComment(commentId: number): FakeComment | undefined {
    for (const list of this.issueComments.values()) {
      const found = list.find((comment) => comment.id === commentId);
      if (found) return found;
    }
    return undefined;
  }

  private handleReactions(
    method: string,
    res: http.ServerResponse,
    key: string,
    reactionIdRaw: string | undefined,
    body: unknown,
    query: Record<string, string>,
    targetExists: boolean
  ): void {
    if (this.failReactionsStatus !== null) {
      return this.send(res, this.failReactionsStatus, { message: 'Reaction service unavailable' });
    }
    if (!targetExists) return this.send(res, 404, { message: 'Not Found' });
    const list = this.reactions.get(key) ?? [];
    if (method === 'GET' && reactionIdRaw === undefined) {
      return this.send(res, 200, paginate(list, query));
    }
    if (method === 'POST' && reactionIdRaw === undefined) {
      const input = (body ?? {}) as Record<string, unknown>;
      const content = typeof input.content === 'string' ? input.content : '';
      if (!SUPPORTED_REACTION_CONTENTS.has(content)) {
        return this.send(res, 422, { message: 'Validation Failed' });
      }
      const existing = list.find(
        (reaction) =>
          reaction.content === content &&
          String((reaction.user as Record<string, unknown>).login ?? '') === this.bot.login
      );
      if (existing) return this.send(res, 200, existing);
      const reaction = this.seedReaction(key, content, this.bot);
      return this.send(res, 201, reaction);
    }
    if (method === 'DELETE' && reactionIdRaw !== undefined) {
      const reactionId = Number(reactionIdRaw);
      const index = list.findIndex((reaction) => reaction.id === reactionId);
      if (index < 0) return this.send(res, 404, { message: 'Not Found' });
      const reaction = list[index]!;
      if (String((reaction.user as Record<string, unknown>).login ?? '') !== this.bot.login) {
        return this.send(res, 403, { message: 'Only the reaction author can remove this reaction' });
      }
      list.splice(index, 1);
      this.reactions.set(key, list);
      return this.send(res, 204, undefined);
    }
    return this.send(res, 405, { message: 'Method Not Allowed' });
  }

  issueLabels(number: number): string[] {
    return (this.issues.get(number)?.labels ?? []).map((label) => label);
  }

  start(): Promise<string> {
    return new Promise((resolve) => {
      this.server = http.createServer((req, res) => {
        void this.handle(req, res);
      });
      this.server.listen(0, '127.0.0.1', () => {
        const address = this.server.address() as AddressInfo;
        this.baseUrl = `http://127.0.0.1:${address.port}`;
        resolve(this.baseUrl);
      });
    });
  }

  close(): Promise<void> {
    return new Promise((resolve, reject) => {
      if (!this.server) return resolve();
      this.server.close((error) => (error ? reject(error) : resolve()));
    });
  }

  private send(res: http.ServerResponse, status: number, data: unknown, headers: Record<string, string> = {}): void {
    res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
    res.end(data === undefined ? '' : JSON.stringify(data));
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const method = req.method ?? 'GET';
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const query = Object.fromEntries(url.searchParams.entries());
    let rawBody = '';
    for await (const chunk of req) rawBody += chunk;
    let body: unknown = undefined;
    if (rawBody) {
      try {
        body = JSON.parse(rawBody);
      } catch {
        body = rawBody;
      }
    }
    const path = decodeURIComponent(url.pathname);
    const recorded: RecordedRequest = { method, path, query, body };
    this.requestLog.push(recorded);
    if (this.onRequest) await this.onRequest(recorded);

    const auth = req.headers.authorization;
    if (path !== '/health' && auth !== `Bearer ${this.token}`) {
      return this.send(res, 401, { message: 'Bad credentials' });
    }
    const routeFailure = this.routeFailures.get(`${method} ${path}`);
    if (routeFailure !== undefined) {
      return this.send(res, routeFailure, {
        message: routeFailure === 403 ? 'Resource not accessible by integration' : 'Injected API failure'
      });
    }

        try {
      const genericRepoMatch = path.match(/^\/repos\/([^/]+)\/([^/]+)\/(.*)$/);
      if (genericRepoMatch) {
        const fullName = `${genericRepoMatch[1]}/${genericRepoMatch[2]}`;
        const rest = genericRepoMatch[3] ?? '';
        if (!this.isTargetRepository(fullName)) {
          if (method === 'GET' && rest.startsWith('contents/')) {
            const configuredStatus = this.externalRepoStatus.get(fullName.toLowerCase());
            if (configuredStatus !== undefined) {
              return this.send(res, configuredStatus, {
                message: configuredStatus === 403 ? 'Resource not accessible by integration' : 'Not Found'
              });
            }
            const filePath = rest.slice('contents/'.length);
            const ref = query.ref ?? '';
            const text = this.externalContents.get(`${fullName.toLowerCase()}:${ref}:${filePath}`);
            if (text === undefined) return this.send(res, 404, { message: 'Not Found' });
            return this.send(res, 200, {
              type: 'file',
              encoding: 'base64',
              content: base64(text),
              size: Buffer.byteLength(text),
              sha: sha(text),
              path: filePath
            });
          }
          return this.send(res, 404, { message: `No fake route for external repository ${method} ${path}` });
        }
      }
      const reposPrefix = `/repos/${this.owner}/${this.repo}`;
      if (method === 'GET' && path === '/user') {
        return this.send(res, 200, this.bot);

      }
      if (method === 'GET' && path === reposPrefix) {
        return this.send(res, 200, this.repoInfo);
      }
      if (method === 'GET' && path.startsWith(`${reposPrefix}/git/ref/heads/`)) {
        const branch = path.slice(`${reposPrefix}/git/ref/heads/`.length);
        const ref = this.refs.get(branch);
        if (!ref) return this.send(res, 404, { message: 'Not Found' });
        return this.send(res, 200, { ref: `refs/heads/${branch}`, object: { sha: ref, type: 'commit' } });
      }
      if (method === 'GET' && path.startsWith(`${reposPrefix}/git/trees/`)) {
        const ref = path.slice(`${reposPrefix}/git/trees/`.length);
        const resolved = this.refs.get(ref) ?? ref;
        const entries = [...this.contents.entries()]
          .filter(([key]) => key.startsWith(`${resolved}:`))
          .map(([key, text]) => {
            const entryPath = key.slice(resolved.length + 1);
            return { path: entryPath, type: 'blob', size: Buffer.byteLength(text) };
          });
        return this.send(res, 200, { sha: resolved, tree: entries, truncated: false });
      }
      if (method === 'GET' && path.startsWith(`${reposPrefix}/contents/`)) {
        const filePath = path.slice(`${reposPrefix}/contents/`.length);
        const ref = query.ref ?? this.repoInfo.default_branch;
        const text = this.getContent(ref, filePath);
        if (text === undefined) return this.send(res, 404, { message: 'Not Found' });
        return this.send(res, 200, {
          type: 'file',
          encoding: 'base64',
          content: base64(text),
          size: Buffer.byteLength(text),
          sha: sha(text),
          path: filePath
        });
      }
      if (method === 'GET' && path === `${reposPrefix}/labels`) {
        return this.send(res, 200, paginate([...this.labels.values()], query));
      }
      if (method === 'POST' && path === `${reposPrefix}/labels`) {
        const input = (body ?? {}) as Record<string, unknown>;
        const name = String(input.name ?? '');
        if (!name) return this.send(res, 422, { message: 'Validation Failed' });
        if (this.labels.has(name.toLowerCase())) return this.send(res, 422, { message: 'already_exists' });
        const label = {
          name,
          description: typeof input.description === 'string' ? input.description : null,
          color: typeof input.color === 'string' ? input.color : '1f6feb'
        };
        this.labels.set(name.toLowerCase(), label);
        return this.send(res, 201, label);
      }

      // Issues collection
      if (method === 'GET' && path === `${reposPrefix}/issues`) {
        const since = query.since ? Date.parse(query.since) : null;
        const all: Array<Record<string, unknown>> = [...this.issues.values()]
          .filter((issue) => {
            if (since === null) return true;
            const updated = Date.parse(issue.updated_at ?? '');
            return !Number.isFinite(updated) || updated >= since;
          })
          .map((issue) => this.issueResponse(issue));
        for (const pull of this.pulls.values()) {
          all.push({
            number: pull.number,
            title: pull.title,
            body: pull.body ?? '',
            state: pull.state ?? 'open',
            labels: [],
            created_at: pull.created_at ?? new Date().toISOString(),
            updated_at: pull.updated_at ?? new Date().toISOString(),
            html_url: pull.html_url ?? `https://github.com/${this.owner}/${this.repo}/pull/${pull.number}`,
            user: { login: pull.user ?? 'contributor' },
            pull_request: { url: `https://api.github.com/repos/${this.owner}/${this.repo}/pulls/${pull.number}` }
          });
        }
        return this.send(res, 200, paginate(all, query));
      }
      if (method === 'POST' && path === `${reposPrefix}/issues`) {
        const input = (body ?? {}) as Record<string, unknown>;
        this.nextIssueNumber += 1;
        const issue: FakeIssue = {
          number: this.nextIssueNumber,
          title: String(input.title ?? ''),
          body: typeof input.body === 'string' ? input.body : '',
          labels: [],
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
          html_url: `https://github.com/${this.owner}/${this.repo}/issues/${this.nextIssueNumber}`
        };
        this.addIssue(issue);
        return this.send(res, 201, this.issueResponse(issue));
      }
      const issueMatch = path.match(new RegExp(`^${escapeRegExp(reposPrefix)}/issues/(\\d+)$`));
      if (issueMatch) {
        const number = Number(issueMatch[1]);
        const issue = this.issues.get(number);
        if (!issue) return this.send(res, 404, { message: 'Not Found' });
        if (method === 'GET') return this.send(res, 200, this.issueResponse(issue));
        if (method === 'PATCH') {
          const input = (body ?? {}) as Record<string, unknown>;
          if (typeof input.title === 'string') issue.title = input.title;
          if (typeof input.body === 'string') issue.body = input.body;
          if (input.state === 'open' || input.state === 'closed') issue.state = input.state;
          issue.updated_at = new Date().toISOString();
          return this.send(res, 200, this.issueResponse(issue));
        }
      }
      const issueCommentIdMatch = path.match(new RegExp(`^${escapeRegExp(reposPrefix)}/issues/comments/(\\d+)$`));
      if (issueCommentIdMatch && method === 'PATCH') {
        const comment = this.findIssueComment(Number(issueCommentIdMatch[1]));
        if (!comment) return this.send(res, 404, { message: 'Not Found' });
        const input = (body ?? {}) as Record<string, unknown>;
        if (typeof input.body === 'string') comment.body = input.body;
        return this.send(res, 200, comment);
      }
      const issueCommentReactionsMatch = path.match(
        new RegExp(`^${escapeRegExp(reposPrefix)}/issues/comments/(\\d+)/reactions(?:/(\\d+))?$`)
      );
      if (issueCommentReactionsMatch) {
        const commentId = Number(issueCommentReactionsMatch[1]);
        return this.handleReactions(
          method,
          res,
          `issue-comment:${commentId}`,
          issueCommentReactionsMatch[2],
          body,
          query,
          Boolean(this.findIssueComment(commentId))
        );
      }
      const issueReactionsMatch = path.match(
        new RegExp(`^${escapeRegExp(reposPrefix)}/issues/(\\d+)/reactions(?:/(\\d+))?$`)
      );
      if (issueReactionsMatch) {
        const issueNumber = Number(issueReactionsMatch[1]);
        return this.handleReactions(
          method,
          res,
          `issue:${issueNumber}`,
          issueReactionsMatch[2],
          body,
          query,
          this.issues.has(issueNumber) || this.pulls.has(issueNumber)
        );
      }
      const issueCommentsMatch = path.match(new RegExp(`^${escapeRegExp(reposPrefix)}/issues/(\\d+)/comments$`));
      if (issueCommentsMatch) {
        const number = Number(issueCommentsMatch[1]);
        if (method === 'GET') {
          return this.send(res, 200, paginate(this.issueComments.get(number) ?? [], query));
        }
        if (method === 'POST') {
          if (!this.issues.has(number) && !this.pulls.has(number)) return this.send(res, 404, { message: 'Not Found' });
          const input = (body ?? {}) as Record<string, unknown>;
          const comment = this.addIssueComment(number, String(input.body ?? ''), this.bot, this.app);
          return this.send(res, 201, comment);
        }
      }
      const addLabelsMatch = path.match(new RegExp(`^${escapeRegExp(reposPrefix)}/issues/(\\d+)/labels$`));
      if (addLabelsMatch && method === 'POST') {
        const number = Number(addLabelsMatch[1]);
        const issue = this.issues.get(number);
        if (!issue) return this.send(res, 404, { message: 'Not Found' });
        const input = (body ?? {}) as Record<string, unknown>;
        const requested = Array.isArray(input.labels) ? input.labels.map(String) : [];
        const current = new Set((issue.labels ?? []).map((label) => label.toLowerCase()));
        for (const name of requested) {
          const canonical = this.labels.get(name.toLowerCase())?.name ?? name;
          if (!current.has(canonical.toLowerCase())) {
            issue.labels = [...(issue.labels ?? []), canonical];
            current.add(canonical.toLowerCase());
          }
        }
        return this.send(res, 200, this.issueResponse(issue).labels);
      }

      // Pulls collection
      if (method === 'GET' && path === `${reposPrefix}/pulls`) {
        const all = [...this.pulls.values()].map((pull) => this.pullResponse(pull));
        return this.send(res, 200, paginate(all, query));
      }
      const pullMatch = path.match(new RegExp(`^${escapeRegExp(reposPrefix)}/pulls/(\\d+)$`));
      if (pullMatch && method === 'GET') {
        const pull = this.pulls.get(Number(pullMatch[1]));
        if (!pull) return this.send(res, 404, { message: 'Not Found' });
        return this.send(res, 200, this.pullResponse(pull));
      }
      const pullFilesMatch = path.match(new RegExp(`^${escapeRegExp(reposPrefix)}/pulls/(\\d+)/files$`));
      if (pullFilesMatch && method === 'GET') {
        const pull = this.pulls.get(Number(pullFilesMatch[1]));
        if (!pull) return this.send(res, 404, { message: 'Not Found' });
        const files = pull.files.map((file) => ({
          filename: file.filename,
          ...(file.previous_filename ? { previous_filename: file.previous_filename } : {}),
          status: file.status,
          additions: file.additions ?? 0,
          deletions: file.deletions ?? 0,
          changes: file.changes ?? 1,
          ...(file.patch !== undefined ? { patch: file.patch } : {})
        }));
        return this.send(res, 200, paginate(files, query));
      }
      const pullCommitsMatch = path.match(new RegExp(`^${escapeRegExp(reposPrefix)}/pulls/(\\d+)/commits$`));
      if (pullCommitsMatch && method === 'GET') {
        return this.send(res, 200, paginate(this.pullCommits.get(Number(pullCommitsMatch[1])) ?? [], query));
      }
      const pullReviewsMatch = path.match(new RegExp(`^${escapeRegExp(reposPrefix)}/pulls/(\\d+)/reviews$`));
      if (pullReviewsMatch) {
        const number = Number(pullReviewsMatch[1]);
        if (method === 'GET') {
          return this.send(res, 200, paginate((this.reviews.get(number) ?? []).map((review) => ({
            id: review.id,
            body: review.body,
            state: review.state,
            user: review.user,
            ...(review.performed_via_github_app ? { performed_via_github_app: review.performed_via_github_app } : {}),
            submitted_at: review.submitted_at,
            commit_id: review.commit_id,
            html_url: review.html_url
          })), query));
        }
        if (method === 'POST') {
          const input = (body ?? {}) as Record<string, unknown>;
          const event = String(input.event ?? 'COMMENT').toUpperCase();
          if (this.rejectReviewEvents.has(event)) {
            return this.send(res, 422, { message: `Review event ${event} is not permitted for this token` });
          }
          const comments: FakeReviewComment[] = [];
          if (Array.isArray(input.comments)) {
            for (const raw of input.comments) {
              if (!raw || typeof raw !== 'object') continue;
              const item = raw as Record<string, unknown>;
              this.nextId += 1;
              comments.push({
                id: this.nextId,
                path: String(item.path ?? ''),
                line: Number(item.line ?? 0),
                side: String(item.side ?? 'RIGHT'),
                ...(item.start_line !== undefined ? { start_line: Number(item.start_line) } : {}),
                ...(item.start_side !== undefined ? { start_side: String(item.start_side) } : {}),
                body: String(item.body ?? ''),
                commit_id: String(input.commit_id ?? ''),
                user: this.bot
              });
            }
          }
          const stored = this.addPullReview(number, {
            body: String(input.body ?? ''),
            event,
            commit_id: String(input.commit_id ?? ''),
            comments
          });
          const list = this.reviewComments.get(number) ?? [];
          list.push(...comments);
          this.reviewComments.set(number, list);
          return this.send(res, 200, {
            id: stored.id,
            html_url: stored.html_url,
            state: stored.state
          });
        }
      }
      const pullCommentsMatch = path.match(new RegExp(`^${escapeRegExp(reposPrefix)}/pulls/(\\d+)/comments$`));
      if (pullCommentsMatch && method === 'GET') {
        return this.send(res, 200, paginate(this.reviewComments.get(Number(pullCommentsMatch[1])) ?? [], query));
      }

      // Commits collection
      if (method === 'GET' && path === `${reposPrefix}/commits`) {
        return this.send(res, 200, paginate(this.commits, query));
      }

      // Check runs
      const checkRunsGetMatch = path.match(new RegExp(`^${escapeRegExp(reposPrefix)}/commits/([^/]+)/check-runs$`));
      if (checkRunsGetMatch && method === 'GET') {
        const ref = checkRunsGetMatch[1] ?? '';
        const runs = this.checkRuns.get(ref) ?? [];
        return this.send(res, 200, { total_count: runs.length, check_runs: paginate(runs, query) });
      }
      if (method === 'POST' && path === `${reposPrefix}/check-runs`) {
        if (this.failCheckRunsStatus !== null) {
          return this.send(res, this.failCheckRunsStatus, { message: 'Checks write permission required' });
        }
        const input = (body ?? {}) as Record<string, unknown>;
        const headSha = String(input.head_sha ?? '');
        this.nextId += 1;
        const created = { id: this.nextId, ...input, html_url: `https://github.com/${this.owner}/${this.repo}/runs/${this.nextId}`, app: this.app };
        const list = this.checkRuns.get(headSha) ?? [];
        list.push(created);
        this.checkRuns.set(headSha, list);
        return this.send(res, 201, created);
      }

      if (method === 'GET' && path === '/search/issues') {
        const q = String(query.q ?? '');
        const items = [...this.issues.values()]
          .filter((issue) => {
            if (q.includes('Repository Intelligence') && issue.title !== '[PRØTOCOL] Repository Intelligence') return false;
            return true;
          })
          .map((issue) => this.issueResponse(issue));
        return this.send(res, 200, { total_count: items.length, items: paginate(items, query) });
      }

      return this.send(res, 404, { message: `No fake route for ${method} ${path}` });
    } catch (error) {
      return this.send(res, 500, { message: error instanceof Error ? error.message : String(error) });
    }
  }

  private issueResponse(issue: FakeIssue): Record<string, unknown> {
    return {
      number: issue.number,
      title: issue.title,
      body: issue.body ?? '',
      state: issue.state ?? 'open',
      labels: (issue.labels ?? []).map((name) => {
        const label = this.labels.get(String(name).toLowerCase());
        return { name: label?.name ?? name, description: label?.description ?? null, color: label?.color ?? 'ededed' };
      }),
      created_at: issue.created_at ?? new Date().toISOString(),
      updated_at: issue.updated_at ?? issue.created_at ?? new Date().toISOString(),
      html_url: issue.html_url ?? `https://github.com/${this.owner}/${this.repo}/issues/${issue.number}`,
      user: { login: issue.user ?? 'reporter' },
      ...(issue.pull_request ? { pull_request: issue.pull_request } : {})
    };
  }

  private pullResponse(pull: FakePull): Record<string, unknown> {
    const baseFullName = pull.baseRepo ?? `${this.owner}/${this.repo}`;
    const headFullName =
      pull.headRepo === null ? null : (pull.headRepo ?? `${this.owner}/${this.repo}`);
    const repoRef = (fullName: string, id: number) => {
      const [repoOwner] = fullName.split('/');
      return { full_name: fullName, owner: { login: repoOwner ?? '' }, id };
    };
    return {
      number: pull.number,
      title: pull.title,
      body: pull.body ?? '',
      state: pull.state ?? 'open',
      draft: pull.draft ?? false,
      user: { login: pull.user ?? 'contributor' },
      author_association: pull.authorAssociation ?? 'FIRST_TIME_CONTRIBUTOR',
      base: {
        ref: pull.baseRef ?? 'main',
        sha: pull.baseSha,
        repo: baseFullName ? repoRef(baseFullName, 1) : null
      },
      head: {
        ref: pull.headRef ?? `feature/pr-${pull.number}`,
        sha: pull.headSha,
        repo: headFullName ? repoRef(headFullName, 2) : null
      },
      html_url: pull.html_url ?? `https://github.com/${this.owner}/${this.repo}/pull/${pull.number}`,
      changed_files: pull.files.length,
      additions: pull.files.reduce((sum, file) => sum + (file.additions ?? 0), 0),
      deletions: pull.files.reduce((sum, file) => sum + (file.deletions ?? 0), 0),
      labels: [],
      merged: Boolean(pull.merged ?? pull.merged_at),
      merged_at: pull.merged_at ?? null,
      updated_at: pull.updated_at ?? pull.created_at ?? new Date().toISOString(),
      created_at: pull.created_at ?? new Date().toISOString()
    };
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export async function startFakeGitHub(
  seed?: (gh: FakeGitHub) => void,
  options: FakeGitHubOptions = {}
): Promise<{ gh: FakeGitHub; baseUrl: string; close: () => Promise<void> }> {
  const gh = new FakeGitHub(options);
  if (seed) seed(gh);
  const baseUrl = await gh.start();
  return { gh, baseUrl, close: () => gh.close() };
}
