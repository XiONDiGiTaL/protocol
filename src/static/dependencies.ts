import type { RawFinding, Severity, ToolStatus } from '../types.js';
import { errorMessage, truncate } from '../util.js';

export interface DependencyRef {
  name: string;
  version: string;
  ecosystem: 'npm' | 'PyPI' | 'Go' | 'crates.io' | 'RubyGems';
  manifestPath: string;
  line: number;
}

export interface ManifestInput {
  path: string;
  content: string;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parsePackageLock(filePath: string, content: string): DependencyRef[] {
  let raw: unknown;
  try {
    raw = JSON.parse(content);
  } catch {
    return [];
  }
  if (!isObject(raw)) return [];
  const deps: DependencyRef[] = [];
  const seen = new Set<string>();
  const add = (name: string, version: unknown): void => {
    if (typeof name !== 'string' || typeof version !== 'string' || !name || !version) return;
    const key = `${name}@${version}`;
    if (seen.has(key)) return;
    seen.add(key);
    deps.push({ name, version, ecosystem: 'npm', manifestPath: filePath, line: 1 });
  };

  const walk = (tree: unknown): void => {
    if (!isObject(tree)) return;
    for (const [name, value] of Object.entries(tree)) {
      if (!isObject(value)) continue;
      add(name, value.version);
      walk(value.dependencies);
    }
  };

  if (isObject(raw.packages)) {
    for (const [key, value] of Object.entries(raw.packages)) {
      if (!key || !isObject(value)) continue;
      const marker = 'node_modules/';
      const index = key.lastIndexOf(marker);
      const name = index >= 0 ? key.slice(index + marker.length) : key;
      if (name) add(name, value.version);
      if (deps.length >= 500) break;
    }
  }
  walk(raw.dependencies);
  return deps.slice(0, 500);
}

function parseRequirements(filePath: string, content: string): DependencyRef[] {
  const deps: DependencyRef[] = [];
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = (lines[i] ?? '').replace(/\s+#.*$/, '').trim();
    if (!line || line.startsWith('#') || line.startsWith('-')) continue;
    const match = line.match(/^([A-Za-z0-9_.-]+)(?:\[[^\]]+\])?\s*==\s*([A-Za-z0-9.+!_-]+)/);
    if (!match?.[1] || !match[2]) continue;
    deps.push({ name: match[1], version: match[2], ecosystem: 'PyPI', manifestPath: filePath, line: i + 1 });
  }
  return deps;
}

function parseGoMod(filePath: string, content: string): DependencyRef[] {
  const deps: DependencyRef[] = [];
  let inRequire = false;
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i] ?? '';
    const line = raw.replace(/\/\/.*$/, '').trim();
    if (line.startsWith('require (')) {
      inRequire = true;
      continue;
    }
    if (inRequire && line === ')') {
      inRequire = false;
      continue;
    }
    let match: RegExpMatchArray | null = null;
    if (inRequire) match = line.match(/^([A-Za-z0-9_.~/-]+\.[A-Za-z0-9_.~/-]+)\s+(v[^\s]+)/);
    else match = line.match(/^require\s+([A-Za-z0-9_.~/-]+\.[A-Za-z0-9_.~/-]+)\s+(v[^\s]+)/);
    if (!match?.[1] || !match[2]) continue;
    deps.push({ name: match[1], version: match[2], ecosystem: 'Go', manifestPath: filePath, line: i + 1 });
  }
  return deps;
}

function parseCargoLock(filePath: string, content: string): DependencyRef[] {
  const deps: DependencyRef[] = [];
  const lines = content.split(/\r?\n/);
  let name: string | null = null;
  let lineNumber = 1;
  for (let i = 0; i < lines.length; i += 1) {
    const line = (lines[i] ?? '').trim();
    if (line === '[[package]]') {
      name = null;
      lineNumber = i + 1;
      continue;
    }
    const nameMatch = line.match(/^name\s*=\s*"([^"]+)"/);
    if (nameMatch?.[1]) {
      name = nameMatch[1];
      lineNumber = i + 1;
      continue;
    }
    const versionMatch = line.match(/^version\s*=\s*"([^"]+)"/);
    if (name && versionMatch?.[1]) {
      deps.push({ name, version: versionMatch[1], ecosystem: 'crates.io', manifestPath: filePath, line: lineNumber });
      name = null;
    }
  }
  return deps;
}

function parseGemfileLock(filePath: string, content: string): DependencyRef[] {
  const deps: DependencyRef[] = [];
  const lines = content.split(/\r?\n/);
  let inSpecs = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    if (/^\s{2}specs:\s*$/.test(line)) {
      inSpecs = true;
      continue;
    }
    if (inSpecs && /^\S/.test(line)) {
      inSpecs = false;
      continue;
    }
    if (!inSpecs) continue;
    const match = line.match(/^ {4}([A-Za-z0-9_.-]+) \(([^)]+)\)/);
    if (match?.[1] && match[2] && /^\d/.test(match[2])) {
      deps.push({ name: match[1], version: match[2], ecosystem: 'RubyGems', manifestPath: filePath, line: i + 1 });
    }
  }
  return deps;
}

export function parseDependencies(filePath: string, content: string): DependencyRef[] {
  const base = filePath.split('/').pop()?.toLowerCase() ?? '';
  if (base === 'package-lock.json' || base === 'npm-shrinkwrap.json') return parsePackageLock(filePath, content);
  if (/^requirements(?:[-_.].*)?\.txt$/i.test(base)) return parseRequirements(filePath, content);
  if (base === 'go.mod') return parseGoMod(filePath, content);
  if (base === 'cargo.lock') return parseCargoLock(filePath, content);
  if (base === 'gemfile.lock') return parseGemfileLock(filePath, content);
  return [];
}

const CVSS_IMPACT_PATTERNS = ['/C:H', '/I:H', '/A:H'];

export function vulnerabilitySeverity(vuln: Record<string, unknown>): Severity {
  const database = isObject(vuln.database_specific) ? vuln.database_specific : {};
  const dbSeverity = String(database.severity ?? '').toUpperCase();
  if (dbSeverity === 'CRITICAL') return 'critical';
  if (dbSeverity === 'HIGH' || dbSeverity === 'IMPORTANT') return 'high';
  if (dbSeverity === 'MODERATE' || dbSeverity === 'MEDIUM') return 'medium';
  if (dbSeverity === 'LOW') return 'low';

  const severities = Array.isArray(vuln.severity) ? vuln.severity : [];
  for (const item of severities) {
    if (!isObject(item)) continue;
    if (item.type !== 'CVSS_V3' && item.type !== 'CVSS_V4') continue;
    const vector = String(item.score ?? '');
    const highImpacts = CVSS_IMPACT_PATTERNS.filter((pattern) => vector.includes(pattern)).length;
    if (vector.includes('/S:C') && highImpacts >= 2) return 'critical';
    if (highImpacts >= 1) return 'high';
    return 'medium';
  }
  return 'medium';
}

function fixedVersionFor(vuln: Record<string, unknown>, name: string): string | null {
  const affected = Array.isArray(vuln.affected) ? vuln.affected : [];
  for (const item of affected) {
    if (!isObject(item)) continue;
    const pkg = isObject(item.package) ? item.package : {};
    if (String(pkg.name ?? '') !== name) continue;
    const ranges = Array.isArray(item.ranges) ? item.ranges : [];
    for (const range of ranges) {
      if (!isObject(range) || !Array.isArray(range.events)) continue;
      for (const event of range.events) {
        if (isObject(event) && typeof event.fixed === 'string') return event.fixed;
      }
    }
  }
  return null;
}

export async function scanDependencies(input: {
  files: ManifestInput[];
  endpoint: string;
  fetchImpl?: typeof fetch;
}): Promise<{ findings: RawFinding[]; status: ToolStatus }> {
  const deps: DependencyRef[] = [];
  for (const file of input.files) {
    deps.push(...parseDependencies(file.path, file.content));
  }
  if (deps.length === 0) {
    return {
      findings: [],
      status: { name: 'dependency-scan', status: 'skipped', detail: 'No changed pinned dependency manifests were found.' }
    };
  }

  const uniqueDeps = new Map<string, DependencyRef>();
  for (const dep of deps) {
    const key = `${dep.ecosystem}:${dep.name}@${dep.version}`;
    if (!uniqueDeps.has(key)) uniqueDeps.set(key, dep);
  }
  const list = [...uniqueDeps.values()].slice(0, 500);
  const fetchImpl = input.fetchImpl ?? fetch;
  const findings: RawFinding[] = [];

  try {
    for (let offset = 0; offset < list.length; offset += 500) {
      const batch = list.slice(offset, offset + 500);
      const response = await fetchImpl(input.endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'User-Agent': 'PRØTOCOL/1.0' },
        body: JSON.stringify({
          queries: batch.map((dep) => ({
            package: { ecosystem: dep.ecosystem, name: dep.name },
            version: dep.version
          }))
        })
      });
      if (!response.ok) throw new Error(`OSV API returned HTTP ${response.status}`);
      const raw = (await response.json()) as Record<string, unknown>;
      const results = Array.isArray(raw.results) ? raw.results : [];
      for (let i = 0; i < batch.length; i += 1) {
        const dep = batch[i];
        if (!dep) continue;
        const result = results[i];
        if (!isObject(result) || !Array.isArray(result.vulns)) continue;
        for (const vuln of result.vulns) {
          if (!isObject(vuln)) continue;
          const id = String(vuln.id ?? 'UNKNOWN');
          const summary = String(vuln.summary ?? id);
          const aliases = Array.isArray(vuln.aliases) ? vuln.aliases.map(String).filter((a) => a !== id) : [];
          const fixed = fixedVersionFor(vuln, dep.name);
          findings.push({
            source: 'deterministic',
            category: 'security',
            severity: vulnerabilitySeverity(vuln),
            path: dep.manifestPath,
            line: dep.line,
            description: `Vulnerable dependency ${dep.name}@${dep.version}: ${truncate(summary, 180)}`,
            explanation: `The OSV database reports advisory ${id}${aliases.length ? ` (also ${aliases.join(', ')})` : ''} for ${dep.name}@${dep.version} in the ${dep.ecosystem} ecosystem.`,
            consequences: 'Known vulnerabilities in a dependency can expose the application to the impact described by the advisory.',
            recommendation: fixed
              ? `Upgrade ${dep.name} to ${fixed} or a later fixed version, then rerun the dependency and test suites.`
              : `Review advisory ${id} and upgrade, replace, or mitigate ${dep.name}.`,
            confidence: 0.95,
            ruleId: `osv:${id}`,
            evidence: `${dep.name}@${dep.version}`
          });
        }
      }
    }
  } catch (error) {
    return {
      findings: [],
      status: {
        name: 'dependency-scan',
        status: 'failed',
        detail: `OSV lookup failed: ${errorMessage(error)}`
      }
    };
  }

  return {
    findings,
    status: {
      name: 'dependency-scan',
      status: 'executed',
      detail: `${list.length} pinned dependency package(s) checked`,
      findings: findings.length
    }
  };
}
