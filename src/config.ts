import { parse as parseYaml } from 'yaml';
import {
  CATEGORIES,
  SEVERITIES,
  type Category,
  type ReviewPolicy,
  type Severity
} from './types.js';
import { isRecord } from './util.js';
import { REACTION_SETTINGS, type ReactionSetting } from './reactions.js';

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

export type AIOperationName = 'review' | 'issues' | 'intelligence' | 'push' | 'triage';

export interface AIOperationConfig {
  enabled: boolean;
  model?: string;
  timeout_ms?: number;
  max_retries?: number;
  max_retry_delay_ms?: number;
  structured_retries?: number;
  max_output_tokens?: number;
  max_context_chars?: number;
}

export interface AIProviderConfig {
  enabled?: boolean;
  model?: string;
  base_url?: string;
  api_key_env?: string;
  free_confirmed?: boolean;
}

export interface AIConfig {
  enabled: boolean;
  provider: string;
  model: string;
  allow_paid_models: boolean;
  free_only: boolean;
  priority: string[];
  fallback: string[];
  providers: Record<string, AIProviderConfig>;
  timeout_ms: number;
  max_retries: number;
  max_retry_delay_ms: number;
  structured_retries: number;
  min_confidence: number;
  max_output_tokens: number;
  max_context_chars: number;
  max_concurrency: number;
  cache: { enabled: boolean; ttl_ms: number; max_entries: number };
  fallback_behavior: 'next_provider' | 'fail';
  operations: Record<AIOperationName, AIOperationConfig>;
  base_url?: string;
  api_key_env?: string;
}

export interface LabelConfig {
  description?: string;
  broad?: boolean;
}
export type ReviewDecisionMode = 'comment_only' | 'approve_when_clean' | 'request_changes';
export type PushReanalysisMode = 'version_change' | 'never' | 'always';

export interface PushAnalysisConfig {
  enabled: boolean;
  repositories: string[];
  branches: string[];
  minimum_severity: Severity;
  fail_check_on: Severity | 'none';
  ai: { enabled: boolean };
  max_changed_files: number;
  max_retrieved_content: number;
  max_commit_range: number;
  duplicate_suppression: boolean;
  check_annotation_limit: number;
  reanalysis: PushReanalysisMode;
}

export interface ReactionConfig {
  enabled: boolean;
  pull_requests: {
    enabled: boolean;
    in_progress: ReactionSetting;
    approved: ReactionSetting;
    denied: ReactionSetting;
    warning: ReactionSetting;
    remove_previous: boolean;
  };
  issues: {
    enabled: boolean;
    in_progress: ReactionSetting;
    classified: ReactionSetting;
    uncertain: ReactionSetting;
  };
  review_decisions: {
    mode: ReviewDecisionMode;
    approve_when_clean: boolean;
    request_changes_on_high_severity: boolean;
  };
}

export interface ProtocolConfig {
  version: 1;
  general: {
    enabled: boolean;
    log_level: 'debug' | 'info' | 'warn' | 'error';
  };
  repository_guidance: string;
  pull_requests: {
    enabled: boolean;
    review: {
      categories: Category[];
      minimum_severity: Severity;
      duplicate_suppression: boolean;
      false_positive_fingerprints: string[];
      policy: ReviewPolicy;
      request_changes_on: Severity;
      fail_check_on: Severity | 'none';
      max_inline_comments: number;
      max_context_files: number;
      context_char_budget: number;
      secret_scan: { enabled: boolean };
      pattern_scan: { enabled: boolean };
      semgrep: { enabled: boolean; config: string; timeout_ms: number };
      dependency_scan: { enabled: boolean; endpoint: string };
      include_existing_checks: boolean;
    };
    ai: AIConfig;
  };
  push_analysis: PushAnalysisConfig;
  issues: {
    enabled: boolean;
    triggers: ['opened'];
    existing_issues: {
      modify: false;
      backfill: false;
      reclassify: false;
    };
    classification: {
      minimum_confidence: number;
      medium_confidence: number;
      allow_multiple_labels: boolean;
      create_missing_labels: boolean;
      post_comment: boolean;
      max_labels: number;
      max_issue_age_minutes: number;
      max_issue_chars: number;
    };
    triage: {
      enabled: boolean;
      max_context_files: number;
      context_char_budget: number;
      max_comments: number;
      max_issue_chars: number;
      max_related_items: number;
    };
    labels: Record<string, LabelConfig>;
  };
  reactions: ReactionConfig;
  repository_intelligence: {
    enabled: boolean;
    recurring_issue_detection: boolean;
    recurring_review_detection: boolean;
    publish_report: boolean;
    lookback_days: number;
    max_issues: number;
    max_prs: number;
    max_comment_lookups: number;
    min_similarity: number;
  };
  security: {
    least_privilege: true;
    validate_inputs: true;
    protect_secrets: true;
  };
}

const PROVIDERS = ['openrouter', 'groq', 'nvidia', 'custom'] as const;
const BROAD_LABEL_NAMES = new Set([
  'bug',
  'enhancement',
  'security',
  'performance',
  'documentation',
  'configuration',
  'compatibility',
  'question'
]);

export function defaultConfig(): ProtocolConfig {
  return {
    version: 1,
    general: {
      enabled: true,
      log_level: 'info'
    },
    repository_guidance: '',
    pull_requests: {
      enabled: true,
      review: {
        categories: [...CATEGORIES],
        minimum_severity: 'low',
        duplicate_suppression: true,
        false_positive_fingerprints: [],
        policy: 'comment',
        request_changes_on: 'high',
        fail_check_on: 'high',
        max_inline_comments: 30,
        max_context_files: 12,
        context_char_budget: 60_000,
        secret_scan: { enabled: true },
        pattern_scan: { enabled: true },
        semgrep: { enabled: true, config: 'auto', timeout_ms: 120_000 },
        dependency_scan: { enabled: true, endpoint: 'https://api.osv.dev/v1/querybatch' },
        include_existing_checks: true
      },
      ai: {
        enabled: true,
        provider: 'openrouter',
        model: 'auto',
        allow_paid_models: false,
        free_only: true,
        priority: ['openrouter', 'groq'],
        fallback: ['groq'],
        providers: {},
        timeout_ms: 45_000,
        max_retries: 2,
        max_retry_delay_ms: 5_000,
        structured_retries: 1,
        min_confidence: 0.6,
        max_output_tokens: 4_000,
        max_context_chars: 60_000,
        max_concurrency: 2,
        cache: { enabled: true, ttl_ms: 300_000, max_entries: 50 },
        fallback_behavior: 'next_provider',
        operations: {
          review: { enabled: true },
          issues: { enabled: true },
          intelligence: { enabled: true },
          push: { enabled: true },
          triage: { enabled: true }
        }
      }
    },
    push_analysis: {
      enabled: true,
      repositories: ['XiONDiGiTaL/EmblemWeave'],
      branches: ['main'],
      minimum_severity: 'low',
      fail_check_on: 'high',
      ai: { enabled: true },
      max_changed_files: 300,
      max_retrieved_content: 2_000_000,
      max_commit_range: 250,
      duplicate_suppression: true,
      check_annotation_limit: 50,
      reanalysis: 'version_change'
    },
    issues: {
      enabled: true,
      triggers: ['opened'],
      existing_issues: { modify: false, backfill: false, reclassify: false },
      classification: {
        minimum_confidence: 0.85,
        medium_confidence: 0.6,
        allow_multiple_labels: true,
        create_missing_labels: false,
        post_comment: true,
        max_labels: 3,
        max_issue_age_minutes: 1_440,
        max_issue_chars: 12_000
      },
      triage: {
        enabled: true,
        max_context_files: 12,
        context_char_budget: 80_000,
        max_comments: 30,
        max_issue_chars: 20_000,
        max_related_items: 10
      },
      labels: {
        crash: { description: 'Application crashes or terminates unexpectedly', broad: false },
        'launch-failure': { description: 'Application or game fails to launch', broad: false },
        bug: { description: 'Functional defect', broad: true },
        enhancement: { description: 'Feature request', broad: true },
        ui: { description: 'User interface issue', broad: false },
        security: { description: 'Security vulnerability', broad: true },
        performance: { description: 'Performance or responsiveness issue', broad: true },
        installation: { description: 'Installation or setup problem', broad: false },
        compatibility: { description: 'Compatibility issue', broad: true },
        configuration: { description: 'Settings or configuration issue', broad: true },
        documentation: { description: 'Documentation issue', broad: true }
      }
    },
    reactions: {
      enabled: true,
      pull_requests: {
        enabled: true,
        in_progress: 'eyes',
        approved: 'white_check_mark',
        denied: 'x',
        warning: 'warning',
        remove_previous: true
      },
      issues: {
        enabled: true,
        in_progress: 'eyes',
        classified: 'white_check_mark',
        uncertain: 'warning'
      },
      review_decisions: {
        mode: 'comment_only',
        approve_when_clean: false,
        request_changes_on_high_severity: false
      }
    },
    repository_intelligence: {
      enabled: true,
      recurring_issue_detection: true,
      recurring_review_detection: true,
      publish_report: false,
      lookback_days: 180,
      max_issues: 200,
      max_prs: 50,
      max_comment_lookups: 100,
      min_similarity: 0.35
    },
    security: {
      least_privilege: true,
      validate_inputs: true,
      protect_secrets: true
    }
  };
}

function fail(path: string, message: string): never {
  throw new ConfigError(`${path}: ${message}`);
}

function section(value: unknown, path: string): Record<string, unknown> {
  if (value === undefined || value === null) return {};
  if (!isRecord(value)) fail(path, 'must be a mapping');
  return value;
}
function rejectUnknown(value: Record<string, unknown>, allowed: string[], path: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) fail(`${path}.${key}`, `unknown configuration key (allowed: ${allowed.join(', ')})`);
  }
}

function booleanAt(value: unknown, path: string, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') fail(path, 'must be true or false');
  return value;
}

function numberAt(
  value: unknown,
  path: string,
  fallback: number,
  minimum: number,
  maximum: number,
  integer = false
): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value)) fail(path, 'must be a number');
  if (integer && !Number.isInteger(value)) fail(path, 'must be an integer');
  if (value < minimum || value > maximum) fail(path, `must be between ${minimum} and ${maximum}`);
  return value;
}

function stringAt(value: unknown, path: string, fallback: string, pattern?: RegExp): string {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || value.trim() === '') fail(path, 'must be a non-empty string');
  if (pattern && !pattern.test(value)) fail(path, 'contains unsupported characters');
  return value;
}

function enumAt<T extends string>(
  value: unknown,
  path: string,
  fallback: T,
  allowed: readonly T[]
): T {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || !allowed.includes(value as T)) {
    fail(path, `must be one of: ${allowed.join(', ')}`);
  }
  return value as T;
}

function configStringArray(
  value: unknown,
  path: string,
  fallback: string[],
  pattern?: RegExp
): string[] {
  if (value === undefined) return [...fallback];
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || item.trim() === '')) {
    fail(path, 'must be a list of non-empty strings');
  }
  if (pattern && value.some((item) => !pattern.test(item as string))) {
    fail(path, 'contains unsupported characters');
  }
  return [...new Set((value as string[]).map((item) => item.trim()))];
}

function validateBaseUrl(value: unknown, path: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.trim() === '') fail(path, 'must be a non-empty URL string');
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    fail(path, 'must be a valid absolute URL');
  }
  const local = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '::1';
  if (parsed.protocol !== 'https:' && !(local && parsed.protocol === 'http:')) {
    fail(path, 'must use https (http is allowed only for localhost)');
  }
  return value.replace(/\/+$/, '');
}

function mapLabelConfig(value: unknown, path: string): Record<string, LabelConfig> {
  if (!isRecord(value)) fail(path, 'must be a mapping of label names to settings');
  const result: Record<string, LabelConfig> = {};
  for (const [name, raw] of Object.entries(value)) {
    if (!/^[A-Za-z0-9][A-Za-z0-9 ._:-]{0,49}$/.test(name)) {
      fail(`${path}.${name}`, 'is not a valid GitHub label name');
    }
    const settings = section(raw, `${path}.${name}`);
    rejectUnknown(settings, ['description', 'broad'], `${path}.${name}`);
    if (settings.description !== undefined && typeof settings.description !== 'string') {
      fail(`${path}.${name}.description`, 'must be a string');
    }
    if (settings.broad !== undefined && typeof settings.broad !== 'boolean') {
      fail(`${path}.${name}.broad`, 'must be true or false');
    }
    result[name] = {
      ...(settings.description !== undefined ? { description: settings.description as string } : {}),
      broad: settings.broad !== undefined ? (settings.broad as boolean) : BROAD_LABEL_NAMES.has(name.toLowerCase())
    };
  }
  return result;
}

export function validateConfig(raw: unknown): ProtocolConfig {
  const config = defaultConfig();
  if (raw === undefined || raw === null) return config;
  const root = section(raw, 'config');
  rejectUnknown(
    root,
    [
      'version',
      'general',
      'repository_guidance',
      'pull_requests',
      'push_analysis',
      'issues',
      'reactions',
      'repository_intelligence',
      'security'
    ],
    'config'
  );

  if (root.version !== undefined && root.version !== 1) {
    fail('version', 'only configuration version 1 is supported');
  }
  config.version = 1;

  const general = section(root.general, 'general');
  rejectUnknown(general, ['enabled', 'log_level'], 'general');
  config.general.enabled = booleanAt(general.enabled, 'general.enabled', config.general.enabled);
  config.general.log_level = enumAt(
    general.log_level,
    'general.log_level',
    config.general.log_level,
    ['debug', 'info', 'warn', 'error']
  );

  if (root.repository_guidance !== undefined) {
    if (typeof root.repository_guidance !== 'string') {
      fail('repository_guidance', 'must be a string');
    }
    if (root.repository_guidance.length > 12_000) {
      fail('repository_guidance', 'must be 12000 characters or fewer');
    }
    config.repository_guidance = root.repository_guidance.trim();
  }

  const pr = section(root.pull_requests, 'pull_requests');
  rejectUnknown(pr, ['enabled', 'review', 'ai'], 'pull_requests');
  config.pull_requests.enabled = booleanAt(pr.enabled, 'pull_requests.enabled', true);

  const review = section(pr.review, 'pull_requests.review');
  rejectUnknown(
    review,
    [
      'categories',
      'minimum_severity',
      'duplicate_suppression',
      'false_positive_fingerprints',
      'policy',
      'request_changes_on',
      'fail_check_on',
      'max_inline_comments',
      'max_context_files',
      'context_char_budget',
      'secret_scan',
      'pattern_scan',
      'semgrep',
      'dependency_scan',
      'include_existing_checks'
    ],
    'pull_requests.review'
  );
  const categoryList = configStringArray(
    review.categories,
    'pull_requests.review.categories',
    [...CATEGORIES]
  );
  if (categoryList.length === 0 || categoryList.some((item) => !CATEGORIES.includes(item as Category))) {
    fail('pull_requests.review.categories', `must contain only: ${CATEGORIES.join(', ')}`);
  }
  config.pull_requests.review.categories = categoryList as Category[];
  config.pull_requests.review.minimum_severity = enumAt(
    review.minimum_severity,
    'pull_requests.review.minimum_severity',
    'low',
    SEVERITIES
  );
  config.pull_requests.review.duplicate_suppression = booleanAt(
    review.duplicate_suppression,
    'pull_requests.review.duplicate_suppression',
    true
  );
  config.pull_requests.review.false_positive_fingerprints = configStringArray(
    review.false_positive_fingerprints,
    'pull_requests.review.false_positive_fingerprints',
    [],
    /^[a-f0-9]{8,64}$/i
  ).map((fingerprint) => fingerprint.toLowerCase());
  config.pull_requests.review.policy = enumAt<ReviewPolicy>(
    review.policy,
    'pull_requests.review.policy',
    'comment',
    ['comment', 'approve_when_clean', 'request_changes']
  );
  config.pull_requests.review.request_changes_on = enumAt(
    review.request_changes_on,
    'pull_requests.review.request_changes_on',
    'high',
    SEVERITIES
  );
  config.pull_requests.review.fail_check_on = enumAt(
    review.fail_check_on,
    'pull_requests.review.fail_check_on',
    'high',
    ['none', ...SEVERITIES] as const
  );
  config.pull_requests.review.max_inline_comments = numberAt(
    review.max_inline_comments,
    'pull_requests.review.max_inline_comments',
    30,
    0,
    100,
    true
  );
  config.pull_requests.review.max_context_files = numberAt(
    review.max_context_files,
    'pull_requests.review.max_context_files',
    12,
    0,
    50,
    true
  );
  config.pull_requests.review.context_char_budget = numberAt(
    review.context_char_budget,
    'pull_requests.review.context_char_budget',
    60_000,
    2_000,
    400_000,
    true
  );

  const secretScan = section(review.secret_scan, 'pull_requests.review.secret_scan');
  rejectUnknown(secretScan, ['enabled'], 'pull_requests.review.secret_scan');
  config.pull_requests.review.secret_scan.enabled = booleanAt(
    secretScan.enabled,
    'pull_requests.review.secret_scan.enabled',
    true
  );
  const patternScan = section(review.pattern_scan, 'pull_requests.review.pattern_scan');
  rejectUnknown(patternScan, ['enabled'], 'pull_requests.review.pattern_scan');
  config.pull_requests.review.pattern_scan.enabled = booleanAt(
    patternScan.enabled,
    'pull_requests.review.pattern_scan.enabled',
    true
  );
  const semgrep = section(review.semgrep, 'pull_requests.review.semgrep');
  rejectUnknown(semgrep, ['enabled', 'config', 'timeout_ms'], 'pull_requests.review.semgrep');
  config.pull_requests.review.semgrep.enabled = booleanAt(
    semgrep.enabled,
    'pull_requests.review.semgrep.enabled',
    true
  );
  config.pull_requests.review.semgrep.config = stringAt(
    semgrep.config,
    'pull_requests.review.semgrep.config',
    'auto',
    /^[A-Za-z0-9_./:@-]+$/
  );
  config.pull_requests.review.semgrep.timeout_ms = numberAt(
    semgrep.timeout_ms,
    'pull_requests.review.semgrep.timeout_ms',
    120_000,
    1_000,
    600_000,
    true
  );
  const dependencyScan = section(review.dependency_scan, 'pull_requests.review.dependency_scan');
  rejectUnknown(dependencyScan, ['enabled', 'endpoint'], 'pull_requests.review.dependency_scan');
  config.pull_requests.review.dependency_scan.enabled = booleanAt(
    dependencyScan.enabled,
    'pull_requests.review.dependency_scan.enabled',
    true
  );
  const osvEndpoint = validateBaseUrl(
    dependencyScan.endpoint,
    'pull_requests.review.dependency_scan.endpoint'
  );
  if (osvEndpoint) config.pull_requests.review.dependency_scan.endpoint = osvEndpoint;
  config.pull_requests.review.include_existing_checks = booleanAt(
    review.include_existing_checks,
    'pull_requests.review.include_existing_checks',
    true
  );

  const ai = section(pr.ai, 'pull_requests.ai');
  rejectUnknown(
    ai,
    [
      'enabled',
      'provider',
      'model',
      'allow_paid_models',
      'fallback',
      'timeout_ms',
      'max_retries',
      'max_retry_delay_ms',
      'structured_retries',
      'min_confidence',
      'max_output_tokens',
      'base_url',
      'api_key_env',
      'free_only',
      'priority',
      'providers',
      'max_context_chars',
      'max_concurrency',
      'cache',
      'fallback_behavior',
      'operations'
    ],
    'pull_requests.ai'
  );
  config.pull_requests.ai.enabled = booleanAt(ai.enabled, 'pull_requests.ai.enabled', true);
  config.pull_requests.ai.provider = enumAt(
    ai.provider,
    'pull_requests.ai.provider',
    'openrouter',
    PROVIDERS
  );
  config.pull_requests.ai.model = stringAt(ai.model, 'pull_requests.ai.model', 'auto', /^[A-Za-z0-9._:/@-]+$/);
  if (ai.allow_paid_models !== undefined) {
    if (booleanAt(ai.allow_paid_models, 'pull_requests.ai.allow_paid_models', false)) {
      fail(
        'pull_requests.ai.allow_paid_models',
        'must be false; paid models are blocked by the mandatory free-only inference policy'
      );
    }
  }
  config.pull_requests.ai.allow_paid_models = false;
  if (ai.free_only !== undefined && ai.free_only !== true) {
    fail('pull_requests.ai.free_only', 'must be true; free-only inference enforcement cannot be disabled');
  }
  config.pull_requests.ai.free_only = true;
  const fallback = configStringArray(ai.fallback, 'pull_requests.ai.fallback', ['groq']);
  if (fallback.some((item) => !PROVIDERS.includes(item as (typeof PROVIDERS)[number]))) {
    fail('pull_requests.ai.fallback', `must contain only: ${PROVIDERS.join(', ')}`);
  }
  config.pull_requests.ai.fallback = fallback.filter((item) => item !== config.pull_requests.ai.provider);
  if (ai.priority !== undefined) {
    const priority = configStringArray(ai.priority, 'pull_requests.ai.priority', []);
    if (priority.length === 0) fail('pull_requests.ai.priority', 'must list at least one provider');
    if (priority.some((item) => !PROVIDERS.includes(item as (typeof PROVIDERS)[number]))) {
      fail('pull_requests.ai.priority', `must contain only: ${PROVIDERS.join(', ')}`);
    }
    config.pull_requests.ai.priority = priority;
  } else {
    config.pull_requests.ai.priority = [config.pull_requests.ai.provider, ...config.pull_requests.ai.fallback];
  }
  const providerSettings = section(ai.providers, 'pull_requests.ai.providers');
  rejectUnknown(providerSettings, [...PROVIDERS], 'pull_requests.ai.providers');
  config.pull_requests.ai.providers = {};
  for (const name of PROVIDERS) {
    const rawProvider = providerSettings[name];
    if (rawProvider === undefined) continue;
    const path = `pull_requests.ai.providers.${name}`;
    const settings = section(rawProvider, path);
    rejectUnknown(settings, ['enabled', 'model', 'base_url', 'api_key_env', 'free_confirmed'], path);
    const parsed: AIProviderConfig = {
      enabled: booleanAt(settings.enabled, `${path}.enabled`, true)
    };
    if (settings.model !== undefined) {
      parsed.model = stringAt(settings.model, `${path}.model`, 'auto', /^[A-Za-z0-9._:/@-]+$/);
    }
    if (settings.base_url !== undefined) {
      parsed.base_url = validateBaseUrl(settings.base_url, `${path}.base_url`);
    }
    if (settings.api_key_env !== undefined) {
      parsed.api_key_env = stringAt(
        settings.api_key_env,
        `${path}.api_key_env`,
        'PROTOCOL_AI_API_KEY',
        /^[A-Z][A-Z0-9_]{2,63}$/
      );
    }
    if (settings.free_confirmed !== undefined) {
      parsed.free_confirmed = booleanAt(settings.free_confirmed, `${path}.free_confirmed`, false);
    }
    config.pull_requests.ai.providers[name] = parsed;
  }
  config.pull_requests.ai.timeout_ms = numberAt(
    ai.timeout_ms,
    'pull_requests.ai.timeout_ms',
    45_000,
    1_000,
    300_000,
    true
  );
  config.pull_requests.ai.max_retries = numberAt(
    ai.max_retries,
    'pull_requests.ai.max_retries',
    2,
    0,
    5,
    true
  );
  config.pull_requests.ai.max_retry_delay_ms = numberAt(
    ai.max_retry_delay_ms,
    'pull_requests.ai.max_retry_delay_ms',
    5_000,
    0,
    60_000,
    true
  );
  config.pull_requests.ai.structured_retries = numberAt(
    ai.structured_retries,
    'pull_requests.ai.structured_retries',
    1,
    0,
    3,
    true
  );
  config.pull_requests.ai.min_confidence = numberAt(
    ai.min_confidence,
    'pull_requests.ai.min_confidence',
    0.6,
    0,
    1
  );
  config.pull_requests.ai.max_output_tokens = numberAt(
    ai.max_output_tokens,
    'pull_requests.ai.max_output_tokens',
    4_000,
    256,
    32_000,
    true
  );
  const baseUrl = validateBaseUrl(ai.base_url, 'pull_requests.ai.base_url');
  if (baseUrl) config.pull_requests.ai.base_url = baseUrl;
  if (ai.api_key_env !== undefined) {
    config.pull_requests.ai.api_key_env = stringAt(
      ai.api_key_env,
      'pull_requests.ai.api_key_env',
      'PROTOCOL_AI_API_KEY',
      /^[A-Z][A-Z0-9_]{2,63}$/
    );
  }
  config.pull_requests.ai.max_context_chars = numberAt(
    ai.max_context_chars,
    'pull_requests.ai.max_context_chars',
    60_000,
    2_000,
    400_000,
    true
  );
  config.pull_requests.ai.max_concurrency = numberAt(
    ai.max_concurrency,
    'pull_requests.ai.max_concurrency',
    2,
    1,
    10,
    true
  );
  const cache = section(ai.cache, 'pull_requests.ai.cache');
  rejectUnknown(cache, ['enabled', 'ttl_ms', 'max_entries'], 'pull_requests.ai.cache');
  config.pull_requests.ai.cache.enabled = booleanAt(
    cache.enabled,
    'pull_requests.ai.cache.enabled',
    true
  );
  config.pull_requests.ai.cache.ttl_ms = numberAt(
    cache.ttl_ms,
    'pull_requests.ai.cache.ttl_ms',
    300_000,
    0,
    3_600_000,
    true
  );
  config.pull_requests.ai.cache.max_entries = numberAt(
    cache.max_entries,
    'pull_requests.ai.cache.max_entries',
    50,
    1,
    500,
    true
  );
  config.pull_requests.ai.fallback_behavior = enumAt(
    ai.fallback_behavior,
    'pull_requests.ai.fallback_behavior',
    'next_provider',
    ['next_provider', 'fail']
  );

  const operations = section(ai.operations, 'pull_requests.ai.operations');
  rejectUnknown(operations, ['review', 'issues', 'intelligence', 'push', 'triage'], 'pull_requests.ai.operations');
  for (const operationName of ['review', 'issues', 'intelligence', 'push', 'triage'] as const) {
    const path = `pull_requests.ai.operations.${operationName}`;
    const rawOperation = operations[operationName];
    if (rawOperation === undefined) continue;
    const op = section(rawOperation, path);
    rejectUnknown(
      op,
      [
        'enabled',
        'model',
        'timeout_ms',
        'max_retries',
        'max_retry_delay_ms',
        'structured_retries',
        'max_output_tokens',
        'max_context_chars'
      ],
      path
    );
    const parsed: AIOperationConfig = {
      enabled: booleanAt(op.enabled, `${path}.enabled`, true)
    };
    if (op.model !== undefined) {
      parsed.model = stringAt(op.model, `${path}.model`, 'auto', /^[A-Za-z0-9._:/@-]+$/);
    }
    if (op.timeout_ms !== undefined) {
      parsed.timeout_ms = numberAt(op.timeout_ms, `${path}.timeout_ms`, 45_000, 1_000, 300_000, true);
    }
    if (op.max_retries !== undefined) {
      parsed.max_retries = numberAt(op.max_retries, `${path}.max_retries`, 2, 0, 5, true);
    }
    if (op.max_retry_delay_ms !== undefined) {
      parsed.max_retry_delay_ms = numberAt(
        op.max_retry_delay_ms,
        `${path}.max_retry_delay_ms`,
        5_000,
        0,
        60_000,
        true
      );
    }
    if (op.structured_retries !== undefined) {
      parsed.structured_retries = numberAt(
        op.structured_retries,
        `${path}.structured_retries`,
        1,
        0,
        3,
        true
      );
    }
    if (op.max_output_tokens !== undefined) {
      parsed.max_output_tokens = numberAt(
        op.max_output_tokens,
        `${path}.max_output_tokens`,
        4_000,
        256,
        32_000,
        true
      );
    }
    if (op.max_context_chars !== undefined) {
      parsed.max_context_chars = numberAt(
        op.max_context_chars,
        `${path}.max_context_chars`,
        60_000,
        2_000,
        400_000,
        true
      );
    }
    config.pull_requests.ai.operations[operationName] = parsed;
  }

  if (
    config.pull_requests.ai.provider === 'custom' &&
    !config.pull_requests.ai.base_url &&
    !config.pull_requests.ai.providers.custom?.base_url
  ) {
    fail('pull_requests.ai.base_url', 'is required when provider is custom');
  }

  const push = section(root.push_analysis, 'push_analysis');
  rejectUnknown(
    push,
    [
      'enabled',
      'repositories',
      'branches',
      'minimum_severity',
      'fail_check_on',
      'ai',
      'max_changed_files',
      'max_retrieved_content',
      'max_commit_range',
      'duplicate_suppression',
      'check_annotation_limit',
      'reanalysis'
    ],
    'push_analysis'
  );
  config.push_analysis.enabled = booleanAt(push.enabled, 'push_analysis.enabled', true);
  const repositories = configStringArray(
    push.repositories,
    'push_analysis.repositories',
    ['XiONDiGiTaL/EmblemWeave'],
    /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
  );
  if (repositories.length === 0) fail('push_analysis.repositories', 'must list at least one repository');
  config.push_analysis.repositories = repositories;
  const branches = configStringArray(
    push.branches,
    'push_analysis.branches',
    ['main'],
    /^[A-Za-z0-9._/-]+$/
  );
  if (branches.length === 0) fail('push_analysis.branches', 'must list at least one branch');
  config.push_analysis.branches = branches;
  config.push_analysis.minimum_severity = enumAt(
    push.minimum_severity,
    'push_analysis.minimum_severity',
    'low',
    SEVERITIES
  );
  config.push_analysis.fail_check_on = enumAt(
    push.fail_check_on,
    'push_analysis.fail_check_on',
    'high',
    ['none', ...SEVERITIES] as const
  );
  const pushAi = section(push.ai, 'push_analysis.ai');
  rejectUnknown(pushAi, ['enabled'], 'push_analysis.ai');
  config.push_analysis.ai.enabled = booleanAt(pushAi.enabled, 'push_analysis.ai.enabled', true);
  config.push_analysis.max_changed_files = numberAt(
    push.max_changed_files,
    'push_analysis.max_changed_files',
    300,
    0,
    2_000,
    true
  );
  config.push_analysis.max_retrieved_content = numberAt(
    push.max_retrieved_content,
    'push_analysis.max_retrieved_content',
    2_000_000,
    1_000,
    5_000_000,
    true
  );
  config.push_analysis.max_commit_range = numberAt(
    push.max_commit_range,
    'push_analysis.max_commit_range',
    250,
    1,
    1_000,
    true
  );
  config.push_analysis.duplicate_suppression = booleanAt(
    push.duplicate_suppression,
    'push_analysis.duplicate_suppression',
    true
  );
  config.push_analysis.check_annotation_limit = numberAt(
    push.check_annotation_limit,
    'push_analysis.check_annotation_limit',
    50,
    0,
    50,
    true
  );
  config.push_analysis.reanalysis = enumAt<PushReanalysisMode>(
    push.reanalysis,
    'push_analysis.reanalysis',
    'version_change',
    ['version_change', 'never', 'always']
  );

  const issues = section(root.issues, 'issues');
  rejectUnknown(issues, ['enabled', 'triggers', 'existing_issues', 'classification', 'triage', 'labels'], 'issues');
  config.issues.enabled = booleanAt(issues.enabled, 'issues.enabled', true);
  const triggers = configStringArray(issues.triggers, 'issues.triggers', ['opened']);
  if (triggers.length !== 1 || triggers[0] !== 'opened') {
    fail('issues.triggers', 'only "opened" is supported; existing issues must never be reclassified');
  }
  config.issues.triggers = ['opened'];
  const existing = section(issues.existing_issues, 'issues.existing_issues');
  rejectUnknown(existing, ['modify', 'backfill', 'reclassify'], 'issues.existing_issues');
  for (const key of ['modify', 'backfill', 'reclassify'] as const) {
    if (existing[key] !== undefined && existing[key] !== false) {
      fail(`issues.existing_issues.${key}`, 'must be false; PRØTOCOL never modifies existing issues');
    }
  }
  const classification = section(issues.classification, 'issues.classification');
  rejectUnknown(
    classification,
    [
      'minimum_confidence',
      'medium_confidence',
      'allow_multiple_labels',
      'create_missing_labels',
      'post_comment',
      'max_labels',
      'max_issue_age_minutes',
      'max_issue_chars'
    ],
    'issues.classification'
  );
  config.issues.classification.minimum_confidence = numberAt(
    classification.minimum_confidence,
    'issues.classification.minimum_confidence',
    0.85,
    0,
    1
  );
  config.issues.classification.medium_confidence = numberAt(
    classification.medium_confidence,
    'issues.classification.medium_confidence',
    0.6,
    0,
    1
  );
  if (config.issues.classification.medium_confidence > config.issues.classification.minimum_confidence) {
    fail(
      'issues.classification.medium_confidence',
      'must not be greater than minimum_confidence'
    );
  }
  config.issues.classification.allow_multiple_labels = booleanAt(
    classification.allow_multiple_labels,
    'issues.classification.allow_multiple_labels',
    true
  );
  config.issues.classification.create_missing_labels = booleanAt(
    classification.create_missing_labels,
    'issues.classification.create_missing_labels',
    false
  );
  config.issues.classification.post_comment = booleanAt(
    classification.post_comment,
    'issues.classification.post_comment',
    true
  );
  config.issues.classification.max_labels = numberAt(
    classification.max_labels,
    'issues.classification.max_labels',
    3,
    1,
    10,
    true
  );
  config.issues.classification.max_issue_age_minutes = numberAt(
    classification.max_issue_age_minutes,
    'issues.classification.max_issue_age_minutes',
    1_440,
    1,
    100_000,
    true
  );
  config.issues.classification.max_issue_chars = numberAt(
    classification.max_issue_chars,
    'issues.classification.max_issue_chars',
    12_000,
    500,
    50_000,
    true
  );
  const triage = section(issues.triage, 'issues.triage');
  rejectUnknown(
    triage,
    ['enabled', 'max_context_files', 'context_char_budget', 'max_comments', 'max_issue_chars', 'max_related_items'],
    'issues.triage'
  );
  config.issues.triage.enabled = booleanAt(triage.enabled, 'issues.triage.enabled', true);
  config.issues.triage.max_context_files = numberAt(
    triage.max_context_files,
    'issues.triage.max_context_files',
    12,
    1,
    40,
    true
  );
  config.issues.triage.context_char_budget = numberAt(
    triage.context_char_budget,
    'issues.triage.context_char_budget',
    80_000,
    4_000,
    300_000,
    true
  );
  config.issues.triage.max_comments = numberAt(
    triage.max_comments,
    'issues.triage.max_comments',
    30,
    0,
    100,
    true
  );
  config.issues.triage.max_issue_chars = numberAt(
    triage.max_issue_chars,
    'issues.triage.max_issue_chars',
    20_000,
    1_000,
    60_000,
    true
  );
  config.issues.triage.max_related_items = numberAt(
    triage.max_related_items,
    'issues.triage.max_related_items',
    10,
    1,
    30,
    true
  );
  if (issues.labels !== undefined) {
    config.issues.labels = mapLabelConfig(issues.labels, 'issues.labels');
  }

  const reactions = section(root.reactions, 'reactions');
  rejectUnknown(reactions, ['enabled', 'pull_requests', 'issues', 'review_decisions'], 'reactions');
  config.reactions.enabled = booleanAt(reactions.enabled, 'reactions.enabled', true);

  const reactionPr = section(reactions.pull_requests, 'reactions.pull_requests');
  rejectUnknown(
    reactionPr,
    ['enabled', 'in_progress', 'approved', 'denied', 'warning', 'remove_previous'],
    'reactions.pull_requests'
  );
  config.reactions.pull_requests.enabled = booleanAt(
    reactionPr.enabled,
    'reactions.pull_requests.enabled',
    true
  );
  config.reactions.pull_requests.in_progress = enumAt<ReactionSetting>(
    reactionPr.in_progress,
    'reactions.pull_requests.in_progress',
    'eyes',
    REACTION_SETTINGS
  );
  config.reactions.pull_requests.approved = enumAt<ReactionSetting>(
    reactionPr.approved,
    'reactions.pull_requests.approved',
    'white_check_mark',
    REACTION_SETTINGS
  );
  config.reactions.pull_requests.denied = enumAt<ReactionSetting>(
    reactionPr.denied,
    'reactions.pull_requests.denied',
    'x',
    REACTION_SETTINGS
  );
  config.reactions.pull_requests.warning = enumAt<ReactionSetting>(
    reactionPr.warning,
    'reactions.pull_requests.warning',
    'warning',
    REACTION_SETTINGS
  );
  config.reactions.pull_requests.remove_previous = booleanAt(
    reactionPr.remove_previous,
    'reactions.pull_requests.remove_previous',
    true
  );

  const reactionIssues = section(reactions.issues, 'reactions.issues');
  rejectUnknown(
    reactionIssues,
    ['enabled', 'in_progress', 'classified', 'uncertain'],
    'reactions.issues'
  );
  config.reactions.issues.enabled = booleanAt(reactionIssues.enabled, 'reactions.issues.enabled', true);
  config.reactions.issues.in_progress = enumAt<ReactionSetting>(
    reactionIssues.in_progress,
    'reactions.issues.in_progress',
    'eyes',
    REACTION_SETTINGS
  );
  config.reactions.issues.classified = enumAt<ReactionSetting>(
    reactionIssues.classified,
    'reactions.issues.classified',
    'white_check_mark',
    REACTION_SETTINGS
  );
  config.reactions.issues.uncertain = enumAt<ReactionSetting>(
    reactionIssues.uncertain,
    'reactions.issues.uncertain',
    'warning',
    REACTION_SETTINGS
  );

  const decisions = section(reactions.review_decisions, 'reactions.review_decisions');
  rejectUnknown(
    decisions,
    ['mode', 'approve_when_clean', 'request_changes_on_high_severity'],
    'reactions.review_decisions'
  );
  config.reactions.review_decisions.mode = enumAt<ReviewDecisionMode>(
    decisions.mode,
    'reactions.review_decisions.mode',
    'comment_only',
    ['comment_only', 'approve_when_clean', 'request_changes']
  );
  config.reactions.review_decisions.approve_when_clean = booleanAt(
    decisions.approve_when_clean,
    'reactions.review_decisions.approve_when_clean',
    false
  );
  config.reactions.review_decisions.request_changes_on_high_severity = booleanAt(
    decisions.request_changes_on_high_severity,
    'reactions.review_decisions.request_changes_on_high_severity',
    false
  );

  const intelligence = section(root.repository_intelligence, 'repository_intelligence');
  rejectUnknown(
    intelligence,
    [
      'enabled',
      'recurring_issue_detection',
      'recurring_review_detection',
      'publish_report',
      'lookback_days',
      'max_issues',
      'max_prs',
      'max_comment_lookups',
      'min_similarity'
    ],
    'repository_intelligence'
  );
  config.repository_intelligence.enabled = booleanAt(
    intelligence.enabled,
    'repository_intelligence.enabled',
    true
  );
  config.repository_intelligence.recurring_issue_detection = booleanAt(
    intelligence.recurring_issue_detection,
    'repository_intelligence.recurring_issue_detection',
    true
  );
  config.repository_intelligence.recurring_review_detection = booleanAt(
    intelligence.recurring_review_detection,
    'repository_intelligence.recurring_review_detection',
    true
  );
  config.repository_intelligence.publish_report = booleanAt(
    intelligence.publish_report,
    'repository_intelligence.publish_report',
    false
  );
  config.repository_intelligence.lookback_days = numberAt(
    intelligence.lookback_days,
    'repository_intelligence.lookback_days',
    180,
    1,
    3_650,
    true
  );
  config.repository_intelligence.max_issues = numberAt(
    intelligence.max_issues,
    'repository_intelligence.max_issues',
    200,
    1,
    1_000,
    true
  );
  config.repository_intelligence.max_prs = numberAt(
    intelligence.max_prs,
    'repository_intelligence.max_prs',
    50,
    1,
    500,
    true
  );
  config.repository_intelligence.max_comment_lookups = numberAt(
    intelligence.max_comment_lookups,
    'repository_intelligence.max_comment_lookups',
    100,
    0,
    500,
    true
  );
  config.repository_intelligence.min_similarity = numberAt(
    intelligence.min_similarity,
    'repository_intelligence.min_similarity',
    0.35,
    0,
    1
  );

  const security = section(root.security, 'security');
  rejectUnknown(security, ['least_privilege', 'validate_inputs', 'protect_secrets'], 'security');
  for (const key of ['least_privilege', 'validate_inputs', 'protect_secrets'] as const) {
    if (security[key] !== undefined && security[key] !== true) {
      fail(`security.${key}`, 'must be true; security protections cannot be disabled');
    }
  }

  return config;
}

export function parseConfigText(text: string): ProtocolConfig {
  if (text.trim() === '') return defaultConfig();
  let parsed: unknown;
  try {
    parsed = parseYaml(text);
  } catch (error) {
    throw new ConfigError(`Invalid YAML: ${error instanceof Error ? error.message : String(error)}`);
  }
  return validateConfig(parsed);
}

export function isBroadLabel(name: string, labels: Record<string, LabelConfig>): boolean {
  const configured = labels[name];
  if (configured?.broad !== undefined) return configured.broad;
  return BROAD_LABEL_NAMES.has(name.toLowerCase());
}
