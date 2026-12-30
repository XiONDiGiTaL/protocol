export type Severity = 'critical' | 'high' | 'medium' | 'low';
export type Category = 'correctness' | 'security' | 'performance' | 'maintainability' | 'testing';
export type FindingSource = 'deterministic' | 'ai';
export type FindingClassification = 'confirmed' | 'advisory';
export type FindingVerification = 'verified' | 'unverified';
export type ReviewPolicy = 'comment' | 'approve_when_clean' | 'request_changes';
export const SEVERITIES: readonly Severity[] = ['critical', 'high', 'medium', 'low'];
export const CATEGORIES: readonly Category[] = [
  'correctness',
  'security',
  'performance',
  'maintainability',
  'testing'
];

export function severityRank(severity: Severity): number {
  return SEVERITIES.indexOf(severity);
}
export function meetsSeverity(finding: Severity, threshold: Severity | 'none'): boolean {
  if (threshold === 'none') return false;
  return severityRank(finding) <= severityRank(threshold);
}

export interface ToolStatus {
  name: string;
  status: 'executed' | 'skipped' | 'failed';
  detail?: string;
  findings?: number;
}
export interface ProviderStatus {
  provider: string;
  model?: string;
  outcome:
    | 'success'
    | 'not_attempted'
    | 'missing_api_key'
    | 'paid_model_blocked'
    | 'unverified_model_blocked'
    | 'model_unavailable'
    | 'no_free_model'
    | 'rate_limited'
    | 'invalid_response'
    | 'timeout'
    | 'error';
  detail?: string;
  attempts?: number;
  cause?: 'provider' | 'configuration' | 'protocol';
}

export interface AIStatus {
  enabled: boolean;
  used: boolean;
  skipped?: boolean;
  detail?: string;
  providers: ProviderStatus[];
}

export interface RawFinding {
  source: FindingSource;
  category: Category;
  severity: Severity;
  path: string;
  line: number;
  endLine?: number;
  description: string;
  explanation: string;
  consequences: string;
  recommendation: string;
  suggestedPatch?: string;
  confidence: number;
  ruleId?: string;
  evidence?: string;
  classification?: FindingClassification;
  verification?: FindingVerification;
}

export interface Finding extends RawFinding {
  fingerprint: string;
  commitSha: string;
  inline?: boolean;
}
export type FindingState = 'new' | 'existing' | 'regression' | 'resolved' | 'persisting' | 'false_positive';

export interface ClassifiedFinding {
  finding: Finding;
  state: FindingState;
  previous?: ReviewStateFinding;
}

export interface ReviewStateFinding {
  fingerprint: string;
  source: FindingSource;
  category: Category;
  severity: Severity;
  path: string;
  line: number;
  endLine?: number;
  description: string;
  recommendation: string;
  confidence: number;
  ruleId?: string;
  firstSeenSha: string;
  lastSeenSha: string;
  status: 'open' | 'resolved' | 'false_positive';
  regression?: boolean;
  classification?: FindingClassification;
  verification?: FindingVerification;
}

export type ReviewOutcome = 'passed' | 'failed' | 'blocked' | 'incomplete';

export interface ReviewState {
  version: 1;
  headSha: string;
  reviewedAt: string;
  run: number;
  findings: ReviewStateFinding[];
  draft?: boolean;
}

export interface PushAnalysisState {
  version: 1;
  repository: string;
  branch: string;
  commitSha: string;
  analysisVersion: string;
  state: ReviewState;
}

export interface CheckAnnotation {
  path: string;
  start_line: number;
  end_line: number;
  annotation_level: 'notice' | 'warning' | 'failure';
  message: string;
  title?: string;
  raw_details?: string;
}

export interface ExistingCheck {
  name: string;
  status: string;
  conclusion: string | null;
  url?: string;
}

export interface IssueClassificationLabel {
  name: string;
  confidence: number;
  reason: string;
}
export interface IssueClassificationResult {
  labels: IssueClassificationLabel[];
  component: string;
  summary: string;
}

export interface IssueMarker {
  version: 1;
  issue: number;
  labels: string[];
  component?: string;
  summary?: string;
  classifiedAt: string;
  sha: string;
}

export interface RepositoryInfo {
  owner: string;
  repo: string;
  fullName: string;
  defaultBranch: string;
  private: boolean;
}

export interface PullRequestRepositoryRef {
  full_name: string | null;
  owner?: { login?: string } | null;
  id?: number;
}

export interface PullRequestInfo {
  number: number;
  title: string;
  body: string | null;
  state: string;
  draft: boolean;
  user: { login: string } | null;
  base: { ref: string; sha: string; repo: PullRequestRepositoryRef | null };
  head: { ref: string; sha: string; repo: PullRequestRepositoryRef | null };
  html_url: string;
  changed_files?: number;
  additions?: number;
  deletions?: number;
  labels?: Array<{ name: string }>;
  merged_at?: string | null;
  merged?: boolean;
}

export interface PullRequestFile {
  filename: string;
  previous_filename?: string;
  status: 'added' | 'modified' | 'removed' | 'renamed' | 'copied' | 'changed' | 'unchanged';
  additions: number;
  deletions: number;
  changes: number;
  patch?: string;
  blob_url?: string;
  raw_url?: string;
}

export interface CompareResult {
  status: 'ahead' | 'behind' | 'diverged' | 'identical';
  ahead_by: number;
  behind_by: number;
  total_commits: number;
  commits: RelatedCommit[];
  files: PullRequestFile[];
}

export interface CommitDetails {
  sha: string;
  parents: string[];
  message: string;
  files: PullRequestFile[];
  truncated: boolean;
}

export interface IssueInfo {
  number: number;
  title: string;
  body: string | null;
  state: string;
  labels: Array<{ name: string }>;
  created_at: string;
  updated_at: string;
  html_url: string;
  user: { login: string } | null;
  pull_request?: unknown;
}

export interface GitHubLabel {
  name: string;
  description?: string | null;
  color?: string;
}

export interface ReviewCommentInput {
  path: string;
  line: number;
  side: 'LEFT' | 'RIGHT';
  start_line?: number;
  start_side?: 'LEFT' | 'RIGHT';
  body: string;
}

export interface CreatedReview {
  id: number;
  html_url?: string;
  state?: string;
}

export interface GitHubReaction {
  id: number;
  content: string;
  user?: { login?: string; type?: string } | null;
}

export interface LinkedIssue {
  number: number;
  title: string;
  body: string;
  state: string;
  labels: string[];
  html_url: string;
}

export interface RelatedCommit {
  sha: string;
  message: string;
}

export interface RepoTreeEntry {
  path: string;
  type: 'blob' | 'tree' | 'commit';
  size?: number;
}
