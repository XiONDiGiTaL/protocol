import http from 'node:http';
import type { AddressInfo } from 'node:net';

export interface MockFile {
  filename: string;
  status: 'added' | 'modified' | 'removed' | 'renamed' | 'copied' | 'changed';
  patch?: string;
  previous_filename?: string;
  additions?: number;
  deletions?: number;
  changes?: number;
}

export interface MockCommit {
  message: string;
  parents: string[];
  files: MockFile[];
}

export interface MockCompare {
  status?: 'ahead' | 'behind' | 'diverged' | 'identical';
  ahead_by?: number;
  behind_by?: number;
  total_commits?: number;
  commits: Array<{ sha: string; message: string }>;
  files: MockFile[];
}

export interface MockRequest {
  method: string;
  path: string;
  query: Record<string, string>;
  body: unknown;
}

export class PushMockServer {
  readonly owner = 'XiONDiGiTaL';
  readonly repo = 'protocol';
  readonly token = 'test-github-token';
  app: Record<string, unknown> = { id: 6325744, slug: 'protocol-reviews', name: 'PRØTOCOL Reviews' };
  files = new Map<string, string>();
  compares = new Map<string, MockCompare>();
  commits = new Map<string, MockCommit>();
  checkRuns = new Map<string, Array<Record<string, unknown>>>();
  requests: MockRequest[] = [];
  aiFindings: Array<Record<string, unknown>> = [];
  aiSummary = 'AI found no confirmed defects.';
  aiStatus = 200;
  aiPrompts: unknown[] = [];
  osvVulns: Array<Record<string, unknown>> = [];
  checkRunWriteStatus: number | null = null;
  nextId = 5000;
  server!: http.Server;
  baseUrl = '';

  addFile(ref: string, filePath: string, content: string): void {
    this.files.set(`${ref}:${filePath}`, content);
  }

  setConfig(ref: string, yaml: string): void {
    this.addFile(ref, '.github/protocol.yml', yaml);
  }

  addCompare(base: string, head: string, fixture: MockCompare): void {
    this.compares.set(`${base}...${head}`, fixture);
  }

  addCommit(sha: string, commit: MockCommit): void {
    this.commits.set(sha, commit);
  }

  seedContent(ref: string, files: MockFile[], contents: Record<string, string>): void {
    for (const file of files) {
      if (file.status === 'removed') continue;
      const content = contents[file.filename];
      if (content !== undefined) this.addFile(ref, file.filename, content);
    }
  }

  runsFor(sha: string): Array<Record<string, unknown>> {
    return this.checkRuns.get(sha) ?? [];
  }

  pushRunsFor(sha: string): Array<Record<string, unknown>> {
    return this.runsFor(sha).filter((run) => run.name === 'PRØTOCOL / Push Analysis');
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

  private send(res: http.ServerResponse, status: number, data: unknown): void {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(data));
  }

  private page<T>(items: T[], query: Record<string, string>): T[] {
    const perPage = Number(query.per_page ?? '30');
    const page = Number(query.page ?? '1');
    return items.slice((page - 1) * perPage, page * perPage);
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
    let path = url.pathname;
    try {
      path = decodeURIComponent(url.pathname);
    } catch {
      // Keep the raw path when decoding fails.
    }
    this.requests.push({ method, path, query, body });
    const prefix = `/repos/${this.owner}/${this.repo}`;

    if (method === 'GET' && path.startsWith(`${prefix}/contents/`)) {
      const filePath = path.slice(`${prefix}/contents/`.length);
      const ref = query.ref ?? '';
      const content = this.files.get(`${ref}:${filePath}`);
      if (content === undefined) return this.send(res, 404, { message: 'Not Found' });
      return this.send(res, 200, {
        type: 'file',
        encoding: 'base64',
        content: Buffer.from(content, 'utf8').toString('base64'),
        size: Buffer.byteLength(content),
        sha: 'file-sha',
        path: filePath
      });
    }

    const checkRunsList = path.match(new RegExp(`^${this.escape(prefix)}/commits/([^/]+)/check-runs$`));
    if (method === 'GET' && checkRunsList?.[1]) {
      const runs = this.checkRuns.get(checkRunsList[1]) ?? [];
      return this.send(res, 200, { total_count: runs.length, check_runs: this.page(runs, query) });
    }

    if (method === 'POST' && path === `${prefix}/check-runs`) {
      if (this.checkRunWriteStatus !== null) {
        return this.send(res, this.checkRunWriteStatus, { message: 'Checks write permission required' });
      }
      const input = (body ?? {}) as Record<string, unknown>;
      const headSha = String(input.head_sha ?? '');
      this.nextId += 1;
      const created = {
        id: this.nextId,
        ...input,
        html_url: `https://github.com/${this.owner}/${this.repo}/runs/${this.nextId}`,
        app: this.app
      };
      const list = this.checkRuns.get(headSha) ?? [];
      list.push(created);
      this.checkRuns.set(headSha, list);
      return this.send(res, 201, created);
    }

    const checkRunPatch = path.match(new RegExp(`^${this.escape(prefix)}/check-runs/(\\d+)$`));
    if (method === 'PATCH' && checkRunPatch?.[1]) {
      if (this.checkRunWriteStatus !== null) {
        return this.send(res, this.checkRunWriteStatus, { message: 'Checks write permission required' });
      }
      const id = Number(checkRunPatch[1]);
      for (const runs of this.checkRuns.values()) {
        const index = runs.findIndex((run) => run.id === id);
        if (index < 0) continue;
        const current = runs[index]!;
        const input = (body ?? {}) as Record<string, unknown>;
        const currentOutput = current.output && typeof current.output === 'object' ? (current.output as Record<string, unknown>) : {};
        const inputOutput = input.output && typeof input.output === 'object' ? (input.output as Record<string, unknown>) : {};
        const updated = {
          ...current,
          ...input,
          output: { ...currentOutput, ...inputOutput }
        };
        runs[index] = updated;
        return this.send(res, 200, updated);
      }
      return this.send(res, 404, { message: 'Not Found' });
    }

    const compareMatch = path.match(new RegExp(`^${this.escape(prefix)}/compare/([^/]+)$`));
    if (method === 'GET' && compareMatch?.[1]) {
      const fixture = this.compares.get(compareMatch[1]);
      if (!fixture) return this.send(res, 404, { message: 'Not Found' });
      const page = Number(query.page ?? '1');
      const commits = this.page(fixture.commits, query);
      const files = page === 1 ? fixture.files : [];
      return this.send(res, 200, {
        status: fixture.status ?? 'ahead',
        ahead_by: fixture.ahead_by ?? fixture.commits.length,
        behind_by: fixture.behind_by ?? 0,
        total_commits: fixture.total_commits ?? fixture.commits.length,
        commits: commits.map((commit) => ({ sha: commit.sha, commit: { message: commit.message } })),
        files: files.map((file) => ({
          filename: file.filename,
          ...(file.previous_filename ? { previous_filename: file.previous_filename } : {}),
          status: file.status,
          additions: file.additions ?? 0,
          deletions: file.deletions ?? 0,
          changes: file.changes ?? 1,
          ...(file.patch !== undefined ? { patch: file.patch } : {})
        }))
      });
    }

    const commitMatch = path.match(new RegExp(`^${this.escape(prefix)}/commits/([^/]+)$`));
    if (method === 'GET' && commitMatch?.[1]) {
      const fixture = this.commits.get(commitMatch[1]);
      if (!fixture) return this.send(res, 404, { message: 'Not Found' });
      return this.send(res, 200, {
        sha: commitMatch[1],
        commit: { message: fixture.message },
        parents: fixture.parents.map((sha) => ({ sha })),
        files: this.page(fixture.files, query).map((file) => ({
          filename: file.filename,
          ...(file.previous_filename ? { previous_filename: file.previous_filename } : {}),
          status: file.status,
          additions: file.additions ?? 0,
          deletions: file.deletions ?? 0,
          changes: file.changes ?? 1,
          ...(file.patch !== undefined ? { patch: file.patch } : {})
        }))
      });
    }

    const treeMatch = path.match(new RegExp(`^${this.escape(prefix)}/git/trees/([^/]+)$`));
    if (method === 'GET' && treeMatch?.[1]) {
      const ref = treeMatch[1];
      const entries = [...this.files.entries()]
        .filter(([key]) => key.startsWith(`${ref}:`))
        .map(([key, content]) => ({ path: key.slice(ref.length + 1), type: 'blob', size: Buffer.byteLength(content) }));
      return this.send(res, 200, { sha: ref, tree: entries, truncated: false });
    }

    if (method === 'POST' && path === '/ai/chat/completions') {
      this.aiPrompts.push(body);
      if (this.aiStatus !== 200) return this.send(res, this.aiStatus, { message: 'AI unavailable' });
      return this.send(res, 200, {
        choices: [{ message: { content: JSON.stringify({ summary: this.aiSummary, findings: this.aiFindings }) } }]
      });
    }

    if (method === 'POST' && path === '/osv') {
      const input = (body ?? {}) as Record<string, unknown>;
      const queries = Array.isArray(input.queries) ? input.queries : [];
      return this.send(res, 200, {
        results: queries.map(() => ({ vulns: this.osvVulns }))
      });
    }

    return this.send(res, 404, { message: `No mock route for ${method} ${path}` });
  }

  private escape(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
}

export async function startPushMock(seed?: (mock: PushMockServer) => void): Promise<{ mock: PushMockServer; close: () => Promise<void> }> {
  const mock = new PushMockServer();
  if (seed) seed(mock);
  await mock.start();
  return { mock, close: () => mock.close() };
}
