import type { Database } from 'bun:sqlite';
import { collapseCompoundFamily, isOverlayRootComponent } from './shared';
import type { ExtractionCandidateItem, HealthSignalOptions } from './types';

/**
 * Computes multi-signal component extraction candidates across all supported frameworks
 * (Vue, Nuxt, React, Next.js, Svelte, Astro) using only indexed SQLite data.
 */
export function computeExtractionCandidates(
  db: Database,
  packageKey?: string,
  options?: HealthSignalOptions
): ExtractionCandidateItem[] {
  const compRows = db
    .query(
      `SELECT
         p.package_key,
         f.id AS file_id,
         f.path AS file_path,
         f.rel_path,
         s.name AS component_name,
         CASE
           WHEN s.end_line >= s.start_line AND (s.end_line - s.start_line + 1) > 0
             THEN (s.end_line - s.start_line + 1)
           ELSE f.line_count
         END AS line_count,
         f.template_lines AS template_lines,
         (
           SELECT count(*) FROM symbols s2
           WHERE s2.file_id = f.id AND s2.kind NOT IN ('component', 'slot', 'prop')
         ) AS symbol_count,
         (
           SELECT count(*) FROM symbol_edges he
           WHERE he.source_file_id = f.id AND he.edge_kind = 'outbound_http'
         ) AS inline_http_count
       FROM symbols s
       JOIN files f ON f.id = s.file_id
       JOIN packages p ON p.id = s.package_id
       WHERE s.kind = 'component'
         AND (? IS NULL OR p.package_key = ?)
       ORDER BY line_count DESC, p.package_key ASC, f.rel_path ASC`
    )
    .all(packageKey ?? null, packageKey ?? null) as Array<{
    package_key: string;
    file_id: number;
    file_path: string;
    rel_path: string;
    component_name: string;
    line_count: number;
    template_lines: number;
    symbol_count: number;
    inline_http_count: number;
  }>;

  if (compRows.length === 0) return [];

  // Query all render edges (not DISTINCT) so multiple inline overlays (e.g. 6 <Dialog> blocks) are counted accurately
  const renderRows = db
    .query(
      `SELECT e.source_file_id AS file_id, e.target_name
       FROM symbol_edges e
       JOIN files f ON f.id = e.source_file_id
       JOIN packages p ON p.id = f.package_id
       WHERE e.edge_kind = 'renders'
         AND e.target_name IS NOT NULL
         AND (? IS NULL OR p.package_key = ?)`
    )
    .all(packageKey ?? null, packageKey ?? null) as Array<{
    file_id: number;
    target_name: string;
  }>;

  const rendersByFile = new Map<number, string[]>();
  for (const r of renderRows) {
    let list = rendersByFile.get(r.file_id);
    if (!list) {
      list = [];
      rendersByFile.set(r.file_id, list);
    }
    list.push(r.target_name);
  }

  const excludeMatcher = options?.excludeMatcher;
  const candidates: ExtractionCandidateItem[] = [];

  for (const row of compRows) {
    if (excludeMatcher && excludeMatcher(row.rel_path)) continue;

    const rawRenders = rendersByFile.get(row.file_id) ?? [];
    const families = new Set<string>();
    const overlayRootNames = new Set<string>();
    let overlayInstanceCount = 0;
    for (const target of rawRenders) {
      families.add(collapseCompoundFamily(target));
      if (isOverlayRootComponent(target)) {
        overlayRootNames.add(target);
        overlayInstanceCount++;
      }
    }

    const renderedComponentCount = families.size;
    const dialogRenderCount = overlayInstanceCount;
    const templateLines = row.template_lines ?? 0;
    const reasons: string[] = [];
    let score = 0;

    if (row.line_count > 1000) {
      score += 5;
      reasons.push(`Monolithic component (${row.line_count} lines > 1000)`);
    } else if (row.line_count > 700) {
      score += 4;
      reasons.push(`Very large component (${row.line_count} lines > 700)`);
    } else if (row.line_count > 500) {
      score += 3;
      reasons.push(`Very large component (${row.line_count} lines > 500)`);
    } else if (
      row.line_count > 300 &&
      (row.symbol_count >= 8 || (templateLines >= 300 && (renderedComponentCount >= 3 || dialogRenderCount >= 1)))
    ) {
      score += 2;
      reasons.push(
        row.symbol_count >= 8
          ? `Large component with substantial logic (${row.line_count} lines, ${row.symbol_count} local symbols)`
          : `Large interactive template component (${row.line_count} lines, ${templateLines} template lines)`
      );
    }

    if (templateLines >= 600 && (renderedComponentCount >= 2 || dialogRenderCount >= 1 || row.symbol_count >= 4)) {
      score += 3;
      reasons.push(`Massive template block (${templateLines} lines) — candidate for child component extraction`);
    } else if (templateLines >= 350 && (renderedComponentCount >= 3 || dialogRenderCount >= 1)) {
      score += 2;
      reasons.push(`Large template block (${templateLines} lines) — candidate for child component extraction`);
    }

    if (row.symbol_count >= 15) {
      score += 2;
      reasons.push(`High local symbol density (${row.symbol_count} symbols) — candidate for composable/hook extraction`);
    }

    if (renderedComponentCount >= 12) {
      score += 2;
      reasons.push(`High UI fan-out (renders ${renderedComponentCount} distinct component families)`);
    }

    if (row.inline_http_count >= 3) {
      score += 2;
      reasons.push(`Mixes UI with ${row.inline_http_count} inline HTTP calls — candidate for data-layer extraction`);
    }

    if (dialogRenderCount >= 3) {
      score += 2;
      reasons.push(
        `Renders ${dialogRenderCount} inline overlay/dialog instances (${[...overlayRootNames].slice(0, 4).join(', ')})`
      );
    }

    if (score < 2) continue;

    candidates.push({
      packageKey: row.package_key,
      filePath: row.file_path,
      relPath: row.rel_path,
      componentName: row.component_name,
      lineCount: row.line_count,
      templateLines,
      symbolCount: row.symbol_count,
      renderedComponentCount,
      dialogRenderCount,
      inlineHttpCount: row.inline_http_count,
      score,
      severity: score >= 4 ? 'high' : 'medium',
      reasons,
    });
  }

  const sortBy = options?.sortBy ?? 'score';
  const compare = (a: ExtractionCandidateItem, b: ExtractionCandidateItem): number => {
    if (sortBy === 'lines') {
      return b.lineCount - a.lineCount || b.score - a.score || a.relPath.localeCompare(b.relPath);
    }
    if (sortBy === 'templateLines') {
      return b.templateLines - a.templateLines || b.lineCount - a.lineCount || a.relPath.localeCompare(b.relPath);
    }
    if (sortBy === 'fanOut') {
      return b.renderedComponentCount - a.renderedComponentCount || b.score - a.score || a.relPath.localeCompare(b.relPath);
    }
    return (
      b.score - a.score ||
      b.lineCount - a.lineCount ||
      b.templateLines - a.templateLines ||
      b.symbolCount - a.symbolCount ||
      a.relPath.localeCompare(b.relPath)
    );
  };

  return candidates.sort(compare).slice(0, 25);
}
