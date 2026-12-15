import type { PullRequestFile } from './types.js';

export interface DiffLine {
  kind: 'added' | 'removed' | 'context';
  content: string;
  oldLine?: number;
  newLine?: number;
}

export interface DiffHunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  section?: string;
  lines: DiffLine[];
}

export interface FileDiff {
  path: string;
  previousPath?: string;
  status: PullRequestFile['status'];
  patch: string;
  hunks: DiffHunk[];
  addedLines: Set<number>;
  deletedLines: Set<number>;
  newLineToText: Map<number, string>;
  oldLineToText: Map<number, string>;
  addedText: Map<number, string>;
  deletedText: Map<number, string>;
}

export interface DiffIndex {
  files: Map<string, FileDiff>;
  list: FileDiff[];
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: (.*))?$/;

export function normalizeRepoPath(input: string): string | null {
  let value = input.trim().replace(/\\/g, '/');
  while (value.startsWith('./')) value = value.slice(2);
  value = value.replace(/^\/+/, '');
  if (!value || value.includes('\0')) return null;
  const parts = value.split('/');
  if (parts.some((part) => part === '..' || part === '.')) return null;
  return parts.filter((part) => part.length > 0).join('/');
}

export function parsePatch(path: string, patch: string): FileDiff['hunks'] {
  const hunks: DiffHunk[] = [];
  let current: DiffHunk | null = null;
  let oldLine = 0;
  let newLine = 0;

  for (const rawLine of patch.split('\n')) {
    const header = rawLine.match(HUNK_HEADER);
    if (header) {
      const oldStart = Number(header[1]);
      const oldLines = header[2] === undefined ? 1 : Number(header[2]);
      const newStart = Number(header[3]);
      const newLines = header[4] === undefined ? 1 : Number(header[4]);
      current = {
        oldStart,
        oldLines,
        newStart,
        newLines,
        ...(header[5] ? { section: header[5] } : {}),
        lines: []
      };
      hunks.push(current);
      oldLine = oldStart;
      newLine = newStart;
      continue;
    }
    if (!current) continue;
    if (rawLine.startsWith('\\')) continue;
    if (rawLine === '' && current.lines.length === 0) continue;
    const marker = rawLine[0];
    const content = rawLine.length > 0 ? rawLine.slice(1) : '';
    if (marker === '+') {
      current.lines.push({ kind: 'added', content, newLine });
      newLine += 1;
    } else if (marker === '-') {
      current.lines.push({ kind: 'removed', content, oldLine });
      oldLine += 1;
    } else if (marker === ' ') {
      current.lines.push({ kind: 'context', content, oldLine, newLine });
      oldLine += 1;
      newLine += 1;
    }
  }
  return hunks;
}

export function buildFileDiff(file: PullRequestFile): FileDiff {
  const path = file.filename;
  const patch = file.patch ?? '';
  const hunks = parsePatch(path, patch);
  const addedLines = new Set<number>();
  const deletedLines = new Set<number>();
  const newLineToText = new Map<number, string>();
  const oldLineToText = new Map<number, string>();
  const addedText = new Map<number, string>();
  const deletedText = new Map<number, string>();

  for (const hunk of hunks) {
    for (const line of hunk.lines) {
      if (line.kind === 'added' && line.newLine !== undefined) {
        addedLines.add(line.newLine);
        newLineToText.set(line.newLine, line.content);
        addedText.set(line.newLine, line.content);
      } else if (line.kind === 'removed' && line.oldLine !== undefined) {
        deletedLines.add(line.oldLine);
        oldLineToText.set(line.oldLine, line.content);
        deletedText.set(line.oldLine, line.content);
      } else if (line.newLine !== undefined) {
        newLineToText.set(line.newLine, line.content);
        if (line.oldLine !== undefined) oldLineToText.set(line.oldLine, line.content);
      }
    }
  }

  return {
    path,
    ...(file.previous_filename ? { previousPath: file.previous_filename } : {}),
    status: file.status,
    patch,
    hunks,
    addedLines,
    deletedLines,
    newLineToText,
    oldLineToText,
    addedText,
    deletedText
  };
}

export function buildDiffIndex(files: PullRequestFile[]): DiffIndex {
  const map = new Map<string, FileDiff>();
  const list: FileDiff[] = [];
  for (const file of files) {
    const diff = buildFileDiff(file);
    map.set(diff.path, diff);
    list.push(diff);
  }
  return { files: map, list };
}

export interface Anchor {
  side: 'LEFT' | 'RIGHT';
  line: number;
  startLine?: number;
  startSide?: 'LEFT' | 'RIGHT';
}

/**
 * Maps a finding to a line that GitHub accepts for an inline comment.
 * Only lines that are part of the diff can be anchored.
 */
export function anchorFinding(file: FileDiff, line: number, endLine?: number): Anchor | null {
  if (!Number.isInteger(line) || line <= 0) return null;
  const isRemoved = file.status === 'removed';
  const side: 'LEFT' | 'RIGHT' = isRemoved ? 'LEFT' : 'RIGHT';
  const anchorable = isRemoved ? file.deletedLines : file.addedLines;
  if (!anchorable.has(line)) return null;

  if (endLine !== undefined && endLine > line && anchorable.has(endLine)) {
    let complete = true;
    for (let current = line; current <= endLine; current += 1) {
      if (!anchorable.has(current)) {
        complete = false;
        break;
      }
    }
    if (complete) {
      return { side, line: endLine, startLine: line, startSide: side };
    }
  }
  return { side, line };
}

export function anchorTextFor(file: FileDiff, line: number, endLine?: number): string {
  const isRemoved = file.status === 'removed';
  const source = isRemoved ? file.deletedText : file.addedText;
  const fallback = isRemoved ? file.oldLineToText : file.newLineToText;
  const lines: string[] = [];
  const start = line;
  const end = endLine !== undefined && endLine >= line ? Math.min(endLine, line + 5) : line;
  for (let current = start; current <= end; current += 1) {
    const value = source.get(current) ?? fallback.get(current);
    if (value !== undefined) lines.push(value);
  }
  return lines.join('\n');
}

export function fileLineContent(
  file: FileDiff,
  line: number,
  content?: string
): string | null {
  if (content !== undefined) {
    const lines = content.split(/\r?\n/);
    return lines[line - 1] ?? null;
  }
  if (file.status === 'removed') return file.deletedText.get(line) ?? file.oldLineToText.get(line) ?? null;
  return file.addedText.get(line) ?? file.newLineToText.get(line) ?? null;
}
