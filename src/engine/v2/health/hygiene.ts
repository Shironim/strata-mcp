import type { Database } from 'bun:sqlite';
import { existsSync } from 'node:fs';
import { readSourceFileSync } from '../../source-file';
import type {
  DirectStorageAccessItem,
  HealthSignalOptions,
  UntypedVueScriptItem,
} from './types';

const STORAGE_MODULE_RE = /(?:^|\/)(?:repositories|storage|stores|store)(?:\/|$)/i;
const TEST_FILE_RE = /(?:^|\/)(?:__tests__|tests?|spec)\/|\.(?:test|spec)\.[a-z]+$/i;
const SCRIPT_SETUP_OPEN_RE = /<script\b([^>]*)>/gi;
const DIRECT_STORAGE_RE = /\b(?:window\.)?(localStorage|sessionStorage)\s*\.\s*[A-Za-z_$][A-Za-z0-9_$]*/;

function lineNumberAtOffset(content: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < content.length; i++) {
    if (content.charCodeAt(i) === 10) line++;
  }
  return line;
}

/**
 * Strips `//` and `/* ... * /` comments while preserving string literals and newlines
 * so line numbers remain 1-to-1 and URLs like `https://...` are not truncated.
 */
function stripCommentsPreservingLines(source: string): string {
  const out: string[] = [];
  let i = 0;
  const n = source.length;
  while (i < n) {
    const ch = source[i]!;
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      out.push(ch);
      i++;
      while (i < n) {
        const c = source[i]!;
        out.push(c);
        if (c === '\\' && i + 1 < n) {
          i++;
          out.push(source[i]!);
          i++;
          continue;
        }
        i++;
        if (c === quote) break;
      }
      continue;
    }
    if (ch === '/' && source[i + 1] === '/') {
      i += 2;
      while (i < n && source[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      i += 2;
      while (i < n && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') out.push('\n');
        i++;
      }
      if (i < n) i += 2;
      continue;
    }
    out.push(ch);
    i++;
  }
  return out.join('');
}

/**
 * Detects Vue SFCs (`*.vue`) whose `<script setup>` block is missing `lang="ts"`.
 */
export function computeUntypedVueScripts(
  db: Database,
  packageKey?: string,
  options?: HealthSignalOptions
): UntypedVueScriptItem[] {
  const rows = db
    .query(
      `SELECT p.package_key, f.path AS file_path, f.rel_path
       FROM files f
       JOIN packages p ON p.id = f.package_id
       WHERE (? IS NULL OR p.package_key = ?)
         AND (f.framework = 'vue' OR LOWER(f.rel_path) LIKE '%.vue')
       ORDER BY p.package_key ASC, f.rel_path ASC`
    )
    .all(packageKey ?? null, packageKey ?? null) as Array<{
    package_key: string;
    file_path: string;
    rel_path: string;
  }>;

  const excludeMatcher = options?.excludeMatcher;
  const results: UntypedVueScriptItem[] = [];

  for (const row of rows) {
    if (excludeMatcher && excludeMatcher(row.rel_path)) continue;
    if (!existsSync(row.file_path)) continue;
    let content: string;
    try {
      content = readSourceFileSync(row.file_path);
    } catch (err) {
      options?.onDiagnostic?.({
        code: 'HEALTH_VUE_SCRIPT_READ_FAILED',
        message: `Failed to read ${row.file_path}: ${err instanceof Error ? err.message : String(err)}`,
      });
      continue;
    }

    SCRIPT_SETUP_OPEN_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = SCRIPT_SETUP_OPEN_RE.exec(content)) !== null) {
      const attrs = match[1] ?? '';
      if (!/\bsetup\b/i.test(attrs)) continue;
      if (/\blang\s*=\s*['"]ts['"]/i.test(attrs)) continue;
      const line = lineNumberAtOffset(content, match.index);
      results.push({
        packageKey: row.package_key,
        filePath: row.file_path,
        relPath: row.rel_path,
        line,
        reason: 'Vue <script setup> block is missing lang="ts".',
      });
      break;
    }
  }

  return results;
}

/**
 * Detects direct `localStorage.*` / `sessionStorage.*` usages outside dedicated
 * repository, storage, or store modules.
 */
export function computeDirectStorageAccess(
  db: Database,
  packageKey?: string,
  options?: HealthSignalOptions
): DirectStorageAccessItem[] {
  const rows = db
    .query(
      `SELECT p.package_key, f.path AS file_path, f.rel_path
       FROM files f
       JOIN packages p ON p.id = f.package_id
       WHERE (? IS NULL OR p.package_key = ?)
       ORDER BY p.package_key ASC, f.rel_path ASC`
    )
    .all(packageKey ?? null, packageKey ?? null) as Array<{
    package_key: string;
    file_path: string;
    rel_path: string;
  }>;

  const excludeMatcher = options?.excludeMatcher;
  const results: DirectStorageAccessItem[] = [];

  for (const row of rows) {
    const normRel = row.rel_path.replace(/\\/g, '/');
    if (excludeMatcher && excludeMatcher(normRel)) continue;
    if (STORAGE_MODULE_RE.test(normRel) || TEST_FILE_RE.test(normRel)) continue;
    if (!existsSync(row.file_path)) continue;

    let content: string;
    try {
      content = readSourceFileSync(row.file_path);
    } catch (err) {
      options?.onDiagnostic?.({
        code: 'HEALTH_STORAGE_SCAN_READ_FAILED',
        message: `Failed to read ${row.file_path}: ${err instanceof Error ? err.message : String(err)}`,
      });
      continue;
    }
    if (!content.includes('localStorage') && !content.includes('sessionStorage')) continue;

    const rawLines = content.split(/\r?\n/);
    const codeLines = stripCommentsPreservingLines(content).split(/\r?\n/);
    for (let i = 0; i < codeLines.length; i++) {
      const codeLine = codeLines[i]!;
      const m = DIRECT_STORAGE_RE.exec(codeLine);
      if (!m) continue;
      const storageKind = m[1] as 'localStorage' | 'sessionStorage';
      const trimmed = (rawLines[i] ?? codeLine).trim();
      results.push({
        packageKey: row.package_key,
        filePath: row.file_path,
        relPath: row.rel_path,
        storageKind,
        line: i + 1,
        snippet: trimmed.slice(0, 140),
        reason: `Direct ${storageKind} access outside repository/storage/store modules.`,
      });
    }
  }

  return results;
}
