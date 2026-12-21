import type { ProtocolConfig } from './config.js';
import type { GitHubClient } from './github.js';
import { toExistingCheck, fetchLinkedIssue } from './github.js';
import type { Logger } from './logger.js';
import {
  buildDiffIndex,
  normalizeRepoPath,
  type DiffIndex
} from './diff.js';
import type { ContextFileForPrompt } from './ai/review.js';
import type {
  ExistingCheck,
  LinkedIssue,
  PullRequestFile,
  PullRequestInfo,
  RelatedCommit,
  RepoTreeEntry,
  ReviewState
} from './types.js';
import {
  errorMessage,
  isProbablyBinaryPath,
  isSensitivePath,
  truncate,
  unique
} from './util.js';

export interface ReviewContext {
  pull: PullRequestInfo;
  files: PullRequestFile[];
  diff: DiffIndex;
  /** New-file content for changed files. Raw content; prompt construction redacts it. */
  changedContents: Map<string, string>;
  /** Changed lockfiles/requirements suitable for the OSV scanner. */
  dependencyManifests: Array<{ path: string; content: string }>;
  /** Relevant existing files retrieved from the base tree. */
  contextFiles: ContextFileForPrompt[];
  /** Manifest excerpts for the AI prompt only. */
  promptManifests: Array<{ path: string; content: string }>;
  linkedIssues: LinkedIssue[];
  commits: RelatedCommit[];
  checks: ExistingCheck[];
  previousState: ReviewState | null;
  skippedSensitive: string[];
  skippedBinaryFiles: string[];
  securitySensitiveChanges: string[];
  incompleteReasons: string[];
  blockedReasons: string[];
  headRepositoryNotes: string[];
  treeAvailable: boolean;
}

const MAX_CHANGED_CONTENT_FILES = 80;
const MAX_CHANGED_FILE_BYTES = 400_000;
const MAX_CONTEXT_FILE_BYTES = 80_000;
const MANIFEST_NAMES = new Set([
  'package.json',
  'pyproject.toml',
  'requirements.txt',
  'go.mod',
  'cargo.toml',
  'gemfile',
  'composer.json',
  'pom.xml',
  'build.gradle',
  'build.gradle.kts'
]);
const DEPENDENCY_MANIFEST_NAMES = new Set([
  'package-lock.json',
  'npm-shrinkwrap.json',
  'go.mod',
  'cargo.lock',
  'gemfile.lock'
]);

function isDependencyManifestPath(filePath: string): boolean {
  const base = filePath.split('/').pop()?.toLowerCase() ?? '';
  return DEPENDENCY_MANIFEST_NAMES.has(base) || /^requirements(?:[-_.].*)?\.txt$/i.test(base);
}

function extensionCandidates(base: string): string[] {
  const candidates: string[] = [];
  const hasExtension = /\.[A-Za-z0-9]+$/.test(base);
  const stem = hasExtension ? base.replace(/\.[^.]+$/, '') : base;
  for (const ext of ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.json', '.py', '.go', '.rs', '.rb', '.java', '.kt', '.css', '.scss']) {
    if (!hasExtension) candidates.push(`${base}${ext}`);
    candidates.push(`${stem}${ext}`);
  }
  for (const ext of ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs']) {
    candidates.push(`${base}/index${ext}`);
    candidates.push(`${stem}/index${ext}`);
  }
  return unique(candidates);
}

function resolveRelativeImport(fromPath: string, specifier: string): string[] {
  const fromDir = fromPath.includes('/') ? fromPath.slice(0, fromPath.lastIndexOf('/')) : '';
  const raw = normalizeRepoPath(fromDir ? `${fromDir}/${specifier}` : specifier);
  if (!raw) return [];
  return extensionCandidates(raw);
}

function parseLocalImports(fromPath: string, content: string): string[] {
  const candidates: string[] = [];
  const isJs = /\.[cm]?[jt]sx?$/i.test(fromPath);
  const isPython = /\.py$/i.test(fromPath);
  if (isJs) {
    const patterns = [
      /(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g,
      /require\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
      /import\s*\(\s*['"]([^'"]+)['"]\s*\)/g
    ];
    for (const regex of patterns) {
      let match: RegExpExecArray | null;
      while ((match = regex.exec(content)) !== null) {
        const specifier = match[1];
        if (!specifier || specifier.length > 200) continue;
        if (specifier.startsWith('.')) candidates.push(...resolveRelativeImport(fromPath, specifier));
        else if (specifier.startsWith('/')) {
          const raw = normalizeRepoPath(specifier);
          if (raw) candidates.push(...extensionCandidates(raw));
        }
      }
    }
  } else if (isPython) {
    const fromDirParts = fromPath.split('/').slice(0, -1);
    const patterns = [/^\s*from\s+([.\w]+)\s+import\s+/gm, /^\s*import\s+([.\w]+)/gm];
    for (const regex of patterns) {
      let match: RegExpExecArray | null;
      while ((match = regex.exec(content)) !== null) {
        const specifier = match[1];
        if (!specifier || specifier.length > 200) continue;
        if (specifier.startsWith('.')) {
          const dots = specifier.match(/^\.+/)?.[0].length ?? 0;
          const moduleName = specifier.slice(dots).replace(/\./g, '/');
          const base = fromDirParts.slice(0, Math.max(0, fromDirParts.length - (dots - 1))).join('/');
          const raw = normalizeRepoPath(base ? `${base}/${moduleName}` : moduleName);
          if (raw) {
            candidates.push(`${raw}.py`, `${raw}/__init__.py`);
          }
        } else {
          const modulePath = specifier.replace(/\./g, '/');
          candidates.push(`${modulePath}.py`, `${modulePath}/__init__.py`, `src/${modulePath}.py`, `src/${modulePath}/__init__.py`);
        }
      }
    }
  }
  return unique(candidates);
}

function testCandidatesFor(sourcePath: string): string[] {
  const result: string[] = [];
  const dir = sourcePath.includes('/') ? sourcePath.slice(0, sourcePath.lastIndexOf('/')) : '';
  const base = sourcePath.split('/').pop() ?? sourcePath;
  const stem = base.replace(/\.[^.]+$/, '');
  if (/\.py$/i.test(base)) {
    result.push(
      dir ? `${dir}/test_${base}` : `test_${base}`,
      dir ? `${dir}/${stem}_test.py` : `${stem}_test.py`,
      dir ? `${dir}/tests/test_${base}` : `tests/test_${base}`,
      `tests/test_${base}`,
      `test_${base}`
    );
    return result;
  }
  if (!/\.[cm]?[jt]sx?$/i.test(base)) return result;
  const prefixes = [dir ? `${dir}/` : '', dir ? `${dir}/__tests__/` : '__tests__/', 'tests/', 'test/'];
  for (const prefix of prefixes) {
    for (const ext of ['.test.ts', '.test.tsx', '.test.js', '.test.jsx', '.spec.ts', '.spec.js']) {
      result.push(`${prefix}${stem}${ext}`);
    }
  }
  return unique(result);
}

function manifestCandidatesFor(filePath: string): string[] {
  const dirs: string[] = [];
  const parts = filePath.split('/');
  parts.pop();
  let current = '';
  for (const part of parts) {
    current = current ? `${current}/${part}` : part;
    dirs.unshift(current);
  }
  dirs.push('');
  const result: string[] = [];
  for (const dir of dirs) {
    for (const name of MANIFEST_NAMES) {
      result.push(dir ? `${dir}/${name}` : name);
    }
  }
  return result;
}

function reconstructTextForScanning(file: import('./diff.js').FileDiff): string {
  let maxLine = 0;
  for (const line of file.newLineToText.keys()) maxLine = Math.max(maxLine, line);
  const lines = new Array<string>(maxLine).fill('');
  for (const [line, text] of file.newLineToText) lines[line - 1] = text;
  return lines.join('\n');
}

const MAX_REPO_PATH_LENGTH = 500;
const SECURITY_SENSITIVE_PATH = new RegExp(
  [
    '^\\.github/workflows/',
    '^\\.github/actions/',
    '^\\.github/protocol\\.yml$',
    '^\\.github/dependabot\\.yml$',
    '^\\.github/CODEOWNERS$',
    '^action\\.ya?ml$',
    '^Dockerfile(?:\\.[^/]+)?$',
    '^docker-compose\\.ya?ml$',
    '^package\\.json$',
    '^package-lock\\.json$',
    '^npm-shrinkwrap\\.json$',
    '^pyproject\\.toml$',
    '^requirements(?:[-_.][^/]*)?\\.txt$',
    '^go\\.(?:mod|sum)$',
    '^Cargo\\.(?:toml|lock)$',
    '^Gemfile(?:\\.lock)?$',
    '/package\\.json$',
    '/requirements(?:[-_.][^/]*)?\\.txt$'
  ].join('|')
);

function safeChangedPath(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  if (value.length === 0 || value.length > MAX_REPO_PATH_LENGTH) return null;
  if (/[\u0000-\u001f\u007f]/.test(value)) return null;
  return normalizeRepoPath(value);
}

function parseRepositoryFullName(value: unknown): { owner: string; repo: string } | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 200) return null;
  const [owner, repo, ...rest] = trimmed.split('/');
  if (!owner || !repo || rest.length > 0) return null;
  if (!/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repo)) return null;
  if (owner === '.' || owner === '..' || repo === '.' || repo === '..') return null;
  return { owner, repo };
}

function isSecuritySensitivePath(filePath: string): boolean {
  return SECURITY_SENSITIVE_PATH.test(filePath);
}

function linkedIssueNumbers(body: string, commitMessages: string[]): number[] {
  const numbers: number[] = [];
  const explicit = /(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s+#(\d+)/gi;
  for (const text of [body, ...commitMessages]) {
    let match: RegExpExecArray | null;
    while ((match = explicit.exec(text)) !== null) {
      const number = Number(match[1]);
      if (Number.isInteger(number) && number > 0) numbers.push(number);
    }
  }
  return unique(numbers).slice(0, 6);
}

async function fetchChecks(
  client: GitHubClient,
  owner: string,
  repo: string,
  headSha: string,
  logger: Logger,
  onError?: () => void
): Promise<ExistingCheck[]> {
  try {
    const raw = await client.getCheckRuns(owner, repo, headSha);
    return raw.check_runs
      .map(toExistingCheck)
      .filter((check) => check.name !== 'PRØTOCOL / Review')
      .slice(0, 50);
  } catch (error) {
    onError?.();
    logger.debug(`Existing check runs could not be read: ${errorMessage(error)}`);
    return [];
  }
}

export async function retrieveReviewContext(input: {
  client: GitHubClient;
  owner: string;
  repo: string;
  pull: PullRequestInfo;
  files: PullRequestFile[];
  config: ProtocolConfig;
  previousState: ReviewState | null;
  logger: Logger;
}): Promise<ReviewContext> {
  const { client, owner, repo, pull, files, config, logger } = input;
  const incompleteReasons: string[] = [];
  const blockedReasons: string[] = [];
  const headRepositoryNotes: string[] = [];
  const skippedBinaryFiles: string[] = [];
  const safeFiles: PullRequestFile[] = [];
  let invalidPathCount = 0;
  for (const file of files) {
    const safePath = safeChangedPath(file.filename);
    if (!safePath) {
      invalidPathCount += 1;
      continue;
    }
    const safePrevious = file.previous_filename ? safeChangedPath(file.previous_filename) : null;
    if (file.previous_filename && !safePrevious) invalidPathCount += 1;
    safeFiles.push({
      ...file,
      filename: safePath,
      ...(safePrevious ? { previous_filename: safePrevious } : { previous_filename: undefined })
    });
  }
  if (invalidPathCount > 0) {
    incompleteReasons.push(
      `Ignored ${invalidPathCount} changed file path metadata entr${invalidPathCount === 1 ? 'y' : 'ies'} with invalid or unsafe repository paths.`
    );
  }
  const normalizedFiles = safeFiles.map((file) => {
    if (file.previous_filename === undefined) {
      const { previous_filename: _ignored, ...rest } = file;
      return rest;
    }
    return file;
  });
  const diff = buildDiffIndex(normalizedFiles);
  const headRepoRef = parseRepositoryFullName(pull.head.repo?.full_name);
  let headRepoMetadataAvailable = Boolean(headRepoRef);
  let headOwner = headRepoRef?.owner;
  let headRepo = headRepoRef?.repo;
  const baseSha = pull.base.sha;
  const headSha = pull.head.sha;
  if (!headRepoRef) {
    headRepoMetadataAvailable = false;
    headRepositoryNotes.push(
      'The head repository metadata is unavailable; changed lines were reconstructed from the pull request diff when possible.'
    );
  }
  const sourceRepository = headRepoRef ? `${headRepoRef.owner}/${headRepoRef.repo}` : 'unavailable';
  headRepositoryNotes.unshift(
    `Pull request source: ${sourceRepository}:${pull.head.ref} at ${headSha}; target: ${owner}/${repo}:${pull.base.ref} at ${baseSha}.`
  );
  const cache = new Map<string, string | null>();
  let baseTree: RepoTreeEntry[] = [];
  let treeAvailable = false;

  const fetchCached = async (targetOwner: string, targetRepo: string, ref: string, path: string): Promise<string | null> => {
    const key = `${targetOwner}/${targetRepo}@${ref}:${path}`;
    if (cache.has(key)) return cache.get(key) ?? null;
    try {
      const response = await client.getContent(targetOwner, targetRepo, path, ref);
      const value = response && !response.text.includes('\0') ? response.text : null;
      cache.set(key, value);
      return value;
    } catch (error) {
      logger.debug(`Context fetch skipped for ${path}: ${errorMessage(error)}`);
      cache.set(key, null);
      return null;
    }
  };

  // Fetch commits and existing checks in parallel with PR content.
  const commitsPromise = client.listPullCommits(owner, repo, pull.number).catch((error) => {
    incompleteReasons.push('Pull request commit history could not be read; commit-based context is limited.');
    logger.debug(`Pull request commits could not be read: ${errorMessage(error)}`);
    return [] as RelatedCommit[];
  });
  const checksPromise = config.pull_requests.review.include_existing_checks
    ? fetchChecks(client, owner, repo, headSha, logger, () => {
        incompleteReasons.push('Existing check runs could not be read; reported checks may be incomplete.');
      })
    : Promise.resolve([] as ExistingCheck[]);

  const changedContents = new Map<string, string>();
  const dependencyManifests: Array<{ path: string; content: string }> = [];
  const skippedSensitive: string[] = [];
  let contentFetches = 0;
  let contentLimitSkipped = 0;
  let headFetchFailures = 0;
  let reconstructedFromPatch = 0;
  let missingContentFiles = 0;

  for (const fileDiff of diff.list) {
    if (fileDiff.status === 'removed') continue;
    const path = fileDiff.path;
    if (isSensitivePath(path)) skippedSensitive.push(path);
    const binary = isProbablyBinaryPath(path);
    if (binary) {
      skippedBinaryFiles.push(path);
      continue;
    }
    let content: string | null = null;
    let skippedByLimit = false;
    if (contentFetches >= MAX_CHANGED_CONTENT_FILES) {
      contentLimitSkipped += 1;
      skippedByLimit = true;
    } else {
      contentFetches += 1;
      if (headRepoMetadataAvailable && headOwner && headRepo) {
        try {
          const fetched = await client.getContent(headOwner, headRepo, path, headSha);
          if (!fetched) {
            headFetchFailures += 1;
          } else if (fetched.text.length <= MAX_CHANGED_FILE_BYTES && !fetched.text.includes('\0')) {
            content = fetched.text;
          }
        } catch (error) {
          headFetchFailures += 1;
          logger.debug(`Head repository content unavailable for ${path}: ${errorMessage(error)}`);
        }
      } else {
        headFetchFailures += 1;
      }
    }
    if (content === null && fileDiff.patch) {
      content = reconstructTextForScanning(fileDiff);
      reconstructedFromPatch += 1;
    }
    if (content !== null) {
      changedContents.set(path, content);
      if (isDependencyManifestPath(path)) {
        dependencyManifests.push({ path, content });
      }
    } else if (!skippedByLimit) {
      missingContentFiles += 1;
    }
  }
  if (contentLimitSkipped > 0) {
    incompleteReasons.push(
      `Changed file content analysis is limited to ${MAX_CHANGED_CONTENT_FILES} files; ${contentLimitSkipped} changed text file(s) were not content-scanned.`
    );
  }
  if (reconstructedFromPatch > 0) {
    const reason = !headRepoMetadataAvailable || headFetchFailures > 0
      ? `Head repository content was unavailable for ${reconstructedFromPatch} changed file(s); changed lines were reconstructed from the pull request diff.`
      : `Content was retrieved from the pull request diff for ${reconstructedFromPatch} changed file(s).`;
    if (!headRepositoryNotes.includes(reason)) headRepositoryNotes.push(reason);
  }
  if (missingContentFiles > 0) {
    if (!headRepoMetadataAvailable || headFetchFailures > 0) {
      blockedReasons.push(
        `Changed file content could not be inspected for ${missingContentFiles} file(s) because the head repository content was unavailable and no diff patch was provided.`
      );
    } else {
      incompleteReasons.push(
        `Changed file content could not be inspected for ${missingContentFiles} file(s) and no diff patch was available.`
      );
    }
  }
  if (normalizedFiles.length >= 3000) {
    incompleteReasons.push('The changed-file list reached the GitHub API page limit and may be truncated.');
  }

  const securitySensitiveChanges = unique(
    normalizedFiles.map((file) => file.filename).filter(isSecuritySensitivePath)
  );

  // Repository tree at the base commit. Used for related files and manifests.
  try {
    const tree = await client.getTree(owner, repo, baseSha);
    baseTree = tree.entries.filter((entry) => entry.type === 'blob');
    treeAvailable = true;
  } catch (error) {
    incompleteReasons.push('The base repository tree could not be read; related-file context is limited.');
    logger.debug(`Repository tree unavailable; related context is limited: ${errorMessage(error)}`);
  }
  const treeByPath = new Map(baseTree.map((entry) => [entry.path, entry]));
  const changedPaths = new Set(diff.list.map((file) => file.path));

  // Rank related files: local imports first, then tests, then nearby manifests.
  const rankedCandidates: Array<{ path: string; reason: string; priority: number }> = [];
  const seenCandidate = new Set<string>();
  const addCandidate = (candidate: string, reason: string, priority: number): void => {
    if (seenCandidate.has(candidate) || candidate === '' || changedPaths.has(candidate) || !treeByPath.has(candidate)) return;
    seenCandidate.add(candidate);
    rankedCandidates.push({ path: candidate, reason, priority });
  };
  for (const fileDiff of diff.list) {
    if (fileDiff.status === 'removed') continue;
    const content = changedContents.get(fileDiff.path);
    if (content && !isSensitivePath(fileDiff.path)) {
      for (const candidate of parseLocalImports(fileDiff.path, content)) {
        if (candidate !== fileDiff.path) addCandidate(candidate, `imported by ${fileDiff.path}`, 1);
      }
    }
    for (const candidate of testCandidatesFor(fileDiff.path)) {
      if (candidate !== fileDiff.path) addCandidate(candidate, `test related to ${fileDiff.path}`, 2);
    }
    for (const candidate of manifestCandidatesFor(fileDiff.path)) {
      if (!isSensitivePath(candidate)) addCandidate(candidate, `manifest relevant to ${fileDiff.path}`, 3);
    }
  }
  for (const docPath of ['README.md', 'docs/architecture.md', 'docs/ARCHITECTURE.md']) {
    if (!changedPaths.has(docPath)) addCandidate(docPath, 'repository overview documentation', 4);
  }

  const contextFiles: ContextFileForPrompt[] = [];
  const promptManifests: Array<{ path: string; content: string }> = [];
  const seenContext = new Set<string>();
  let contextBudget = config.pull_requests.review.context_char_budget;
  const sortedCandidates = rankedCandidates.sort((a, b) => a.priority - b.priority || a.path.localeCompare(b.path));
  for (const candidate of sortedCandidates) {
    if (contextFiles.length + promptManifests.length >= config.pull_requests.review.max_context_files || contextBudget <= 0) break;
    if (seenContext.has(candidate.path)) continue;
    const entry = treeByPath.get(candidate.path);
    if (!entry || (entry.size !== undefined && entry.size > MAX_CONTEXT_FILE_BYTES)) continue;
    if (isSensitivePath(candidate.path) || isProbablyBinaryPath(candidate.path)) continue;
    if (/(?:^|\/)(?:node_modules|vendor|dist|build|target|\.git)\//.test(candidate.path)) continue;
    if (/\.(?:min\.js|map)$/i.test(candidate.path)) continue;
    seenContext.add(candidate.path);
    const content = await fetchCached(owner, repo, baseSha, candidate.path);
    if (content === null || content.includes('\0')) continue;
    const clipped = truncate(content, Math.min(20_000, Math.max(500, contextBudget)));
    if (candidate.priority === 3) {
      promptManifests.push({ path: candidate.path, content: clipped });
    } else {
      contextFiles.push({ path: candidate.path, content: clipped, reason: candidate.reason });
    }
    contextBudget -= clipped.length;
  }

  const commits = await commitsPromise;
  const checks = await checksPromise;
  const linkedNumbers = linkedIssueNumbers(pull.body ?? '', commits.map((commit) => commit.message));
  const linkedIssues: LinkedIssue[] = [];
  for (const number of linkedNumbers) {
    const linked = await fetchLinkedIssue(client, owner, repo, number).catch(() => null);
    if (linked) linkedIssues.push(linked);
  }

  return {
    pull,
    files: normalizedFiles,
    diff,
    changedContents,
    dependencyManifests,
    contextFiles,
    promptManifests,
    linkedIssues,
    commits,
    checks,
    previousState: input.previousState,
    skippedSensitive: unique(skippedSensitive),
    skippedBinaryFiles: unique(skippedBinaryFiles),
    securitySensitiveChanges,
    incompleteReasons,
    blockedReasons,
    headRepositoryNotes,
    treeAvailable
  };
}
