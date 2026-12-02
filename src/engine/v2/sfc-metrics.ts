import { parse as parseSvelteCompiler } from 'svelte/compiler';
import { positionFromLineStarts } from '../../utils/source-position';

/**
 * Computes inclusive line count for a Vue/Astro block with `{ loc: { start.line, end.line } }`.
 */
export function blockLineCount(
  block: { loc: { start: { line: number }; end: { line: number } } } | null | undefined
): number {
  if (!block) return 0;
  return Math.max(0, block.loc.end.line - block.loc.start.line + 1);
}

/**
 * Converts a `[startOffset, endOffset)` byte/character span into 1-based inclusive line numbers and line count.
 */
export function offsetSpanLines(
  starts: number[],
  rawLength: number,
  startOffset: number | undefined,
  endOffset: number | undefined
): { startLine: number; endLine: number; lineCount: number } {
  if (typeof startOffset !== 'number' || typeof endOffset !== 'number' || endOffset <= startOffset) {
    return { startLine: 1, endLine: 1, lineCount: 0 };
  }
  const safeStart = Math.max(0, Math.min(startOffset, rawLength));
  const safeEnd = Math.max(safeStart, Math.min(endOffset - 1, rawLength));
  const startLine = positionFromLineStarts(starts, safeStart).line;
  const endLine = positionFromLineStarts(starts, safeEnd).line;
  return { startLine, endLine, lineCount: Math.max(1, endLine - startLine + 1) };
}

/**
 * Parses a Svelte SFC using modern mode with `{ loose: true }`, falling back to strict modern mode.
 */
export function parseSvelteLoose(rawContent: string): any {
  try {
    return parseSvelteCompiler(rawContent, { modern: true, loose: true } as any);
  } catch {
    return parseSvelteCompiler(rawContent, { modern: true });
  }
}
