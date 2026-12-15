import http from 'node:http';
import type { AddressInfo } from 'node:net';

export interface ChatResponse {
  status?: number;
  headers?: Record<string, string>;
  content?: string;
  raw?: unknown;
}

export interface FakeAIRequest {
  path: string;
  method: string;
  headers: http.IncomingHttpHeaders;
  body: Record<string, unknown>;
}

export interface FakeAIOptions {
  models?: Array<Record<string, unknown>>;
  modelsStatus?: number;
  onChat?: (body: Record<string, unknown>, request: FakeAIRequest) => ChatResponse | Promise<ChatResponse>;
  onModels?: (request: FakeAIRequest) => ChatResponse | Promise<ChatResponse>;
}

export class FakeAI {
  readonly requests: FakeAIRequest[] = [];
  readonly chatBodies: Array<Record<string, unknown>> = [];
  models: Array<Record<string, unknown>>;
  modelsStatus: number;
  onChat: (body: Record<string, unknown>, request: FakeAIRequest) => ChatResponse | Promise<ChatResponse>;
  onModels?: (request: FakeAIRequest) => ChatResponse | Promise<ChatResponse>;
  server!: http.Server;
  baseUrl = '';
  basePath = '/v1';

  constructor(options: FakeAIOptions = {}) {
    this.models = options.models ?? [
      {
        id: 'test/free-model',
        pricing: { prompt: '0', completion: '0' },
        context_length: 64_000
      }
    ];
    this.modelsStatus = options.modelsStatus ?? 200;
    this.onChat =
      options.onChat ??
      (() => ({ content: JSON.stringify({ summary: 'No issues found.', findings: [] }) }));
    this.onModels = options.onModels;
  }

  start(): Promise<string> {
    return new Promise((resolve) => {
      this.server = http.createServer((req, res) => {
        void this.handle(req, res);
      });
      this.server.listen(0, '127.0.0.1', () => {
        const address = this.server.address() as AddressInfo;
        this.baseUrl = `http://127.0.0.1:${address.port}${this.basePath}`;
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

  private send(res: http.ServerResponse, response: ChatResponse): void {
    res.writeHead(response.status ?? 200, {
      'Content-Type': 'application/json',
      ...(response.headers ?? {})
    });
    if (response.raw !== undefined) {
      res.end(typeof response.raw === 'string' ? response.raw : JSON.stringify(response.raw));
    } else if (response.content !== undefined) {
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: response.content } }] }));
    } else {
      res.end(JSON.stringify({ choices: [] }));
    }
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    let rawBody = '';
    for await (const chunk of req) rawBody += chunk;
    let body: Record<string, unknown> = {};
    if (rawBody) {
      try {
        body = JSON.parse(rawBody) as Record<string, unknown>;
      } catch {
        body = {};
      }
    }
    const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    const request: FakeAIRequest = {
      path,
      method: req.method ?? 'GET',
      headers: req.headers,
      body
    };
    this.requests.push(request);
    if (req.method === 'POST' && path.endsWith('/chat/completions')) {
      this.chatBodies.push(body);
      try {
        const response = await this.onChat(body, request);
        return this.send(res, response);
      } catch (error) {
        return this.send(res, { status: 500, raw: { error: { message: error instanceof Error ? error.message : String(error) } } });
      }
    }
    if (req.method === 'GET' && path.endsWith('/models')) {
      if (this.onModels) {
        try {
          const response = await this.onModels(request);
          return this.send(res, response);
        } catch (error) {
          return this.send(res, { status: 500, raw: { error: { message: String(error) } } });
        }
      }
      if (this.modelsStatus !== 200) {
        return this.send(res, { status: this.modelsStatus, raw: { error: { message: 'models unavailable' } } });
      }
      return this.send(res, { content: undefined, raw: { data: this.models } });
    }
    return this.send(res, { status: 404, raw: { error: { message: 'not found' } } });
  }
}

export async function startFakeAI(options: FakeAIOptions = {}): Promise<{
  ai: FakeAI;
  baseUrl: string;
  close: () => Promise<void>;
}> {
  const ai = new FakeAI(options);
  const baseUrl = await ai.start();
  return { ai, baseUrl, close: () => ai.close() };
}

export function chatPrompt(body: Record<string, unknown>): string {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  return messages
    .map((message) => {
      if (!message || typeof message !== 'object') return '';
      const item = message as Record<string, unknown>;
      return typeof item.content === 'string' ? item.content : '';
    })
    .join('\n');
}
