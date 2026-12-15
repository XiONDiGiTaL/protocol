import type { RawFinding } from '../types.js';
import type { ScanInput } from './secrets.js';

interface PatternRule {
  id: string;
  regex: RegExp;
  extensions: RegExp;
  severity: RawFinding['severity'];
  category: RawFinding['category'];
  confidence: number;
  description: string;
  explanation: string;
  consequences: string;
  recommendation: string;
  skip?: (line: string, match: RegExpMatchArray) => boolean;
}

const JS_TS = /\.(?:[cm]?[jt]sx?)$/i;
const PYTHON = /\.py$/i;
const ANY_CODE = /\.(?:[cm]?[jt]sx?|py|rb|go|java|kt|php|cs)$/i;

function isComment(filePath: string, line: string): boolean {
  const trimmed = line.trim();
  if (trimmed === '') return true;
  if (PYTHON.test(filePath)) return trimmed.startsWith('#');
  return trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*');
}

const RULES: PatternRule[] = [
  {
    id: 'dynamic-code-execution',
    regex: /\beval\s*\(/,
    extensions: JS_TS,
    severity: 'high',
    category: 'security',
    confidence: 0.75,
    description: 'Dynamic code evaluation can execute attacker-controlled input.',
    explanation: 'The added code calls eval(). If any part of the argument comes from a request, file, or other untrusted source, it becomes arbitrary code execution.',
    consequences: 'An attacker may run code with the application\'s privileges, read secrets, or modify data.',
    recommendation: 'Replace eval() with explicit parsing or dispatch. If evaluation is unavoidable, restrict input and run it in an isolated sandbox.',
    skip: (line) => /eval\(\s*(['"`])(?:(?!\1).)*\1\s*\)/.test(line) && !line.includes('${')
  },
  {
    id: 'new-function',
    regex: /\bnew\s+Function\s*\(/,
    extensions: JS_TS,
    severity: 'medium',
    category: 'security',
    confidence: 0.7,
    description: 'Runtime function construction creates code from strings.',
    explanation: 'new Function() compiles a string as JavaScript. This has the same injection risk as eval() when the body or arguments are not fixed.',
    consequences: 'Untrusted strings can become executable code.',
    recommendation: 'Use ordinary functions or a safe expression parser instead of constructing functions at runtime.'
  },
  {
    id: 'sql-template-interpolation',
    regex: /\b(?:query|execute|exec|raw|prepare)\s*\(\s*`[^`]*(?:SELECT|INSERT|UPDATE|DELETE|WHERE|FROM)[^`]*\$\{/i,
    extensions: JS_TS,
    severity: 'high',
    category: 'security',
    confidence: 0.85,
    description: 'SQL text is built with template interpolation.',
    explanation: 'A SQL statement is assembled with a template literal inside a database call. Values interpolated this way are treated as SQL text, not data.',
    consequences: 'An attacker who controls an interpolated value may read, change, or delete database records.',
    recommendation: 'Use parameterized queries or placeholders and pass values separately.'
  },
  {
    id: 'shell-template-interpolation',
    regex: /\b(?:exec|execSync|execFile|execFileSync|spawn|spawnSync)\s*\(\s*[`'"][^)]*\$\{/,
    extensions: JS_TS,
    severity: 'high',
    category: 'security',
    confidence: 0.8,
    description: 'A shell command is built with interpolated input.',
    explanation: 'The code passes an interpolated template string to a process execution function. Input containing shell metacharacters can change the command.',
    consequences: 'An attacker may execute arbitrary commands on the host.',
    recommendation: 'Use spawn/execFile with an argument array, shell disabled, and strict validation of every dynamic value.'
  },
  {
    id: 'shell-true',
    regex: /\bshell\s*:\s*true\b/,
    extensions: JS_TS,
    severity: 'medium',
    category: 'security',
    confidence: 0.65,
    description: 'A child process is started with a shell enabled.',
    explanation: 'The shell option is true. If the command or its arguments include untrusted data, shell metacharacters can inject extra commands.',
    consequences: 'Command injection may let an attacker execute arbitrary programs.',
    recommendation: 'Disable shell mode and pass arguments as an array. Validate any dynamic argument.'
  },
  {
    id: 'html-injection',
    regex: /\.innerHTML\s*=\s*(?!['"`][^`'"$]*['"`])/,
    extensions: JS_TS,
    severity: 'high',
    category: 'security',
    confidence: 0.75,
    description: 'Untrusted content may be written through innerHTML.',
    explanation: 'The assignment writes a non-literal value to innerHTML. HTML strings that contain user input can execute script in the page.',
    consequences: 'Cross-site scripting can steal sessions or perform actions as the user.',
    recommendation: 'Use textContent for plain text. If HTML is required, sanitize it with a maintained sanitizer such as DOMPurify.'
  },
  {
    id: 'document-write',
    regex: /\bdocument\.write\s*\(\s*(?!['"`][^`'"$]*['"`])/,
    extensions: JS_TS,
    severity: 'medium',
    category: 'security',
    confidence: 0.7,
    description: 'document.write() receives a non-literal value.',
    explanation: 'Writing dynamic strings with document.write() can inject HTML or script into the page.',
    consequences: 'Untrusted input can cause cross-site scripting or break the page.',
    recommendation: 'Build DOM nodes with safe APIs such as createElement and textContent.'
  },
  {
    id: 'tls-verification-disabled',
    regex: /\brejectUnauthorized\s*:\s*false\b|\bNODE_TLS_REJECT_UNAUTHORIZED\s*=\s*['"]?0\b/,
    extensions: ANY_CODE,
    severity: 'high',
    category: 'security',
    confidence: 0.95,
    description: 'TLS certificate verification is disabled.',
    explanation: 'The added code turns off certificate verification for outgoing TLS connections.',
    consequences: 'An attacker on the network can intercept or change traffic that should be encrypted and authenticated.',
    recommendation: 'Re-enable certificate verification and configure a trusted CA bundle instead.'
  },
  {
    id: 'python-unsafe-deserialization',
    regex: /\b(?:pickle\.loads?|cPickle\.loads?|dill\.loads?)\s*\(/,
    extensions: PYTHON,
    severity: 'high',
    category: 'security',
    confidence: 0.8,
    description: 'Unsafe deserialization can execute arbitrary code.',
    explanation: 'pickle and similar libraries reconstruct arbitrary Python objects. Loading data from an untrusted source can run code during deserialization.',
    consequences: 'An attacker may execute arbitrary Python code.',
    recommendation: 'Use a safe format such as JSON. If pickle is required, authenticate and encrypt the payload and never load data from untrusted sources.'
  },
  {
    id: 'python-yaml-load',
    regex: /\byaml\.load\s*\(/,
    extensions: PYTHON,
    severity: 'high',
    category: 'security',
    confidence: 0.8,
    description: 'YAML is loaded with the unsafe loader.',
    explanation: 'yaml.load() without a safe loader can construct arbitrary Python objects from YAML.',
    consequences: 'Untrusted YAML can execute code or instantiate dangerous objects.',
    recommendation: 'Use yaml.safe_load() or specify SafeLoader.',
    skip: (line) => /SafeLoader|safe_load/.test(line)
  },
  {
    id: 'python-shell-true',
    regex: /\bsubprocess\.[A-Za-z_]+\([^)]*shell\s*=\s*True/,
    extensions: PYTHON,
    severity: 'high',
    category: 'security',
    confidence: 0.7,
    description: 'A subprocess runs through a shell.',
    explanation: 'subprocess is called with shell=True. If the command includes untrusted data, shell metacharacters can inject commands.',
    consequences: 'An attacker may execute arbitrary commands on the host.',
    recommendation: 'Pass an argument list with shell=False and validate any dynamic values.'
  },
  {
    id: 'python-os-system',
    regex: /\bos\.system\s*\(/,
    extensions: PYTHON,
    severity: 'high',
    category: 'security',
    confidence: 0.7,
    description: 'os.system() invokes a shell command.',
    explanation: 'os.system() passes a string to the system shell. Interpolated or untrusted values can inject extra commands.',
    consequences: 'An attacker may execute arbitrary commands on the host.',
    recommendation: 'Use subprocess.run() with an argument list and shell=False, and validate dynamic values.'
  },
  {
    id: 'python-tls-verification-disabled',
    regex: /\bverify\s*=\s*False\b/,
    extensions: PYTHON,
    severity: 'high',
    category: 'security',
    confidence: 0.9,
    description: 'TLS certificate verification is disabled.',
    explanation: 'The added call passes verify=False to an HTTP client, which turns off certificate validation.',
    consequences: 'An attacker on the network can intercept or change traffic.',
    recommendation: 'Remove verify=False and configure a trusted CA bundle instead.'
  },
  {
    id: 'python-sql-injection',
    regex: /\b(?:execute|executemany)\s*\(\s*f['"`][^'"`]*(?:SELECT|INSERT|UPDATE|DELETE|WHERE)[^'"`]*\{/i,
    extensions: PYTHON,
    severity: 'high',
    category: 'security',
    confidence: 0.85,
    description: 'SQL text is built with an f-string.',
    explanation: 'A SQL statement is assembled with Python string interpolation. Interpolated values become SQL syntax.',
    consequences: 'An attacker who controls a value may read, change, or delete database records.',
    recommendation: 'Use driver placeholders and pass values as a separate parameter sequence.'
  }
];

export function scanPatterns(input: ScanInput): RawFinding[] {
  const findings: RawFinding[] = [];
  const lines = input.content.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const lineNumber = index + 1;
    if (input.addedLines && !input.addedLines.has(lineNumber)) continue;
    const line = lines[index] ?? '';
    if (line.length > 20_000 || isComment(input.path, line)) continue;
    for (const rule of RULES) {
      if (!rule.extensions.test(input.path)) continue;
      const match = line.match(rule.regex);
      if (!match) continue;
      if (rule.skip?.(line, match)) continue;
      findings.push({
        source: 'deterministic',
        category: rule.category,
        severity: rule.severity,
        path: input.path,
        line: lineNumber,
        description: rule.description,
        explanation: rule.explanation,
        consequences: rule.consequences,
        recommendation: rule.recommendation,
        confidence: rule.confidence,
        ruleId: `protocol/pattern/${rule.id}`,
        evidence: line.trim().slice(0, 200)
      });
    }
  }
  return findings;
}
