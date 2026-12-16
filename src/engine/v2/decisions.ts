import { isAbsolute, relative, resolve } from 'node:path';
import { createQueryEnvelope, type QueryEnvelope } from './contracts';
import { DomainError } from './errors';
import { defaultWarmDbPool, ensureDecisionsSchema } from './schema-v3';
import { canonicalizePath } from '../path-resolver';

export interface DecisionRecord {
  id: number;
  workspaceRoot: string;
  targetKey: string;
  symbolId?: string;
  filePath?: string;
  decision: string;
  reason: string;
  tags: string[];
  createdAt: string;
  invalidatedAt?: string;
}

export interface RememberDecisionOptions {
  workspaceRoot: string;
  symbolId?: string;
  file?: string;
  symbol?: string;
  decision: string;
  reason: string;
  tags?: string[];
  invalidatePrevious?: boolean;
}

export interface QueryDecisionsOptions {
  workspaceRoot: string;
  symbolId?: string;
  file?: string;
  symbol?: string;
  tag?: string;
  asOf?: string;
  includeInvalidated?: boolean;
  limit?: number;
}

function normalizeDecisionFile(absRoot: string, rawFile?: string): string | undefined {
  const trimmed = rawFile?.trim();
  if (!trimmed) return undefined;
  const resolved = isAbsolute(trimmed)
    ? canonicalizePath(trimmed)
    : canonicalizePath(resolve(absRoot, trimmed));
  const rel = relative(absRoot, resolved).replace(/\\/g, '/');
  return rel && !rel.startsWith('..') ? rel : trimmed.replace(/\\/g, '/');
}

function buildTargetKey(opts: { symbolId?: string; file?: string; symbol?: string }): string {
  const sid = opts.symbolId?.trim();
  if (sid) return `symbol_id:${sid}`;
  const file = opts.file?.trim();
  const sym = opts.symbol?.trim();
  if (file && sym) return `file:${file}#${sym}`;
  if (file) return `file:${file}`;
  if (sym) return `symbol:${sym}`;
  return '';
}

function mapRow(row: {
  id: number;
  workspace_root: string;
  target_key: string;
  symbol_id: string | null;
  file_path: string | null;
  decision: string;
  reason: string;
  tags_json: string;
  created_at: string;
  invalidated_at: string | null;
}): DecisionRecord {
  let tags: string[] = [];
  try {
    const parsed = JSON.parse(row.tags_json);
    if (Array.isArray(parsed)) tags = parsed.filter((t): t is string => typeof t === 'string');
  } catch {
    tags = [];
  }
  return {
    id: row.id,
    workspaceRoot: row.workspace_root,
    targetKey: row.target_key,
    ...(row.symbol_id ? { symbolId: row.symbol_id } : {}),
    ...(row.file_path ? { filePath: row.file_path } : {}),
    decision: row.decision,
    reason: row.reason,
    tags,
    createdAt: row.created_at,
    ...(row.invalidated_at ? { invalidatedAt: row.invalidated_at } : {}),
  };
}

export function rememberDecision(options: RememberDecisionOptions): QueryEnvelope<{ stored: DecisionRecord }> {
  const absRoot = canonicalizePath(options.workspaceRoot);
  const decision = options.decision.trim();
  const reason = options.reason.trim();
  if (!decision) {
    throw new DomainError('VALIDATION_ERROR', 'remember_decision requires a non-empty decision string.');
  }
  if (!reason) {
    throw new DomainError('VALIDATION_ERROR', 'remember_decision requires a non-empty reason string.');
  }
  const normalizedFile = normalizeDecisionFile(absRoot, options.file);
  const targetKey = buildTargetKey({ ...options, file: normalizedFile });
  if (!targetKey) {
    throw new DomainError(
      'VALIDATION_ERROR',
      'remember_decision requires at least one of symbol_id, file, or symbol.'
    );
  }

  const db = defaultWarmDbPool.get(absRoot);
  ensureDecisionsSchema(db);
  const now = new Date().toISOString();
  const tags = Array.isArray(options.tags)
    ? options.tags.map((t) => t.trim()).filter(Boolean)
    : [];

  const stored = db.transaction(() => {
    if (options.invalidatePrevious) {
      db.query(
        'UPDATE decisions SET invalidated_at = ? WHERE workspace_root = ? AND target_key = ? AND invalidated_at IS NULL'
      ).run(now, absRoot, targetKey);
    }
    const res = db
      .query(
        `INSERT INTO decisions (workspace_root, target_key, symbol_id, file_path, decision, reason, tags_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        absRoot,
        targetKey,
        options.symbolId?.trim() || null,
        normalizedFile || null,
        decision,
        reason,
        JSON.stringify(tags),
        now
      );
    const id = Number(res.lastInsertRowid);
    const row = db.query('SELECT * FROM decisions WHERE id = ?').get(id) as Parameters<typeof mapRow>[0];
    return mapRow(row);
  })();

  return createQueryEnvelope({
    scope: absRoot,
    verification: 'graph',
    data: { stored },
    omissions: [],
    diagnostics: [],
  });
}

export function queryDecisions(
  options: QueryDecisionsOptions
): QueryEnvelope<{ decisions: DecisionRecord[]; total: number }> {
  const absRoot = canonicalizePath(options.workspaceRoot);
  const db = defaultWarmDbPool.get(absRoot);
  ensureDecisionsSchema(db);

  const clauses: string[] = ['workspace_root = ?'];
  const params: Array<string | number> = [absRoot];

  const normalizedFile = normalizeDecisionFile(absRoot, options.file);
  const targetKey = buildTargetKey({ ...options, file: normalizedFile });
  if (targetKey) {
    clauses.push('(target_key = ? OR symbol_id = ? OR file_path = ?)');
    params.push(
      targetKey,
      options.symbolId?.trim() || '__none__',
      normalizedFile || '__none__'
    );
  }

  if (options.asOf?.trim()) {
    const asOf = options.asOf.trim();
    clauses.push('created_at <= ?');
    params.push(asOf);
    if (!options.includeInvalidated) {
      clauses.push('(invalidated_at IS NULL OR invalidated_at > ?)');
      params.push(asOf);
    }
  } else if (!options.includeInvalidated) {
    clauses.push('invalidated_at IS NULL');
  }

  const limit = Math.max(1, Math.min(200, options.limit ?? 50));
  const wantedTag = options.tag?.trim().toLowerCase();
  const sql = wantedTag
    ? `SELECT * FROM decisions WHERE ${clauses.join(' AND ')} ORDER BY id DESC`
    : `SELECT * FROM decisions WHERE ${clauses.join(' AND ')} ORDER BY id DESC LIMIT ?`;
  const rows = (wantedTag
    ? db.query(sql).all(...params)
    : db.query(sql).all(...params, limit)) as Array<Parameters<typeof mapRow>[0]>;
  let decisions = rows.map(mapRow);

  if (wantedTag) {
    decisions = decisions.filter((d) => d.tags.some((t) => t.toLowerCase() === wantedTag)).slice(0, limit);
  }

  return createQueryEnvelope({
    scope: absRoot,
    verification: 'graph',
    data: {
      decisions,
      total: decisions.length,
    },
    omissions: [],
    diagnostics: [],
  });
}
