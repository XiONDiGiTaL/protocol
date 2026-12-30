import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { scanSecrets } from '../src/static/secrets.js';
import { scanPatterns } from '../src/static/patterns.js';
import {
  parseDependencies,
  scanDependencies,
  vulnerabilitySeverity
} from '../src/static/dependencies.js';
import { runSemgrep, type ProcessRunner } from '../src/static/semgrep.js';

test('secret scanner finds real token shapes and ignores placeholders and docs', () => {
  const token = 'ghp_' + 'A1b2C3d4E5f6'.repeat(3);
  const content = [
    `const token = '${token}';`,
    'const apiKey = "your-api-key-here";',
    'const secret = process.env.SECRET_VALUE;',
    'const password = "short";'
  ].join('\n');
  const found = scanSecrets({ path: 'src/config.ts', content });
  assert.equal(found.length, 1);
  assert.equal(found[0]?.ruleId, 'protocol/secret-scan/github-token');
  assert.equal(found[0]?.severity, 'critical');
  assert.ok(!JSON.stringify(found).includes(token), 'finding must not echo the secret');

  const docs = scanSecrets({
    path: 'docs/setup.md',
    content: 'const apiKey = "abcdefghijklmnop";'
  });
  assert.equal(docs.length, 0, 'generic assignments in docs are not reported');

  const filtered = scanSecrets({ path: 'src/config.ts', content, addedLines: new Set([2]) });
  assert.equal(filtered.length, 0);
});

test('secret scanner detects private keys, generic assignments, and skips test fixtures', () => {
  const key = ['-----BEGIN RSA PRIVATE KEY-----', 'MIIEowIBAAKCAQEA', '-----END RSA PRIVATE KEY-----'].join('\n');
  const found = scanSecrets({ path: 'src/key.pem.txt', content: key });
  assert.ok(found.some((item) => item.ruleId === 'protocol/secret-scan/private-key'));

  const generic = scanSecrets({ path: 'src/settings.py', content: 'API_KEY = "abcdef1234567890XYZ"' });
  assert.equal(generic.length, 1);
  assert.equal(generic[0]?.ruleId, 'protocol/secret-scan/hardcoded-assignment');

  const fixture = scanSecrets({ path: 'tests/fixture.ts', content: 'const apiKey = "abcdef1234567890XYZ";' });
  assert.equal(fixture.length, 0);
});

test('pattern scanner detects injection and unsafe deserialization on added lines', () => {
  const js = [
    'const value = eval(userInput);',
    'db.query(`SELECT * FROM users WHERE id = ${id}`);',
    "exec(`rm -rf ${dir}`);",
    "el.innerHTML = '<b>' + name + '</b>';",
    'https.request(url, { rejectUnauthorized: false });'
  ].join('\n');
  const found = scanPatterns({ path: 'src/server.ts', content: js, addedLines: new Set([1, 2, 3, 5]) });
  const ids = found.map((item) => item.ruleId);
  assert.ok(ids.includes('protocol/pattern/dynamic-code-execution'));
  assert.ok(ids.includes('protocol/pattern/sql-template-interpolation'));
  assert.ok(ids.includes('protocol/pattern/shell-template-interpolation'));
  assert.ok(ids.includes('protocol/pattern/tls-verification-disabled'));
  assert.ok(!found.some((item) => item.line === 4), 'addedLines filter is respected');

  const python = [
    'import pickle, subprocess, yaml',
    'pickle.loads(data)',
    'yaml.load(text, Loader=yaml.SafeLoader)',
    'yaml.load(text)',
    'subprocess.run(cmd, shell=True)',
    'cursor.execute(f"SELECT * FROM users WHERE id = {user_id}")'
  ].join('\n');
  const py = scanPatterns({ path: 'app/db.py', content: python });
  const pyIds = py.map((item) => item.ruleId);
  assert.ok(pyIds.includes('protocol/pattern/python-unsafe-deserialization'));
  assert.ok(pyIds.includes('protocol/pattern/python-yaml-load'));
  assert.ok(pyIds.includes('protocol/pattern/python-shell-true'));
  assert.ok(pyIds.includes('protocol/pattern/python-sql-injection'));
  assert.equal(py.filter((item) => item.ruleId === 'protocol/pattern/python-yaml-load').length, 1);
});

test('pattern scanner ignores commented code and literal-only eval', () => {
  assert.equal(scanPatterns({ path: 'src/a.ts', content: '// eval(userInput);' }).length, 0);
  assert.equal(scanPatterns({ path: 'src/a.ts', content: "const x = eval('1 + 1');" }).length, 0);
  assert.equal(scanPatterns({ path: 'src/a.py', content: '# os.system(cmd)' }).length, 0);
});

test('dependency parsers read pinned manifests', () => {
  const lock = JSON.stringify({
    lockfileVersion: 3,
    packages: {
      '': { name: 'app' },
      'node_modules/lodash': { version: '4.17.20' },
      'node_modules/@scope/pkg': { version: '1.2.3' }
    }
  });
  const npm = parseDependencies('package-lock.json', lock);
  assert.deepEqual(npm.map((dep) => `${dep.name}@${dep.version}`).sort(), ['@scope/pkg@1.2.3', 'lodash@4.17.20']);

  const pip = parseDependencies('requirements-prod.txt', '# comment\nrequests==2.31.0\nflask>=3.0\nfoo[extra]==1.0.0 # note\n');
  assert.deepEqual(pip.map((dep) => `${dep.name}@${dep.version}`), ['requests@2.31.0', 'foo@1.0.0']);
  assert.equal(pip[1]?.line, 4);

  const go = parseDependencies('go.mod', 'module example.com/app\n\ngo 1.22\n\nrequire (\n  github.com/gin-gonic/gin v1.9.1\n  golang.org/x/text v0.14.0 // indirect\n)\n');
  assert.equal(go.length, 2);
  assert.equal(go[0]?.name, 'github.com/gin-gonic/gin');
  assert.equal(go[0]?.ecosystem, 'Go');

  const cargo = parseDependencies('Cargo.lock', '[[package]]\nname = "serde"\nversion = "1.0.200"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\n');
  assert.deepEqual(cargo.map((dep) => `${dep.name}@${dep.version}`), ['serde@1.0.200']);

  const gem = parseDependencies('Gemfile.lock', 'GEM\n  specs:\n    rack (2.2.8)\n    nokogiri (1.16.0)\n\nPLATFORMS\n  ruby\n');
  assert.equal(gem.length, 2);
  assert.equal(gem[1]?.ecosystem, 'RubyGems');
});

test('OSV scanning reports vulnerabilities with severity and fixed version', async () => {
  const osvRequests: Array<{ url: string; auth: string | undefined; body: unknown }> = [];
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    osvRequests.push({ url: req.url ?? '', auth: req.headers.authorization, body: JSON.parse(raw) });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        results: [
          {
            vulns: [
              {
                id: 'GHSA-test-1234',
                summary: 'Prototype pollution in lodash',
                aliases: ['CVE-2020-0000'],
                database_specific: { severity: 'HIGH' },
                affected: [
                  {
                    package: { ecosystem: 'npm', name: 'lodash' },
                    ranges: [{ events: [{ introduced: '0' }, { fixed: '4.17.21' }] }]
                  }
                ]
              }
            ]
          }
        ]
      })
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    const result = await scanDependencies({
      files: [{ path: 'package-lock.json', content: JSON.stringify({ packages: { 'node_modules/lodash': { version: '4.17.20' } } }) }],
      endpoint: `http://127.0.0.1:${port}/v1/querybatch`
    });
    assert.equal(result.status.status, 'executed');
    assert.equal(result.findings.length, 1);
    const finding = result.findings[0]!;
    assert.equal(finding.ruleId, 'osv:GHSA-test-1234');
    assert.equal(finding.severity, 'high');
    assert.equal(finding.path, 'package-lock.json');
    assert.match(finding.recommendation, /4\.17\.21/);
    assert.equal(osvRequests.length, 1);
    assert.equal(osvRequests[0]?.auth, undefined, 'no GitHub or AI token is sent to OSV');
    assert.deepEqual(osvRequests[0]?.body, {
      queries: [{ package: { ecosystem: 'npm', name: 'lodash' }, version: '4.17.20' }]
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('OSV scanning fails gracefully when the API is unavailable', async () => {
  const result = await scanDependencies({
    files: [{ path: 'requirements.txt', content: 'requests==2.31.0\n' }],
    endpoint: 'http://127.0.0.1:1/v1/querybatch'
  });
  assert.equal(result.status.status, 'failed');
  assert.equal(result.findings.length, 0);
  assert.match(result.status.detail ?? '', /OSV lookup failed/);
});

test('OSV severity maps CVSS and database values', () => {
  assert.equal(vulnerabilitySeverity({ database_specific: { severity: 'CRITICAL' } }), 'critical');
  assert.equal(vulnerabilitySeverity({ database_specific: { severity: 'MODERATE' } }), 'medium');
  assert.equal(
    vulnerabilitySeverity({ severity: [{ type: 'CVSS_V3', score: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:C/C:H/I:H/A:H' }] }),
    'critical'
  );
  assert.equal(
    vulnerabilitySeverity({ severity: [{ type: 'CVSS_V3', score: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:N/A:N' }] }),
    'high'
  );
  assert.equal(vulnerabilitySeverity({}), 'medium');
});

test('Semgrep integration parses JSON results without exposing runtime tokens', async () => {
  const calls: Array<{ command: string; args: string[]; env?: Record<string, string> }> = [];
  const runner: ProcessRunner = async (command, args, options) => {
    calls.push({ command, args, ...(options.env ? { env: options.env } : {}) });
    if (args[0] === '--version') return { stdout: '1.90.0', stderr: '', exitCode: 0 };
    return {
      stdout: JSON.stringify({
        results: [
          {
            check_id: 'javascript.lang.security.audit.eval',
            path: 'src/app.ts',
            start: { line: 2 },
            end: { line: 2 },
            extra: {
              severity: 'ERROR',
              message: 'Avoid eval() with user input',
              lines: 'eval(userInput)',
              metadata: { category: 'security', confidence: 'HIGH' }
            }
          }
        ]
      }),
      stderr: '',
      exitCode: 0
    };
  };
  const result = await runSemgrep({
    files: [{ path: 'src/app.ts', content: 'function run(userInput) {\n  eval(userInput);\n}\n' }],
    config: 'auto',
    timeoutMs: 5_000,
    runner
  });
  assert.equal(result.status.status, 'executed');
  assert.equal(result.findings.length, 1);
  const finding = result.findings[0]!;
  assert.equal(finding.ruleId, 'semgrep:javascript.lang.security.audit.eval');
  assert.equal(finding.path, 'src/app.ts');
  assert.equal(finding.line, 2);
  assert.equal(finding.severity, 'high');
  assert.equal(finding.source, 'deterministic');
  assert.equal(calls.length, 2);
  assert.equal(calls[1]?.env?.GITHUB_TOKEN, undefined);
  assert.equal(calls[1]?.env?.OPENROUTER_API_KEY, undefined);
  assert.equal(calls[1]?.env?.NVIDIA_API_KEY, undefined);
  assert.ok(calls[1]?.args.includes('--metrics=off'));
  const configIndex = calls[1]?.args.indexOf('--config') ?? -1;
  assert.equal(calls[1]?.args[configIndex + 1], 'p/default');
  assert.equal(calls[1]?.args.includes('auto'), false);
});

test('Semgrep failures include bounded stderr diagnostics', async () => {
  const runner: ProcessRunner = async (_command, args) => {
    if (args.includes('--version')) return { stdout: '1.190.0', stderr: '', exitCode: 0 };
    return { stdout: '', stderr: 'Cannot reach registry\n'.repeat(80), exitCode: 2 };
  };
  const result = await runSemgrep({
    files: [{ path: 'src/app.ts', content: 'const x = 1;' }],
    config: 'p/default',
    timeoutMs: 5_000,
    runner
  });
  assert.equal(result.status.status, 'failed');
  assert.match(result.status.detail ?? '', /exit 2/);
  assert.match(result.status.detail ?? '', /Cannot reach registry/);
  assert.ok((result.status.detail ?? '').length < 420);
});

test('Semgrep is skipped cleanly when it is not installed', async () => {
  const runner: ProcessRunner = async () => ({ stdout: '', stderr: 'not found', exitCode: null, error: 'ENOENT' });
  const result = await runSemgrep({
    files: [{ path: 'src/app.ts', content: 'const x = 1;' }],
    config: 'auto',
    timeoutMs: 2_000,
    runner
  });
  assert.equal(result.status.status, 'skipped');
  assert.match(result.status.detail ?? '', /not installed/);
  assert.equal(result.findings.length, 0);
});
