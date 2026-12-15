import type { Database } from 'bun:sqlite';
import {
  extractJsxTemplateFingerprints,
  extractSvelteTemplateFingerprints,
  extractVueTemplateFingerprints,
  type TemplateSubtreeFingerprint,
} from '../template-fingerprints';

export {
  extractJsxTemplateFingerprints,
  extractSvelteTemplateFingerprints,
  extractVueTemplateFingerprints,
  type TemplateSubtreeFingerprint,
};

export interface TemplateCloneSample {
  packageKey: string;
  filePath: string;
  relPath: string;
  startLine: number;
  endLine: number;
  lineCount: number;
}

export interface TemplateCloneClusterItem {
  packageKey: string;
  hash: string;
  patternSummary: string;
  fileCount: number;
  occurrenceCount: number;
  avgLineCount: number;
  similarity: number;
  confidence: 'high' | 'medium';
  samples: TemplateCloneSample[];
}

function shingleJaccard(a: readonly string[], b: readonly string[]): number {
  if (a.length < 4 || b.length < 4) return 0;
  const setA = new Set(a);
  const setB = new Set(b);
  let inter = 0;
  for (const tok of setA) {
    if (setB.has(tok)) inter++;
  }
  const union = setA.size + setB.size - inter;
  return union === 0 ? 0 : inter / union;
}

export interface TemplateCloneOptions {
  excludeMatcher?: (relPath: string) => boolean;
}

/**
 * Aggregates cross-file structural `<template>` clone clusters from indexed `contract_json`
 * fingerprints without re-reading source files from disk.
 */
export function computeTemplateCloneClusters(
  db: Database,
  packageKey?: string,
  options?: TemplateCloneOptions
): TemplateCloneClusterItem[] {
  const rows = db
    .query(
      `SELECT p.package_key, f.path AS file_path, f.rel_path, f.contract_json
       FROM files f
       JOIN packages p ON p.id = f.package_id
       WHERE f.template_lines >= 20
         AND f.contract_json IS NOT NULL
         AND (? IS NULL OR p.package_key = ?)
       ORDER BY p.package_key ASC, f.rel_path ASC`
    )
    .all(packageKey ?? null, packageKey ?? null) as Array<{
    package_key: string;
    file_path: string;
    rel_path: string;
    contract_json: string;
  }>;

  if (rows.length < 2) return [];

  const excludeMatcher = options?.excludeMatcher;

  interface IndexedFp {
    packageKey: string;
    filePath: string;
    relPath: string;
    fp: TemplateSubtreeFingerprint;
  }

  const byPkgHash = new Map<string, IndexedFp[]>();
  const allFpsByPkg = new Map<string, IndexedFp[]>();

  for (const row of rows) {
    if (excludeMatcher && excludeMatcher(row.rel_path)) continue;
    let parsed: { templateFingerprints?: TemplateSubtreeFingerprint[] };
    try {
      parsed = JSON.parse(row.contract_json) as {
        templateFingerprints?: TemplateSubtreeFingerprint[];
      };
    } catch {
      continue;
    }
    const fps = parsed.templateFingerprints;
    if (!Array.isArray(fps) || fps.length === 0) continue;

    for (const fp of fps) {
      const entry: IndexedFp = {
        packageKey: row.package_key,
        filePath: row.file_path,
        relPath: row.rel_path,
        fp,
      };
      const exactKey = `${row.package_key}\0${fp.hash}`;
      let list = byPkgHash.get(exactKey);
      if (!list) {
        list = [];
        byPkgHash.set(exactKey, list);
      }
      list.push(entry);

      let pkgList = allFpsByPkg.get(row.package_key);
      if (!pkgList) {
        pkgList = [];
        allFpsByPkg.set(row.package_key, pkgList);
      }
      pkgList.push(entry);
    }
  }

  const clusters: TemplateCloneClusterItem[] = [];
  const exactMatchedFilePairs = new Set<string>();

  // 1. Exact structural hash clusters across >= 2 distinct files
  for (const entries of byPkgHash.values()) {
    const distinctFiles = new Map<string, IndexedFp>();
    for (const e of entries) {
      if (!distinctFiles.has(e.filePath)) {
        distinctFiles.set(e.filePath, e);
      }
    }
    if (distinctFiles.size < 2) continue;

    const ordered = [...distinctFiles.values()].sort((a, b) => a.relPath.localeCompare(b.relPath));
    const pairBound = Math.min(ordered.length, 40);
    for (let i = 0; i < pairBound; i++) {
      for (let j = i + 1; j < pairBound; j++) {
        exactMatchedFilePairs.add(`${ordered[i]!.filePath}\0${ordered[j]!.filePath}`);
      }
    }

    const avgLineCount = Math.round(
      ordered.reduce((sum, e) => sum + e.fp.lineCount, 0) / ordered.length
    );

    clusters.push({
      packageKey: ordered[0]!.packageKey,
      hash: ordered[0]!.fp.hash,
      patternSummary: ordered[0]!.fp.summary,
      fileCount: ordered.length,
      occurrenceCount: entries.length,
      avgLineCount,
      similarity: 1,
      confidence: 'high',
      samples: ordered.slice(0, 6).map((e) => ({
        packageKey: e.packageKey,
        filePath: e.filePath,
        relPath: e.relPath,
        startLine: e.fp.startLine,
        endLine: e.fp.endLine,
        lineCount: e.fp.lineCount,
      })),
    });
  }

  // 2. Bounded near-clone detection (Jaccard >= 0.80) for top subtrees not already exact-matched
  for (const [pkgKey, entries] of allFpsByPkg.entries()) {
    // Bound pairwise comparisons to top 120 largest fingerprints per package for O(1) latency
    const topEntries = [...entries]
      .filter((e) => e.fp.shingles.length >= 5)
      .sort((a, b) => b.fp.nodeCount - a.fp.nodeCount || a.relPath.localeCompare(b.relPath))
      .slice(0, 120);

    const usedInNearCluster = new Set<number>();
    for (let i = 0; i < topEntries.length; i++) {
      if (usedInNearCluster.has(i)) continue;
      const anchor = topEntries[i]!;
      const group: Array<{ idx: number; entry: IndexedFp; sim: number }> = [
        { idx: i, entry: anchor, sim: 1 },
      ];
      const seenFiles = new Set<string>([anchor.filePath]);

      for (let j = i + 1; j < topEntries.length; j++) {
        if (usedInNearCluster.has(j)) continue;
        const cand = topEntries[j]!;
        if (seenFiles.has(cand.filePath)) continue;
        if (cand.fp.hash === anchor.fp.hash) continue;
        // Skip pairs already covered by an exact structural clone
        const pairKey =
          anchor.filePath < cand.filePath
            ? `${anchor.filePath}\0${cand.filePath}`
            : `${cand.filePath}\0${anchor.filePath}`;
        if (exactMatchedFilePairs.has(pairKey)) continue;

        const sim = shingleJaccard(anchor.fp.shingles, cand.fp.shingles);
        if (sim >= 0.8) {
          seenFiles.add(cand.filePath);
          group.push({ idx: j, entry: cand, sim });
        }
      }

      if (group.length >= 2) {
        for (const g of group) usedInNearCluster.add(g.idx);
        const ordered = group
          .map((g) => g.entry)
          .sort((a, b) => a.relPath.localeCompare(b.relPath));
        const avgSim =
          Math.round(
            (group.slice(1).reduce((s, g) => s + g.sim, 0) / (group.length - 1)) * 100
          ) / 100;
        const avgLineCount = Math.round(
          ordered.reduce((sum, e) => sum + e.fp.lineCount, 0) / ordered.length
        );

        clusters.push({
          packageKey: pkgKey,
          hash: `near:${anchor.fp.hash}`,
          patternSummary: anchor.fp.summary,
          fileCount: ordered.length,
          occurrenceCount: ordered.length,
          avgLineCount,
          similarity: avgSim,
          confidence: avgSim >= 0.9 ? 'high' : 'medium',
          samples: ordered.slice(0, 6).map((e) => ({
            packageKey: e.packageKey,
            filePath: e.filePath,
            relPath: e.relPath,
            startLine: e.fp.startLine,
            endLine: e.fp.endLine,
            lineCount: e.fp.lineCount,
          })),
        });
      }
    }
  }

  return clusters
    .sort(
      (a, b) =>
        (a.confidence === b.confidence ? 0 : a.confidence === 'high' ? -1 : 1) ||
        b.fileCount * b.avgLineCount - a.fileCount * a.avgLineCount ||
        b.fileCount - a.fileCount ||
        a.hash.localeCompare(b.hash)
    )
    .slice(0, 15);
}
