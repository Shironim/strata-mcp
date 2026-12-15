import { existsSync, statSync } from 'node:fs';
import { extname } from 'node:path';
import { parseVueSource } from '../vue-parser';
import { readSourceFileSync } from '../source-file';
import { parseAstro } from '../astro-sfc';
import { parseSvelte } from '../svelte-sfc';
import { getSourcePosition } from '../../utils/source-position';
import { canonicalizePath } from '../path-resolver';
import {
  createQueryEnvelope,
  type QueryEnvelope,
  type ServiceRuntimeOptions,
} from './contracts';
import { NotFoundError, StaleSourceError, ValidationError } from './errors';
import { getWorkspaceRevision } from './fast-sync';
import { defaultWarmDbPool } from './schema-v3';
import { openSyncedWorkspaceDb } from './service-context';
import {
  formatSourceRef,
  parseSourceRef,
  resolvePathWithinWorkspace,
  resolveScopedPathWithinWorkspace,
  shortHash,
} from './source-ref';
import { resolveMonorepoScope } from './workspace-packages';

export type SourceBlockKind = 'script' | 'scriptSetup' | 'template' | 'style';

export interface ReadSliceRequest extends ServiceRuntimeOptions {
  workspaceRoot: string;
  sourceRef?: string;
  symbolId?: string;
  path?: string;
  symbol?: string;
  block?: SourceBlockKind;
  lines?: [number, number];
  contextLines?: number;
  maxLines?: number;
}

export interface SourceSliceData {
  filePath: string;
  startLine: number;
  endLine: number;
  totalLines: number;
  truncated: boolean;
  sourceRef: string;
  content: string;
}

function assertReadableRegularFile(filePath: string): void {
  if (!existsSync(filePath)) {
    throw new NotFoundError(`File not found: "${filePath}"`);
  }
  if (!statSync(filePath).isFile()) {
    throw new ValidationError(`Expected a file path, got a directory or non-file: "${filePath}".`);
  }
}

/**
 * Selective Source Reading Service:
 * Reads bounded, hash-verified slices by sourceRef, symbolId, SFC block, or explicit line range.
 */
export async function readSlice(
  request: ReadSliceRequest
): Promise<QueryEnvelope<SourceSliceData>> {
  const monorepoScope = request.db
    ? {
        workspaceRoot: canonicalizePath(request.workspaceRoot),
        requestedRoot: canonicalizePath(request.requestedRoot ?? request.workspaceRoot),
      }
    : resolveMonorepoScope(request.workspaceRoot);
  const absRoot = monorepoScope.workspaceRoot;
  const contextLines = Math.max(0, Math.min(20, Math.trunc(request.contextLines ?? 2)));
  const maxLines = Math.max(1, Math.min(400, Math.trunc(request.maxLines ?? 80)));

  let targetFile: string;
  let startOffset: number | null = null;
  let endOffset: number | null = null;
  let expectedHashPrefix: string | null = null;
  let explicitLines: [number, number] | null = null;
  let resolvedWorkspaceRevision: string | undefined;
  let revisionChecked = false;

  if (request.sourceRef) {
    const parsed = parseSourceRef(request.sourceRef);
    targetFile = resolveScopedPathWithinWorkspace(absRoot, monorepoScope.requestedRoot, parsed.filePath);
    startOffset = parsed.startOffset;
    endOffset = parsed.endOffset;
    expectedHashPrefix = parsed.hashPrefix;
  } else if (request.symbolId) {
    const synced = await openSyncedWorkspaceDb(request.workspaceRoot, {
      db: request.db,
      dbFilename: request.dbFilename,
      skipSync: request.skipSync,
      expectedRevision: request.expectedRevision,
      semanticPool: request.semanticPool,
      syncCoordinator: request.syncCoordinator,
    });
    resolvedWorkspaceRevision = synced.workspaceRevision;
    revisionChecked = true;
    const row = synced.db
      .query(
        `SELECT f.path AS file_path, s.start_offset, s.end_offset
         FROM symbols s
         JOIN files f ON f.id = s.file_id
         WHERE s.symbol_uid = ?`
      )
      .get(request.symbolId) as {
      file_path: string;
      start_offset: number;
      end_offset: number;
    } | null;

    if (!row) {
      throw new NotFoundError(`Symbol not found: "${request.symbolId}"`);
    }
    targetFile = resolvePathWithinWorkspace(absRoot, row.file_path);
    startOffset = row.start_offset;
    endOffset = row.end_offset;
  } else if (request.path) {
    targetFile = resolveScopedPathWithinWorkspace(absRoot, monorepoScope.requestedRoot, request.path);

    if (request.symbol) {
      const synced = await openSyncedWorkspaceDb(request.workspaceRoot, {
        db: request.db,
        dbFilename: request.dbFilename,
        skipSync: request.skipSync,
        expectedRevision: request.expectedRevision,
        semanticPool: request.semanticPool,
        syncCoordinator: request.syncCoordinator,
      });
      resolvedWorkspaceRevision = synced.workspaceRevision;
      revisionChecked = true;
      const row = synced.db
        .query(
          `SELECT s.start_offset, s.end_offset
           FROM symbols s
           JOIN files f ON f.id = s.file_id
           WHERE f.path = ? AND s.name = ?
           ORDER BY s.start_offset ASC
           LIMIT 1`
        )
        .get(targetFile, request.symbol) as {
        start_offset: number;
        end_offset: number;
      } | null;
      if (!row) {
        throw new NotFoundError(`Symbol "${request.symbol}" not found in "${targetFile}".`);
      }
      startOffset = row.start_offset;
      endOffset = row.end_offset;
    } else if (request.block) {
      assertReadableRegularFile(targetFile);
      const raw = readSourceFileSync(targetFile);
      const blockRange = locateSfcBlock(targetFile, raw, request.block);
      if (!blockRange) {
        throw new NotFoundError(`Block "${request.block}" not found in "${targetFile}".`);
      }
      startOffset = blockRange.start;
      endOffset = blockRange.end;
    } else if (request.lines) {
      const [s, e] = request.lines;
      if (!Number.isInteger(s) || !Number.isInteger(e) || s < 1 || e < s) {
        throw new ValidationError(`Invalid lines range [${s}, ${e}]. Expected 1-based [start, end] with start <= end.`);
      }
      explicitLines = [s, e];
    } else {
      explicitLines = [1, maxLines];
    }
  } else {
    throw new ValidationError('Provide one of: source_ref, symbol_id, or path.');
  }

  assertReadableRegularFile(targetFile);

  const rawContent = readSourceFileSync(targetFile);
  const currentHash = shortHash(rawContent);

  if (expectedHashPrefix && expectedHashPrefix !== currentHash) {
    throw new StaleSourceError(
      `Source file "${targetFile}" changed on disk since sourceRef was issued (expected ${expectedHashPrefix}, actual ${currentHash}). Re-run inspect_file or query_graph to obtain a fresh sourceRef.`,
      { filePath: targetFile, expectedHashPrefix, actualHashPrefix: currentHash }
    );
  }

  if (!revisionChecked && request.expectedRevision?.trim()) {
    const synced = await openSyncedWorkspaceDb(request.workspaceRoot, {
      db: request.db,
      dbFilename: request.dbFilename,
      skipSync: request.skipSync,
      expectedRevision: request.expectedRevision,
      semanticPool: request.semanticPool,
      syncCoordinator: request.syncCoordinator,
    });
    resolvedWorkspaceRevision = synced.workspaceRevision;
  }

  const allLines = rawContent.split('\n');
  const totalLines = allLines.length;

  let sliceStartLine: number;
  let sliceEndLine: number;
  let targetStartLine: number;

  if (explicitLines) {
    if (explicitLines[0] > totalLines) {
      throw new ValidationError(`Start line ${explicitLines[0]} exceeds the file's ${totalLines} line(s).`);
    }
    sliceStartLine = explicitLines[0];
    sliceEndLine = Math.min(totalLines, explicitLines[1]);
    targetStartLine = sliceStartLine;
  } else {
    const sPos = getSourcePosition(rawContent, startOffset ?? 0);
    const ePos = getSourcePosition(rawContent, endOffset ?? startOffset ?? 0);
    targetStartLine = sPos.line;
    sliceStartLine = Math.max(1, sPos.line - contextLines);
    sliceEndLine = Math.min(totalLines, Math.max(sPos.line, ePos.line) + contextLines);
  }

  let truncated = false;
  if (sliceEndLine - sliceStartLine + 1 > maxLines) {
    sliceEndLine = sliceStartLine + maxLines - 1;
    truncated = true;
  }

  const MAX_LINE_CHARS = 1200;
  const numberedLines: string[] = [];
  let minifiedWindowed = false;
  const targetLineStartOffset =
    startOffset !== null ? computeLineStartOffset(allLines, targetStartLine) : 0;

  for (let lineNum = sliceStartLine; lineNum <= sliceEndLine; lineNum++) {
    const rawLine = allLines[lineNum - 1] ?? '';
    if (rawLine.length > MAX_LINE_CHARS) {
      minifiedWindowed = true;
      const focusCol =
        lineNum === targetStartLine && startOffset !== null
          ? Math.max(0, Math.min(rawLine.length, startOffset - targetLineStartOffset))
          : 0;
      const half = Math.floor(MAX_LINE_CHARS / 2);
      const winStart = Math.max(0, focusCol - half);
      const winEnd = Math.min(rawLine.length, winStart + MAX_LINE_CHARS);
      const prefix = winStart > 0 ? '... [minified prefix omitted] ... ' : '';
      const suffix = winEnd < rawLine.length ? ' ... [minified suffix omitted]' : '';
      numberedLines.push(`${lineNum}: ${prefix}${rawLine.slice(winStart, winEnd)}${suffix}`);
    } else {
      numberedLines.push(`${lineNum}: ${rawLine}`);
    }
  }

  const outStartOffset = startOffset ?? computeLineStartOffset(allLines, sliceStartLine);
  const outEndOffset = endOffset ?? computeLineEndOffset(allLines, sliceEndLine);

  const diagnostics = [];
  if (truncated) {
    diagnostics.push({
      code: 'SLICE_TRUNCATED',
      message: `Output capped at ${maxLines} lines (${sliceStartLine}-${sliceEndLine} of ${totalLines}). Pass lines=[${sliceEndLine + 1}, ${Math.min(totalLines, sliceEndLine + maxLines)}] to continue.`,
      filePath: targetFile,
    });
  }
  if (minifiedWindowed) {
    diagnostics.push({
      code: 'MINIFIED_LINE_WINDOWED',
      message: `One or more lines exceeded ${MAX_LINE_CHARS} characters and were windowed around the target offset.`,
      filePath: targetFile,
    });
  }

  const activeDb =
    request.db ?? defaultWarmDbPool.getIfOpen(absRoot, { dbFilename: request.dbFilename });
  const workspaceRevision =
    resolvedWorkspaceRevision ?? (activeDb ? getWorkspaceRevision(activeDb) : undefined);

  return createQueryEnvelope({
    scope: targetFile,
    verification: 'graph',
    ...(workspaceRevision ? { workspaceRevision } : {}),
    data: {
      filePath: targetFile,
      startLine: sliceStartLine,
      endLine: sliceEndLine,
      totalLines,
      truncated,
      sourceRef: formatSourceRef(targetFile, currentHash, outStartOffset, outEndOffset),
      content: numberedLines.join('\n'),
    },
    omissions: [],
    diagnostics,
  });
}

function locateSfcBlock(
  filePath: string,
  raw: string,
  block: SourceBlockKind
): { start: number; end: number } | null {
  const ext = extname(filePath).toLowerCase();
  if (ext === '.vue') {
    const { descriptor } = parseVueSource(raw, { filename: filePath, pad: false });
    if (block === 'script' && descriptor.script) {
      return { start: descriptor.script.loc.start.offset, end: descriptor.script.loc.end.offset };
    }
    if (block === 'scriptSetup' && descriptor.scriptSetup) {
      return { start: descriptor.scriptSetup.loc.start.offset, end: descriptor.scriptSetup.loc.end.offset };
    }
    if (block === 'template' && descriptor.template) {
      return { start: descriptor.template.loc.start.offset, end: descriptor.template.loc.end.offset };
    }
    if (block === 'style' && descriptor.styles[0]) {
      return { start: descriptor.styles[0].loc.start.offset, end: descriptor.styles[0].loc.end.offset };
    }
    return null;
  }
  if (ext === '.svelte') {
    const desc = parseSvelte(raw, filePath);
    if (block === 'script' && desc.module) {
      return { start: desc.module.loc.start.offset, end: desc.module.loc.end.offset };
    }
    if ((block === 'scriptSetup' || block === 'script') && desc.instance) {
      return { start: desc.instance.loc.start.offset, end: desc.instance.loc.end.offset };
    }
    if (block === 'template' && desc.template) {
      return { start: desc.template.loc.start.offset, end: desc.template.loc.end.offset };
    }
    if (block === 'style' && desc.styles?.[0]) {
      return { start: desc.styles[0].loc.start.offset, end: desc.styles[0].loc.end.offset };
    }
    return null;
  }
  if (ext === '.astro') {
    const desc = parseAstro(raw, filePath);
    if ((block === 'scriptSetup' || block === 'script') && desc.frontmatter) {
      return { start: desc.frontmatter.loc.start.offset, end: desc.frontmatter.loc.end.offset };
    }
    if (block === 'template' && desc.template) {
      return { start: desc.template.loc.start.offset, end: desc.template.loc.end.offset };
    }
    return null;
  }
  return null;
}

function computeLineStartOffset(lines: readonly string[], line1Based: number): number {
  let offset = 0;
  for (let i = 0; i < line1Based - 1 && i < lines.length; i++) {
    offset += (lines[i]?.length ?? 0) + 1;
  }
  return offset;
}

function computeLineEndOffset(lines: readonly string[], line1Based: number): number {
  let offset = 0;
  for (let i = 0; i < line1Based && i < lines.length; i++) {
    offset += (lines[i]?.length ?? 0) + (i < line1Based - 1 ? 1 : 0);
  }
  return offset;
}
