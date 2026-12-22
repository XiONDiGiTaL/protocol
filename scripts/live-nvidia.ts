/**
 * Explicitly opt-in live NVIDIA NIM integration test.
 *
 * This script is never part of routine CI or `npm test`. Run it with:
 *   PROTOCOL_LIVE_NVIDIA=1 NVIDIA_API_KEY=... npm run test:live:nvidia
 * Or point PROTOCOL_LIVE_NVIDIA_KEY_FILE at a local file that contains the key:
 *   PROTOCOL_LIVE_NVIDIA=1 PROTOCOL_LIVE_NVIDIA_KEY_FILE=/path/to/key.txt npm run test:live:nvidia
 *
 * The script exercises PRØTOCOL's real provider manager, review prompt builder,
 * and output validator against https://integrate.api.nvidia.com/v1. It never
 * prints the key and never writes credentials to disk.
 */
import { readFileSync } from 'node:fs';
import { validateConfig } from '../src/config.js';
import { buildDiffIndex } from '../src/diff.js';
import { AIProviderManager } from '../src/ai/provider.js';
import { buildReviewPrompt, validateReviewOutput } from '../src/ai/review.js';
import { CATEGORIES, type PullRequestInfo, type PullRequestFile } from '../src/types.js';

function readKey(): string {
  if (process.env.NVIDIA_API_KEY?.trim()) return process.env.NVIDIA_API_KEY.trim();
  const keyFile = process.env.PROTOCOL_LIVE_NVIDIA_KEY_FILE?.trim();
  if (!keyFile) return '';
  try {
    return readFileSync(keyFile, 'utf8').replace(/^\uFEFF/, '').trim();
  } catch {
    return '';
  }
}

async function main(): Promise<void> {
  if (process.env.PROTOCOL_LIVE_NVIDIA !== '1') {
    process.stderr.write('Refusing to run: set PROTOCOL_LIVE_NVIDIA=1 to opt in to live NVIDIA API calls.\n');
    process.exitCode = 2;
    return;
  }
  const apiKey = readKey();
  if (!apiKey || apiKey.length < 20) {
    process.stderr.write('Missing NVIDIA credential. Set NVIDIA_API_KEY or PROTOCOL_LIVE_NVIDIA_KEY_FILE.\n');
    process.exitCode = 2;
    return;
  }
  const model = (process.env.PROTOCOL_LIVE_NVIDIA_MODEL ?? 'nvidia/nemotron-3.5-lightning-30b-a3b').trim();
  const timeoutMs = Number(process.env.PROTOCOL_LIVE_NVIDIA_TIMEOUT_MS ?? 240_000);
  const maxTokens = Number(process.env.PROTOCOL_LIVE_NVIDIA_MAX_TOKENS ?? 16_000);
  const config = validateConfig({
    repository_guidance:
      'This is a live connectivity check for PRØTOCOL. Review the small TypeScript change for a real boundary-check defect and return one evidence-backed finding if present.',
    pull_requests: {
      ai: {
        enabled: true,
        provider: 'nvidia',
        model,
        free_only: true,
        priority: ['nvidia'],
        fallback: [],
        fallback_behavior: 'fail',
        timeout_ms: timeoutMs,
        max_retries: 0,
        max_retry_delay_ms: 1000,
        structured_retries: 0,
        min_confidence: 0.5,
        max_output_tokens: maxTokens,
        max_context_chars: 60_000,
        providers: { nvidia: { enabled: true, model } }
      }
    }
  });

  const source = [
    'export function readCount(raw: Buffer): number {',
    '  const size = raw.readUInt32LE(0);',
    '  return size;',
    '}',
    ''
  ].join('\n');
  const patch = [
    '@@ -0,0 +1,4 @@',
    '+export function readCount(raw: Buffer): number {',
    '+  const size = raw.readUInt32LE(0);',
    '+  return size;',
    '+}'
  ].join('\n');
  const files: PullRequestFile[] = [
    { filename: 'src/counter.ts', status: 'added', additions: 4, deletions: 0, changes: 4, patch }
  ];
  const diff = buildDiffIndex(files);
  const pull: PullRequestInfo = {
    number: 0,
    title: 'Live NVIDIA connectivity check',
    body: 'Small synthetic change used only by the opt-in live integration test.',
    state: 'open',
    draft: false,
    user: { login: 'protocol-live-test' },
    base: { ref: 'main', sha: '0000000000000000000000000000000000000000', repo: null },
    head: { ref: 'live-test', sha: '1111111111111111111111111111111111111111', repo: null },
    html_url: 'https://example.invalid/live-test'
  };
  const prompt = buildReviewPrompt({
    pull,
    diff,
    changedContents: new Map([['src/counter.ts', source]]),
    contextFiles: [],
    manifests: [],
    linkedIssues: [],
    commits: [],
    previousFindings: [],
    checks: [],
    categories: [...CATEGORIES],
    minConfidence: config.pull_requests.ai.min_confidence,
    contextCharBudget: 10_000,
    repositoryGuidance: config.repository_guidance
  });

  const started = Date.now();
  const manager = new AIProviderManager({ env: { ...process.env, NVIDIA_API_KEY: apiKey } });
  const completion = await manager.complete({
    config: config.pull_requests.ai,
    operation: 'review',
    system: prompt.system,
    user: prompt.user,
    validate: validateReviewOutput,
    env: { ...process.env, NVIDIA_API_KEY: apiKey }
  });
  const elapsed = Date.now() - started;
  if (!completion.ok || !completion.value) {
    process.stdout.write(
      `${JSON.stringify(
        {
          ok: false,
          provider: completion.provider ?? null,
          model: completion.model ?? null,
          elapsed_ms: elapsed,
          status: completion.status,
          findings: 0
        },
        null,
        2
      )}\n`
    );
    process.exitCode = 1;
    return;
  }
  process.stdout.write(
    `${JSON.stringify(
      {
        ok: true,
        provider: completion.provider,
        model: completion.model,
        elapsed_ms: elapsed,
        summary: completion.value.summary,
        findings: completion.value.findings.length,
        finding_summaries: completion.value.findings.map((finding) => ({
          severity: finding.severity,
          category: finding.category,
          path: finding.path,
          line: finding.line,
          has_evidence: Boolean(finding.evidence && finding.evidence.trim().length > 0),
          verification: finding.verification
        }))
      },
      null,
      2
    )}\n`
  );
}

main().catch((error: unknown) => {
  process.stderr.write(`Live NVIDIA test failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
