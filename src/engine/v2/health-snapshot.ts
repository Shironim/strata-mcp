import type { Database } from 'bun:sqlite';
import type { DuplicateCandidateItem, ExtractionCandidateItem } from './health-signals';
import type { TemplateCloneClusterItem } from './template-clones';
import type { HealthCandidateItem } from './workspace-map-service';

export type HealthSnapshotAction = 'save' | 'diff' | 'clear';

export interface HealthSnapshotExtractionEntry {
  score: number;
  lineCount: number;
  templateLines: number;
  dialogRenderCount: number;
}

export interface HealthSnapshot {
  version: 1;
  label: string;
  capturedAt: string;
  packageKey: string | null;
  unusedComponentKeys: string[];
  extractionByFile: Record<string, HealthSnapshotExtractionEntry>;
  duplicatePairKeys: string[];
  templateCloneHashes: string[];
}

export interface HealthExtractionImprovement {
  relPath: string;
  beforeLines: number;
  afterLines: number;
  beforeScore: number;
  afterScore: number;
}

export interface HealthDiffSummary {
  label: string;
  baselineCapturedAt: string;
  unusedComponents: {
    before: number;
    after: number;
    resolved: string[];
    added: string[];
  };
  extractionCandidates: {
    before: number;
    after: number;
    resolved: string[];
    improved: HealthExtractionImprovement[];
    added: string[];
  };
  duplicateCandidates: {
    before: number;
    after: number;
    resolved: string[];
    added: string[];
  };
  templateClones: {
    before: number;
    after: number;
    resolvedCount: number;
    addedCount: number;
  };
}

function snapshotMetaKey(packageKey: string | undefined, label: string): string {
  const pkg = packageKey?.trim() || '*';
  const safeLabel = label.trim() || 'baseline';
  return `health_snapshot:${pkg}:${safeLabel}`;
}

export function buildHealthSnapshot(params: {
  label: string;
  packageKey?: string;
  unusedComponents: readonly HealthCandidateItem[];
  extractionCandidates: readonly ExtractionCandidateItem[];
  duplicateCandidates: readonly DuplicateCandidateItem[];
  templateClones: readonly TemplateCloneClusterItem[];
}): HealthSnapshot {
  const extractionByFile: Record<string, HealthSnapshotExtractionEntry> = {};
  for (const e of params.extractionCandidates) {
    extractionByFile[e.relPath] = {
      score: e.score,
      lineCount: e.lineCount,
      templateLines: e.templateLines,
      dialogRenderCount: e.dialogRenderCount,
    };
  }

  return {
    version: 1,
    label: params.label.trim() || 'baseline',
    capturedAt: new Date().toISOString(),
    packageKey: params.packageKey ?? null,
    unusedComponentKeys: params.unusedComponents.map((u) => `${u.relPath}#${u.name}`).sort(),
    extractionByFile,
    duplicatePairKeys: params.duplicateCandidates
      .map((d) => `${d.relPaths[0]} <-> ${d.relPaths[1]}`)
      .sort(),
    templateCloneHashes: params.templateClones.map((c) => c.hash).sort(),
  };
}

export function saveHealthSnapshot(
  db: Database,
  packageKey: string | undefined,
  snapshot: HealthSnapshot
): void {
  const key = snapshotMetaKey(packageKey, snapshot.label);
  db.run('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)', [key, JSON.stringify(snapshot)]);
}

export function loadHealthSnapshot(
  db: Database,
  packageKey: string | undefined,
  label = 'baseline'
): HealthSnapshot | null {
  const key = snapshotMetaKey(packageKey, label);
  const row = db.query('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | null;
  if (!row) return null;
  try {
    const parsed = JSON.parse(row.value) as HealthSnapshot;
    if (parsed && parsed.version === 1) return parsed;
    return null;
  } catch {
    return null;
  }
}

export function clearHealthSnapshot(
  db: Database,
  packageKey: string | undefined,
  label = 'baseline'
): boolean {
  const key = snapshotMetaKey(packageKey, label);
  const res = db.run('DELETE FROM meta WHERE key = ?', [key]);
  return res.changes > 0;
}

export function computeHealthDiff(
  baseline: HealthSnapshot,
  current: HealthSnapshot
): HealthDiffSummary {
  const baseUnused = new Set(baseline.unusedComponentKeys);
  const curUnused = new Set(current.unusedComponentKeys);
  const resolvedUnused = [...baseUnused].filter((k) => !curUnused.has(k)).sort();
  const addedUnused = [...curUnused].filter((k) => !baseUnused.has(k)).sort();

  const baseExtKeys = Object.keys(baseline.extractionByFile);
  const curExtKeys = Object.keys(current.extractionByFile);
  const resolvedExt: string[] = [];
  const improvedExt: HealthExtractionImprovement[] = [];
  const addedExt: string[] = [];

  for (const rel of baseExtKeys) {
    const before = baseline.extractionByFile[rel]!;
    const after = current.extractionByFile[rel];
    if (!after) {
      resolvedExt.push(rel);
    } else if (after.score < before.score || before.lineCount - after.lineCount >= 50) {
      improvedExt.push({
        relPath: rel,
        beforeLines: before.lineCount,
        afterLines: after.lineCount,
        beforeScore: before.score,
        afterScore: after.score,
      });
    }
  }
  for (const rel of curExtKeys) {
    if (!baseline.extractionByFile[rel]) {
      addedExt.push(rel);
    }
  }
  resolvedExt.sort();
  improvedExt.sort((a, b) => (b.beforeLines - b.afterLines) - (a.beforeLines - a.afterLines));
  addedExt.sort();

  const baseDups = new Set(baseline.duplicatePairKeys);
  const curDups = new Set(current.duplicatePairKeys);
  const resolvedDups = [...baseDups].filter((k) => !curDups.has(k)).sort();
  const addedDups = [...curDups].filter((k) => !baseDups.has(k)).sort();

  const baseClones = new Set(baseline.templateCloneHashes);
  const curClones = new Set(current.templateCloneHashes);
  const resolvedClones = [...baseClones].filter((h) => !curClones.has(h)).length;
  const addedClones = [...curClones].filter((h) => !baseClones.has(h)).length;

  return {
    label: baseline.label,
    baselineCapturedAt: baseline.capturedAt,
    unusedComponents: {
      before: baseUnused.size,
      after: curUnused.size,
      resolved: resolvedUnused,
      added: addedUnused,
    },
    extractionCandidates: {
      before: baseExtKeys.length,
      after: curExtKeys.length,
      resolved: resolvedExt,
      improved: improvedExt,
      added: addedExt,
    },
    duplicateCandidates: {
      before: baseDups.size,
      after: curDups.size,
      resolved: resolvedDups,
      added: addedDups,
    },
    templateClones: {
      before: baseClones.size,
      after: curClones.size,
      resolvedCount: resolvedClones,
      addedCount: addedClones,
    },
  };
}
