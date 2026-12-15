import type { RawFinding } from '../types.js';

export interface ScanInput {
  path: string;
  content: string;
  /** When set, only these line numbers are scanned (the PR's added lines). */
  addedLines?: Set<number>;
}

const GENERIC_PLACEHOLDER = /^(?:<|\[|\{|your(?:[_-]|$)|example|placeholder|change[_-]?me|dummy|test(?:[_-]|$)|sample|xxx+|password(?:$|[_-])|secret(?:$|[_-])|token(?:$|[_-])|null$|none$|true$|false$)/i;

function isTestOrDocPath(filePath: string): boolean {
  return /(?:^|\/)(?:tests?|__tests__|fixtures?|examples?|docs?|samples?)\//i.test(filePath) ||
    /(?:^|\/)(?:readme|changelog|contributing)(?:\.[a-z]+)?$/i.test(filePath) ||
    /\.(?:md|mdx|txt|rst)$/i.test(filePath);
}

function shouldSkipGenericValue(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length < 12) return true;
  if (GENERIC_PLACEHOLDER.test(trimmed)) return true;
  if (/(?:process\.env|import\.meta\.env|os\.environ|getenv|env\.|\$\{\{|Deno\.env|ENV\[)/i.test(trimmed)) return true;
  if (/(.)\1{5,}/.test(trimmed)) return true;
  return false;
}

const SPECIFIC_PATTERNS: Array<{
  id: string;
  regex: RegExp;
  description: string;
  recommendation: string;
}> = [
  {
    id: 'private-key',
    regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
    description: 'A private key appears in the pull request.',
    recommendation: 'Remove the private key, rotate it immediately, and load it from a secret store.'
  },
  {
    id: 'github-token',
    regex: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{40,})\b/,
    description: 'A GitHub access token appears in the pull request.',
    recommendation: 'Revoke the token, remove it from the branch, and use GitHub secrets or OIDC instead.'
  },
  {
    id: 'aws-access-key',
    regex: /\bAKIA[0-9A-Z]{16}\b/,
    description: 'An AWS access key ID appears in the pull request.',
    recommendation: 'Deactivate the key, rotate credentials, and use OIDC or a secret manager.'
  },
  {
    id: 'slack-token',
    regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
    description: 'A Slack token appears in the pull request.',
    recommendation: 'Revoke the token and store a replacement in GitHub secrets or a secret manager.'
  },
  {
    id: 'stripe-live-key',
    regex: /\bsk_live_[A-Za-z0-9]{16,}\b/,
    description: 'A Stripe live secret key appears in the pull request.',
    recommendation: 'Roll the key in the Stripe dashboard and load it from a protected secret.'
  },
  {
    id: 'google-api-key',
    regex: /\bAIza[0-9A-Za-z_-]{35}\b/,
    description: 'A Google API key appears in the pull request.',
    recommendation: 'Restrict or rotate the API key and keep it out of source control.'
  },
  {
    id: 'openai-style-key',
    regex: /\bsk-(?:proj-)?[A-Za-z0-9_-]{32,}\b/,
    description: 'An API secret key appears in the pull request.',
    recommendation: 'Revoke the key, remove it from the branch, and inject it from a secret store.'
  }
];

const GENERIC_ASSIGNMENT =
  /^(\s*)(?:export\s+)?(?:(?:const|let|var)\s+)?([A-Za-z0-9_.-]*(?:api[_-]?key|secret|token|password|passwd|pwd|private[_-]?key)[A-Za-z0-9_.-]*)\s*[:=]\s*['"`]([^'"`\s]{12,})['"`]/i;

export function scanSecrets(input: ScanInput): RawFinding[] {
  const findings: RawFinding[] = [];
  const lines = input.content.split(/\r?\n/);
  const skipGeneric = isTestOrDocPath(input.path);

  for (let index = 0; index < lines.length; index += 1) {
    const lineNumber = index + 1;
    if (input.addedLines && !input.addedLines.has(lineNumber)) continue;
    const line = lines[index] ?? '';
    if (line.length > 20_000) continue;

    let matchedSpecific = false;
    for (const pattern of SPECIFIC_PATTERNS) {
      if (!pattern.regex.test(line)) continue;
      matchedSpecific = true;
      findings.push({
        source: 'deterministic',
        category: 'security',
        severity: 'critical',
        path: input.path,
        line: lineNumber,
        description: pattern.description,
        explanation: `The deterministic secret scanner matched the "${pattern.id}" credential pattern on an added line.`,
        consequences: 'Anyone with repository access can copy the credential. Public exposure can let an attacker use the associated account or service.',
        recommendation: pattern.recommendation,
        confidence: 0.98,
        ruleId: `protocol/secret-scan/${pattern.id}`
      });
    }

    if (!skipGeneric && !matchedSpecific) {
      const match = line.match(GENERIC_ASSIGNMENT);
      const value = match?.[3];
      if (match && value && !shouldSkipGenericValue(value)) {
        findings.push({
          source: 'deterministic',
          category: 'security',
          severity: 'high',
          path: input.path,
          line: lineNumber,
          description: 'A credential-like value is assigned as a string literal.',
          explanation: `The deterministic secret scanner matched a hardcoded value assigned to "${match[2]}".`,
          consequences: 'Hardcoded credentials remain in Git history even after a later deletion and can be copied by anyone with repository access.',
          recommendation: 'Move the value to GitHub secrets, environment variables, or a secret manager. Rotate it if it was ever real.',
          confidence: 0.8,
          ruleId: 'protocol/secret-scan/hardcoded-assignment'
        });
      }
    }
  }
  return findings;
}
