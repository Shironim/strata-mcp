import type { Database } from 'bun:sqlite';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { readSourceFileSync } from '../../source-file';
import type { DiagnosticRecord } from '../contracts';
import { safeJsonParse } from '../../../utils/json';
import { isFrameworkRootEntry } from './shared';
import type { HealthSignalOptions, OrphanFileItem } from './types';

function normalizeEntryRel(raw: string): string {
  return raw.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
}

function collectExportTargetPaths(value: unknown, out: Set<string>): void {
  if (typeof value === 'string') {
    const norm = normalizeEntryRel(value);
    if (norm) out.add(norm);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectExportTargetPaths(item, out);
    return;
  }
  if (value && typeof value === 'object') {
    for (const v of Object.values(value as Record<string, unknown>)) {
      collectExportTargetPaths(v, out);
    }
  }
}

function collectBundlerEntrypointTargets(
  pkgRootPath: string | null,
  out: Set<string>,
  onDiagnostic?: (diagnostic: DiagnosticRecord) => void
): void {
  if (!pkgRootPath) return;

  for (const cfgName of ['vite.config.ts', 'vite.config.js', 'vite.config.mjs', 'vite.config.mts']) {
    const cfgPath = join(pkgRootPath, cfgName);
    if (!existsSync(cfgPath)) continue;
    try {
      const raw = readSourceFileSync(cfgPath);
      // Extract `input: 'a'`, `input: ['a', 'b']`, `input: { app: 'a' }`, and `laravel(['a', ...])`
      const inputBlockRe = /\b(?:input\s*:|laravel\s*\()\s*(\[[\s\S]*?\]|\{[\s\S]*?\}|['"`][^'"`]+['"`])/g;
      let match: RegExpExecArray | null;
      while ((match = inputBlockRe.exec(raw)) !== null) {
        const block = match[1]!;
        const strRe = /['"`]([^'"`\r\n]+\.(?:ts|tsx|js|jsx|mts|mjs|cts|cjs|vue|svelte|astro))['"`]/gi;
        let strMatch: RegExpExecArray | null;
        while ((strMatch = strRe.exec(block)) !== null) {
          const norm = normalizeEntryRel(strMatch[1]!);
          if (norm) out.add(norm);
        }
      }
    } catch (err) {
      onDiagnostic?.({
        code: 'HEALTH_BUNDLER_CONFIG_READ_FAILED',
        message: `Failed to read ${cfgPath}: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  const indexHtmlPath = join(pkgRootPath, 'index.html');
  if (existsSync(indexHtmlPath)) {
    try {
      const html = readSourceFileSync(indexHtmlPath);
      const scriptRe = /<script\b[^>]*\bsrc\s*=\s*['"]([^'"]+)['"]/gi;
      let m: RegExpExecArray | null;
      while ((m = scriptRe.exec(html)) !== null) {
        const norm = normalizeEntryRel(m[1]!);
        if (norm && !/^https?:/i.test(norm)) out.add(norm);
      }
    } catch (err) {
      onDiagnostic?.({
        code: 'HEALTH_INDEX_HTML_READ_FAILED',
        message: `Failed to read ${indexHtmlPath}: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }
}

function isNonOrphanEntryOrConvention(relPath: string, exportTargets: ReadonlySet<string>): boolean {
  if (isFrameworkRootEntry(relPath)) return true;
  const norm = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const lower = norm.toLowerCase();

  if (exportTargets.has(norm)) return true;
  if (lower.endsWith('.d.ts')) return true;
  if (/\.(?:test|spec|stories|story|config)\.(?:ts|tsx|js|jsx|mts|mjs|cts|cjs)$/.test(lower)) {
    return true;
  }
  if (/^(?:src\/)?(?:main|index|entry(?:-client|-server)?|instrumentation)\.(?:ts|tsx|js|jsx|mts|mjs|cts|cjs)$/.test(lower)) {
    return true;
  }
  // Laravel + Vite / Inertia standard client & SSR entrypoints
  if (/^resources\/(?:js|ts|scripts)\/(?:app|bootstrap|ssr)\.(?:ts|tsx|js|jsx|mts|mjs)$/.test(lower)) {
    return true;
  }
  if (/(?:^|\/)(?:plugins|middleware|server|layouts|pages|routes|api)\//.test(lower)) {
    return true;
  }
  if (/^(?:src\/)?hooks\.(?:server|client)\.(?:ts|js)$/.test(lower)) {
    return true;
  }
  return false;
}

/**
 * Finds indexed non-route/non-entrypoint files that have zero incoming static edges
 * and no exported/component symbol referenced by name elsewhere in the workspace.
 */
export function computeOrphanFiles(
  db: Database,
  packageKey?: string,
  options?: Pick<HealthSignalOptions, 'excludeMatcher' | 'onDiagnostic'>
): OrphanFileItem[] {
  const pkgRows = db
    .query(
      `SELECT package_key, root_path, exports_json FROM packages
       WHERE (? IS NULL OR package_key = ?)`
    )
    .all(packageKey ?? null, packageKey ?? null) as Array<{
    package_key: string;
    root_path: string | null;
    exports_json: string | null;
  }>;

  const exportTargetsByPkg = new Map<string, Set<string>>();
  for (const p of pkgRows) {
    const targets = new Set<string>();
    if (p.exports_json) {
      collectExportTargetPaths(safeJsonParse<unknown>(p.exports_json, null), targets);
    }
    collectBundlerEntrypointTargets(p.root_path, targets, options?.onDiagnostic);
    exportTargetsByPkg.set(p.package_key, targets);
  }

  const rows = db
    .query(
      `SELECT
         p.package_key,
         f.path AS file_path,
         f.rel_path,
         f.framework,
         f.line_count,
         (
           SELECT s.name FROM symbols s
           WHERE s.file_id = f.id
           ORDER BY CASE s.kind WHEN 'component' THEN 0 ELSE 1 END,
                    s.is_default DESC, s.is_exported DESC, s.start_offset ASC
           LIMIT 1
         ) AS primary_symbol
       FROM files f
       JOIN packages p ON p.id = f.package_id
       WHERE f.is_page = 0
         AND f.is_layout = 0
         AND NOT EXISTS (SELECT 1 FROM routes r WHERE r.file_id = f.id)
         AND (? IS NULL OR p.package_key = ?)
         AND NOT EXISTS (
           SELECT 1 FROM symbol_edges e
           WHERE e.target_file_id = f.id
             AND e.source_file_id != f.id
             AND e.edge_kind IN ('imports', 'reexports', 'renders', 'calls', 'reads_state', 'writes_state')
         )
         AND NOT EXISTS (
           SELECT 1 FROM symbols s
           JOIN symbol_edges e ON e.target_name = s.name
           WHERE s.file_id = f.id
             AND (s.is_exported = 1 OR s.kind = 'component')
             AND s.name NOT IN ('default', 'index')
             AND e.source_file_id != f.id
             AND e.edge_kind IN ('imports', 'reexports', 'renders', 'calls', 'reads_state', 'writes_state')
         )
       ORDER BY p.package_key ASC, f.rel_path ASC`
    )
    .all(packageKey ?? null, packageKey ?? null) as Array<{
    package_key: string;
    file_path: string;
    rel_path: string;
    framework: string;
    line_count: number;
    primary_symbol: string | null;
  }>;

  const excludeMatcher = options?.excludeMatcher;
  const items: OrphanFileItem[] = [];

  for (const r of rows) {
    if (excludeMatcher && excludeMatcher(r.rel_path)) continue;
    const exportTargets = exportTargetsByPkg.get(r.package_key) ?? new Set<string>();
    if (isNonOrphanEntryOrConvention(r.rel_path, exportTargets)) continue;

    items.push({
      packageKey: r.package_key,
      filePath: r.file_path,
      relPath: r.rel_path,
      framework: r.framework,
      lineCount: r.line_count ?? 0,
      ...(r.primary_symbol ? { primarySymbol: r.primary_symbol } : {}),
      reason: 'No incoming import, re-export, render, call, or state edge found from other workspace files.',
      confidence: 'medium',
    });
    if (items.length >= 50) break;
  }

  return items;
}
