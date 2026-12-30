import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Category, RawFinding, Severity, ToolStatus } from '../types.js';
import { normalizeRepoPath } from '../diff.js';
import { errorMessage, truncate } from '../util.js';

export interface SemgrepFile {
  path: string;
  content: string;
}

export interface ProcessResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  error?: string;
}

export type ProcessRunner = (command: string, args: string[], options: {
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs: number;
}) => Promise<ProcessResult>;

function cleanEnvironment(): Record<string, string> {
  const allowed = ['PATH', 'PATH_EXT', 'HOME', 'USERPROFILE', 'TMP', 'TEMP', 'TMPDIR', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'LANG', 'LC_ALL'];
  const env: Record<string, string> = {};
  for (const key of allowed) {
    const value = process.env[key];
    if (value) env[key] = value;
  }
  return env;
}

export const defaultProcessRunner: ProcessRunner = (command, args, options) =>
  new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGKILL');
      resolve({ stdout, stderr, exitCode: null, error: `timed out after ${options.timeoutMs}ms` });
    }, options.timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
      if (stdout.length > 20_000_000) child.kill('SIGKILL');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = truncate(stderr + chunk.toString('utf8'), 100_000);
    });
    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ stdout, stderr, exitCode: null, error: errorMessage(error) });
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ stdout, stderr, exitCode: code });
    });
  });

function mapSeverity(value: unknown): Severity {
  const normalized = String(value ?? '').toUpperCase();
  if (normalized === 'ERROR' || normalized === 'CRITICAL' || normalized === 'HIGH') return 'high';
  if (normalized === 'WARNING' || normalized === 'MEDIUM' || normalized === 'MODERATE') return 'medium';
  return 'low';
}

function mapCategory(raw: Record<string, unknown>): Category {
  const category = String((raw.metadata as Record<string, unknown> | undefined)?.category ?? '').toLowerCase();
  const checkId = String(raw.check_id ?? '').toLowerCase();
  if (category.includes('security') || checkId.includes('security') || checkId.includes('injection') || checkId.includes('xss')) {
    return 'security';
  }
  return 'correctness';
}

function mapConfidence(raw: Record<string, unknown>): number {
  const value = String((raw.metadata as Record<string, unknown> | undefined)?.confidence ?? '').toUpperCase();
  if (value === 'HIGH') return 0.9;
  if (value === 'LOW') return 0.5;
  return 0.75;
}

export async function runSemgrep(input: {
  files: SemgrepFile[];
  config: string;
  timeoutMs: number;
  runner?: ProcessRunner;
  binary?: string;
}): Promise<{ findings: RawFinding[]; status: ToolStatus }> {
  if (input.files.length === 0) {
    return { findings: [], status: { name: 'semgrep', status: 'skipped', detail: 'No changed text files to scan.' } };
  }
  const runner = input.runner ?? defaultProcessRunner;
  const binary = input.binary ?? process.env.PROTOCOL_SEMGREP_BIN ?? 'semgrep';
  const env = cleanEnvironment();
  const version = await runner(binary, ['--version'], { env, timeoutMs: 8_000 });
  if (version.error || version.exitCode !== 0) {
    return {
      findings: [],
      status: {
        name: 'semgrep',
        status: 'skipped',
        detail: 'Semgrep is not installed or not executable in this runner.'
      }
    };
  }

  const workspace = await mkdtemp(path.join(os.tmpdir(), 'protocol-semgrep-'));
  try {
    const safeFiles = new Map<string, SemgrepFile>();
    for (const file of input.files) {
      const safePath = normalizeRepoPath(file.path);
      if (!safePath) continue;
      const destination = path.join(workspace, ...safePath.split('/'));
      if (!destination.startsWith(workspace + path.sep)) continue;
      await mkdir(path.dirname(destination), { recursive: true });
      await writeFile(destination, file.content, 'utf8');
      safeFiles.set(safePath, file);
    }
    if (safeFiles.size === 0) {
      return { findings: [], status: { name: 'semgrep', status: 'skipped', detail: 'No safe files to scan.' } };
    }

    // Semgrep's "auto" config refuses to run when metrics are off. Use the
    // explicit default ruleset instead so PRØTOCOL keeps metrics disabled.
    const resolvedConfig = input.config.trim().toLowerCase() === 'auto' ? 'p/default' : input.config;
    const result = await runner(
      binary,
      ['--json', '--quiet', '--metrics=off', '--disable-version-check', '--config', resolvedConfig, '.'],
      { cwd: workspace, env, timeoutMs: input.timeoutMs }
    );
    if (result.error && result.exitCode === null && !result.stdout.trim()) {
      return {
        findings: [],
        status: { name: 'semgrep', status: 'failed', detail: `Semgrep failed: ${result.error}` }
      };
    }
    if (!result.stdout.trim()) {
      const stderrDetail = truncate(result.stderr.replace(/\s+/g, ' ').trim(), 300);
      return {
        findings: [],
        status: {
          name: 'semgrep',
          status: 'failed',
          detail: `Semgrep produced no JSON output (exit ${result.exitCode ?? 'unknown'}).${stderrDetail ? ` ${stderrDetail}` : ''}`
        }
      };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(result.stdout);
    } catch (error) {
      return {
        findings: [],
        status: { name: 'semgrep', status: 'failed', detail: `Invalid Semgrep JSON: ${errorMessage(error)}` }
      };
    }
    const results = Array.isArray((parsed as Record<string, unknown>)?.results)
      ? ((parsed as Record<string, unknown>).results as Array<Record<string, unknown>>)
      : [];
    const findings: RawFinding[] = [];
    for (const item of results) {
      const extra = (item.extra ?? {}) as Record<string, unknown>;
      const start = (item.start ?? {}) as Record<string, unknown>;
      const end = (item.end ?? {}) as Record<string, unknown>;
      const rawPath = typeof item.path === 'string' ? item.path : '';
      const relative = normalizeRepoPath(
        path.isAbsolute(rawPath) ? path.relative(workspace, rawPath).replace(/\\/g, '/') : rawPath.replace(/\\/g, '/')
      );
      if (!relative || !safeFiles.has(relative)) continue;
      const line = Number(start.line);
      if (!Number.isInteger(line) || line <= 0) continue;
      const endLine = Number(end.line);
      const checkId = String(item.check_id ?? 'unknown-rule');
      const message = String(extra.message ?? 'Semgrep reported a finding.');
      findings.push({
        source: 'deterministic',
        category: mapCategory(item),
        severity: mapSeverity(extra.severity),
        path: relative,
        line,
        ...(Number.isInteger(endLine) && endLine > line ? { endLine } : {}),
        description: truncate(message.split('\n')[0] ?? message, 240),
        explanation: `Semgrep rule ${checkId} matched this code. ${truncate(message, 1000)}`,
        consequences: 'Review the matched code against the rule guidance before merging.',
        recommendation: 'Apply the rule guidance or record a reviewed exception in Semgrep configuration.',
        confidence: mapConfidence(item),
        ruleId: `semgrep:${checkId}`,
        ...(typeof extra.lines === 'string' ? { evidence: truncate(extra.lines, 200) } : {})
      });
    }
    return { findings, status: { name: 'semgrep', status: 'executed', detail: `${safeFiles.size} file(s) scanned`, findings: findings.length } };
  } finally {
    await rm(workspace, { recursive: true, force: true }).catch(() => undefined);
  }
}
