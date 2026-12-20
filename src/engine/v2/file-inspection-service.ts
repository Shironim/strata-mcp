import { existsSync, readFileSync, statSync } from 'node:fs';
import ts from 'typescript';
import { getDefaultPluginRegistry } from '../../contracts/plugin-registry';
import type { SfcBlockMetrics } from '../../contracts/plugin-types';
import { assertSafeOffset, lineStarts, positionFromLineStarts } from '../../utils/source-position';
import {
  createQueryEnvelope,
  type DiagnosticRecord,
  type OmissionRecord,
  type QueryEnvelope,
  type ServiceRuntimeOptions,
  type VerificationTier,
} from './contracts';
import { queryDecisions, type DecisionRecord } from './decisions';
import { NotFoundError, ValidationError } from './errors';
import {
  createApiRouteMatcher,
  createCallerEndpointResolver,
  extractHttpMethodFromCall,
  normalizeHttpUrl,
  type BoundaryBackendTargetHint,
  type OutboundHttpPayload,
} from './http-boundaries';
import { openSyncedWorkspaceDb, safeJsonParse } from './service-context';
import { parseTypeScript } from '../source-parser';
import { getActiveEngineRuntime } from './runtime-container';
import type { SemanticPropInfo } from './semantic';
import {
  createUnindexedFileNotFoundError,
  formatSourceRef,
  resolveIndexedPathWithinWorkspace,
  resolvePathWithinWorkspace,
  shortHashFromFull,
} from './source-ref';
import {
  extractSfcTemplateAnalysis,
  type TemplateOutlineItem,
} from './template-outline';

export type InspectSection = 'outline' | 'template_outline' | 'contract' | 'boundaries' | 'imports';

export interface InspectFileRequest extends ServiceRuntimeOptions {
  workspaceRoot: string;
  path: string;
  sections?: InspectSection[];
  resolveTypes?: boolean;
}

export interface OutlineSymbolItem {
  symbolId: string;
  name: string;
  kind: string;
  isExported: boolean;
  isDefault: boolean;
  signature: string;
  startLine: number;
  endLine: number;
  sourceRef: string;
}

export type { BoundaryBackendTargetHint };

export interface OutboundHttpBoundaryItem {
  client: string;
  method: string;
  url: string;
  filePath: string;
  line: number;
  source: 'inline' | 'composable';
  viaSymbol?: string;
  backendTargetHint?: BoundaryBackendTargetHint;
}

export interface ImportSummaryItem {
  specifier: string;
  resolvedFilePath: string | null;
  isTypeOnly: boolean;
  line: number;
}

export interface VueModelContractItem {
  name: string;
  type?: string;
  required: boolean;
}

export interface RenderedEdgeContractItem {
  ownerSymbolId: string | null;
  ownerName: string | null;
  targetSymbolId: string | null;
  targetName: string;
  targetFilePath: string | null;
  targetRelPath: string | null;
  targetPackageKey: string | null;
  edgeKind: 'renders';
  line: number;
  column: number;
  sourceRef: string;
  confidence: string;
  isDynamic: boolean;
}

export interface FileInspectionData {
  filePath: string;
  sourceBytes?: number;
  packageKey: string;
  framework: string;
  renderBoundary: string;
  boundaryDirective: string | null;
  blockMetrics?: SfcBlockMetrics;
  outline?: OutlineSymbolItem[];
  templateOutline?: TemplateOutlineItem[];
  contract?: {
    props: SemanticPropInfo[];
    emits: string[];
    models: VueModelContractItem[];
    slots: string[];
    renderedComponents: string[];
    renderedEdges?: RenderedEdgeContractItem[];
  };
  boundaries?: {
    outboundHttp: OutboundHttpBoundaryItem[];
  };
  imports?: ImportSummaryItem[];
  decisions?: DecisionRecord[];
}

const VALID_SECTIONS = new Set<InspectSection>([
  'outline',
  'template_outline',
  'contract',
  'boundaries',
  'imports',
]);

/**
 * File Inspection Service (Outline & Public Contract — body-free):
 * Combines indexed SQLite symbols/edges with TypeScript TypeChecker prop expansion
 * and 1-hop semantic composable outbound-HTTP tracing.
 */
function recordOutboundHttpEdge(params: {
  payloadJson: string | null;
  targetName: string;
  filePath: string;
  lineNumber: number;
  startOffset: number;
  endOffset: number;
  source: 'inline' | 'composable';
  viaSymbol?: string;
  getSourceRaw: () => string;
  seenBoundary: Set<string>;
  outboundHttp: NonNullable<FileInspectionData['boundaries']>['outboundHttp'];
  diagnostics: DiagnosticRecord[];
}): boolean {
  const payload = safeJsonParse<OutboundHttpPayload>(params.payloadJson, {});
  let method: string;
  if (params.source === 'inline') {
    method = extractHttpMethodFromCall(
      params.getSourceRaw(),
      params.startOffset,
      params.endOffset,
      payload.method
    );
  } else if (payload.method) {
    method = payload.method.toUpperCase();
  } else {
    const calleeRaw = params.getSourceRaw();
    method = calleeRaw
      ? extractHttpMethodFromCall(calleeRaw, params.startOffset, params.endOffset)
      : 'GET';
  }

  const url = normalizeHttpUrl(payload.url ?? params.targetName);
  const key = `${method}:${url}:${params.filePath}:${params.lineNumber}`;
  if (params.seenBoundary.has(key)) return false;
  params.seenBoundary.add(key);

  if (method === 'DYNAMIC' || payload.isDynamicMethod) {
    params.diagnostics.push({
      code: 'DYNAMIC_HTTP_METHOD',
      message: params.viaSymbol
        ? `HTTP method for "${url}" via ${params.viaSymbol} (${params.filePath}:${params.lineNumber}) is determined dynamically at runtime.`
        : `HTTP method for "${url}" at line ${params.lineNumber} is determined dynamically at runtime.`,
      filePath: params.filePath,
    });
  }

  params.outboundHttp.push({
    client: payload.client ?? 'fetch',
    method,
    url,
    filePath: params.filePath,
    line: params.lineNumber,
    source: params.source,
    ...(params.viaSymbol ? { viaSymbol: params.viaSymbol } : {}),
  });
  return true;
}

export async function inspectFile(
  request: InspectFileRequest
): Promise<QueryEnvelope<FileInspectionData>> {
  if (!request.path || !request.path.trim()) {
    throw new ValidationError('inspect_file requires a non-empty file "file_path".');
  }
  const sections: InspectSection[] = request.sections?.length
    ? request.sections
    : ['outline', 'contract', 'boundaries'];
  for (const s of sections) {
    if (!VALID_SECTIONS.has(s)) {
      throw new ValidationError(
        `Invalid inspect section "${String(s)}". Expected one of: outline, template_outline, contract, boundaries, imports.`
      );
    }
  }

  const { absRoot, requestedRoot, db, workspaceRevision } = await openSyncedWorkspaceDb(
    request.workspaceRoot,
    {
      db: request.db,
      dbFilename: request.dbFilename,
      requestedRoot: request.requestedRoot,
      skipSync: request.skipSync,
      expectedRevision: request.expectedRevision,
      semanticPool: request.semanticPool,
      syncCoordinator: request.syncCoordinator,
    }
  );
  const targetFile = resolveIndexedPathWithinWorkspace(db, absRoot, requestedRoot, request.path);
  if (!existsSync(targetFile)) {
    throw new NotFoundError(`File not found: "${targetFile}"`);
  }
  if (!statSync(targetFile).isFile()) {
    throw new ValidationError(`Target path must be a file, not a directory: "${targetFile}"`);
  }

  const fileRow = db
    .query(
      `SELECT f.id, f.path, f.rel_path, f.framework, f.content_hash,
              f.render_boundary, f.boundary_directive, f.contract_json,
              p.package_key
       FROM files f
       JOIN packages p ON p.id = f.package_id
       WHERE f.path = ?`
    )
    .get(targetFile) as {
    id: number;
    path: string;
    rel_path: string;
    framework: string;
    content_hash: string;
    render_boundary: string | null;
    boundary_directive: string | null;
    contract_json: string | null;
    package_key: string;
  } | null;

  if (!fileRow) {
    throw createUnindexedFileNotFoundError(absRoot, targetFile);
  }

  const targetStat = statSync(targetFile);
  if (targetStat.size > 5 * 1024 * 1024) {
    throw new ValidationError(`File exceeds 5 MiB inspection limit (${targetStat.size} bytes): ${targetFile}`);
  }
  const rawBuffer = readFileSync(targetFile);
  if (rawBuffer.subarray(0, 8192).includes(0)) {
    throw new ValidationError(`Binary file cannot be inspected as source text: ${targetFile}`);
  }
  const rawContent = rawBuffer.toString('utf8');
  const hash8 = shortHashFromFull(fileRow.content_hash);
  const resolveTypes = request.resolveTypes !== false;
  const semanticPool = request.semanticPool ?? getActiveEngineRuntime().semanticPool;

  let verification: VerificationTier = 'graph';
  const omissions: OmissionRecord[] = [];
  const diagnostics: DiagnosticRecord[] = [];

  // Surface projection omissions (e.g. dynamic spreads) from indexed contract metadata
  const parsedContract = fileRow.contract_json
    ? (JSON.parse(fileRow.contract_json) as {
        slots?: string[];
        emits?: string[];
        models?: VueModelContractItem[];
        blockMetrics?: FileInspectionData['blockMetrics'];
        omissions?: Array<{ code: string; originalStart: number; originalEnd: number; reason: string }>;
      })
    : {};

  const rawOmissions = parsedContract.omissions ?? [];
  if (rawOmissions.length > 0) {
    const rawStarts = lineStarts(rawContent);
    for (const om of rawOmissions) {
      assertSafeOffset(rawContent, om.originalStart);
      const pos = positionFromLineStarts(rawStarts, om.originalStart);
      omissions.push({
        code: om.code,
        filePath: targetFile,
        line: pos.line,
        column: pos.column,
        reason: om.reason,
        sourceRef: formatSourceRef(targetFile, hash8, om.originalStart, om.originalEnd),
      });
    }
  }

  const needsTemplateOutline = sections.includes('template_outline');
  const sfcAnalysis =
    needsTemplateOutline || !parsedContract.blockMetrics
      ? extractSfcTemplateAnalysis(rawContent, targetFile)
      : { blockMetrics: parsedContract.blockMetrics, templateOutline: [] };
  const data: FileInspectionData = {
    filePath: targetFile,
    sourceBytes: Buffer.byteLength(rawContent, 'utf8'),
    packageKey: fileRow.package_key,
    framework: fileRow.framework,
    renderBoundary: fileRow.render_boundary ?? 'universal',
    boundaryDirective: fileRow.boundary_directive,
    blockMetrics: sfcAnalysis.blockMetrics,
  };

  if (sections.includes('template_outline')) {
    data.templateOutline = sfcAnalysis.templateOutline;
  }

  if (sections.includes('outline')) {
    const symRows = db
      .query(
        `SELECT symbol_uid, name, kind, is_exported, is_default, signature,
                start_offset, end_offset, start_line, end_line
         FROM symbols
         WHERE file_id = ?
         ORDER BY start_offset ASC, id ASC`
      )
      .all(fileRow.id) as Array<{
      symbol_uid: string;
      name: string;
      kind: string;
      is_exported: number;
      is_default: number;
      signature: string | null;
      start_offset: number;
      end_offset: number;
      start_line: number;
      end_line: number;
    }>;

    data.outline = symRows.map((s) => ({
      symbolId: s.symbol_uid,
      name: s.name,
      kind: s.kind,
      isExported: s.is_exported === 1,
      isDefault: s.is_default === 1,
      signature: s.signature ?? s.name,
      startLine: s.start_line,
      endLine: s.end_line,
      sourceRef: formatSourceRef(targetFile, hash8, s.start_offset, s.end_offset),
    }));
  }

  if (sections.includes('contract')) {
    let props: SemanticPropInfo[] = [];
    let emits: string[] = parsedContract.emits ?? [];
    if (resolveTypes) {
      try {
        props = semanticPool.expandComponentProps(absRoot, targetFile);
        if (emits.length === 0 && fileRow.framework === 'vue') {
          emits = semanticPool.expandComponentEmits(absRoot, targetFile);
        }
        verification = 'semantic';
      } catch (err) {
        verification = 'syntax-fallback';
        diagnostics.push({
          code: 'SEMANTIC_PROP_EXPANSION_FAILED',
          message: err instanceof Error ? err.message : String(err),
          filePath: targetFile,
        });
      }
    } else {
      diagnostics.push({
        code: 'CONTRACT_TYPES_UNRESOLVED',
        message: 'resolve_types is false; set resolve_types=true to expand TypeScript component prop and emit types.',
        filePath: targetFile,
      });
    }

    const rawStarts = lineStarts(rawContent);
    const MAX_RENDERED_EDGES = 200;
    const renderedEdgeRows = db
      .query(
        `SELECT e.target_name, e.line_number, e.start_offset, e.end_offset, e.confidence, e.is_dynamic,
                ss.symbol_uid AS owner_symbol_uid, ss.name AS owner_name,
                ts.symbol_uid AS target_symbol_uid, ts.name AS target_sym_name,
                tf.path AS target_file_path, tf.rel_path AS target_rel_path, tp.package_key AS target_package_key
         FROM symbol_edges e
         LEFT JOIN symbols ss ON ss.id = e.source_symbol_id
         LEFT JOIN symbols ts ON ts.id = e.target_symbol_id
         LEFT JOIN files tf ON tf.id = e.target_file_id
         LEFT JOIN packages tp ON tp.id = tf.package_id
         WHERE e.source_file_id = ? AND e.edge_kind = 'renders'
         ORDER BY e.line_number ASC, e.start_offset ASC`
      )
      .all(fileRow.id) as Array<{
      target_name: string;
      line_number: number;
      start_offset: number;
      end_offset: number;
      confidence: string;
      is_dynamic: number;
      owner_symbol_uid: string | null;
      owner_name: string | null;
      target_symbol_uid: string | null;
      target_sym_name: string | null;
      target_file_path: string | null;
      target_rel_path: string | null;
      target_package_key: string | null;
    }>;

    const renderedComponentNames: string[] = [];
    const seenCompNames = new Set<string>();
    for (const r of renderedEdgeRows) {
      if (!seenCompNames.has(r.target_name)) {
        seenCompNames.add(r.target_name);
        renderedComponentNames.push(r.target_name);
      }
    }
    renderedComponentNames.sort((a, b) => a.localeCompare(b));

    if (renderedEdgeRows.length > MAX_RENDERED_EDGES) {
      diagnostics.push({
        code: 'RENDERED_EDGES_TRUNCATED',
        message: `File has ${renderedEdgeRows.length} rendered component edges; contract.renderedEdges is capped at ${MAX_RENDERED_EDGES}. Use query_graph(call_hierarchy) with pagination for the full list.`,
        filePath: targetFile,
      });
    }

    const renderedEdges: RenderedEdgeContractItem[] = renderedEdgeRows
      .slice(0, MAX_RENDERED_EDGES)
      .map((r) => {
        const col =
          rawContent.length > 0 && r.start_offset >= 0 && r.start_offset <= rawContent.length
            ? positionFromLineStarts(rawStarts, r.start_offset).column
            : 1;
        return {
          ownerSymbolId: r.owner_symbol_uid,
          ownerName: r.owner_name,
          targetSymbolId: r.target_symbol_uid,
          targetName: r.target_sym_name ?? r.target_name,
          targetFilePath: r.target_file_path,
          targetRelPath: r.target_rel_path,
          targetPackageKey: r.target_package_key,
          edgeKind: 'renders',
          line: r.line_number,
          column: col,
          sourceRef: formatSourceRef(targetFile, hash8, r.start_offset, r.end_offset),
          confidence: r.confidence,
          isDynamic: r.is_dynamic === 1,
        };
      });

    data.contract = {
      props,
      emits,
      models: parsedContract.models ?? [],
      slots: parsedContract.slots ?? [],
      renderedComponents: renderedComponentNames,
      renderedEdges,
    };
  }

  if (sections.includes('boundaries')) {
    const outboundHttp: OutboundHttpBoundaryItem[] = [];
    const seenBoundary = new Set<string>();

    // 1. Direct inline outbound_http edges from the SQLite index
    const inlineRows = db
      .query(
        `SELECT target_name, line_number, start_offset, end_offset, payload_json
         FROM symbol_edges
         WHERE source_file_id = ? AND edge_kind = 'outbound_http'
         ORDER BY line_number ASC`
      )
      .all(fileRow.id) as Array<{
      target_name: string;
      line_number: number;
      start_offset: number;
      end_offset: number;
      payload_json: string | null;
    }>;

    for (const row of inlineRows) {
      recordOutboundHttpEdge({
        payloadJson: row.payload_json,
        targetName: row.target_name,
        filePath: targetFile,
        lineNumber: row.line_number,
        startOffset: row.start_offset,
        endOffset: row.end_offset,
        source: 'inline',
        getSourceRaw: () => rawContent,
        seenBoundary,
        outboundHttp,
        diagnostics,
      });
    }

    // 2. Graph-first 1-hop tracing through imported OR auto-imported composables/functions
    const graphCoveredCalls = new Set<string>();
    const calleeRawCache = new Map<string, string>();
    const getCalleeRaw = (calleePath: string): string => {
      let cached = calleeRawCache.get(calleePath);
      if (cached === undefined) {
        try {
          const safePath = resolvePathWithinWorkspace(absRoot, calleePath);
          if (existsSync(safePath)) {
            const st = statSync(safePath);
            if (st.size <= 2 * 1024 * 1024) {
              const buf = readFileSync(safePath);
              cached = buf.subarray(0, 4096).includes(0) ? '' : buf.toString('utf8');
            } else {
              cached = '';
            }
          } else {
            cached = '';
          }
        } catch {
          cached = '';
        }
        calleeRawCache.set(calleePath, cached);
      }
      return cached;
    };

    const graphComposableRows = db
      .query(
        `SELECT DISTINCT
           ce.target_name AS via_symbol,
           tf.id AS callee_file_id,
           tf.path AS callee_path,
           he.target_name AS http_target,
           he.line_number,
           he.start_offset,
           he.end_offset,
           he.payload_json
         FROM symbol_edges ce
         JOIN files tf ON tf.id = COALESCE(
           ce.target_file_id,
           (SELECT s.file_id FROM symbols s WHERE s.name = ce.target_name AND s.is_exported = 1 LIMIT 1)
         )
         JOIN symbol_edges he ON he.source_file_id = tf.id AND he.edge_kind = 'outbound_http'
         WHERE ce.source_file_id = ?
           AND ce.edge_kind IN ('calls', 'reads_state')
           AND tf.id != ?
         ORDER BY he.line_number ASC`
      )
      .all(fileRow.id, fileRow.id) as Array<{
      via_symbol: string;
      callee_file_id: number;
      callee_path: string;
      http_target: string;
      line_number: number;
      start_offset: number;
      end_offset: number;
      payload_json: string | null;
    }>;

    for (const row of graphComposableRows) {
      graphCoveredCalls.add(row.via_symbol);
      recordOutboundHttpEdge({
        payloadJson: row.payload_json,
        targetName: row.http_target,
        filePath: row.callee_path,
        lineNumber: row.line_number,
        startOffset: row.start_offset,
        endOffset: row.end_offset,
        source: 'composable',
        viaSymbol: row.via_symbol,
        getSourceRaw: () => getCalleeRaw(row.callee_path),
        seenBoundary,
        outboundHttp,
        diagnostics,
      });
    }

    // 2b. Semantic fallback only for called identifiers not already covered by SQLite graph edges
    if (resolveTypes) {
      const doc = getDefaultPluginRegistry().projectFile(targetFile, rawContent, fileRow.content_hash);
      if (doc) {
        const sf = parseTypeScript(doc.virtualPath, doc.virtualCode, ts.ScriptKind.TSX);
        const calledIdentifiers: Array<{ name: string; origOffset: number }> = [];
        const visitedNames = new Set<string>();
        const collectCalls = (node: ts.Node) => {
          if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
            const name = node.expression.text;
            if (
              !visitedNames.has(name) &&
              !graphCoveredCalls.has(name) &&
              !['fetch', '$fetch', 'defineProps', 'defineEmits', 'withDefaults'].includes(name)
            ) {
              const mapped = doc.toOriginalSpan(node.expression.getStart(sf), node.expression.getEnd());
              if (mapped) {
                visitedNames.add(name);
                calledIdentifiers.push({ name, origOffset: mapped.start });
              }
            }
          }
          ts.forEachChild(node, collectCalls);
        };
        collectCalls(sf);

        for (const call of calledIdentifiers) {
          let defs;
          try {
            defs = semanticPool.getDefinitionsAtOffset(absRoot, targetFile, call.origOffset + 1);
          } catch (err) {
            diagnostics.push({
              code: 'SEMANTIC_BOUNDARY_DEF_FAILED',
              message: `Failed to resolve semantic definitions for ${call.name} in ${targetFile}: ${err instanceof Error ? err.message : String(err)}`,
            });
            continue;
          }
          for (const def of defs) {
            if (def.filePath === targetFile || def.filePath.endsWith('.d.ts')) continue;
            const calleeFileRow = db
              .query('SELECT id, path FROM files WHERE path = ?')
              .get(def.filePath) as { id: number; path: string } | null;
            if (!calleeFileRow) continue;

            const calleeHttpRows = db
              .query(
                `SELECT target_name, line_number, start_offset, end_offset, payload_json
                 FROM symbol_edges
                 WHERE source_file_id = ? AND edge_kind = 'outbound_http'
                 ORDER BY line_number ASC`
              )
              .all(calleeFileRow.id) as Array<{
              target_name: string;
              line_number: number;
              start_offset: number;
              end_offset: number;
              payload_json: string | null;
            }>;

            if (calleeHttpRows.length === 0) continue;
            for (const row of calleeHttpRows) {
              const recorded = recordOutboundHttpEdge({
                payloadJson: row.payload_json,
                targetName: row.target_name,
                filePath: calleeFileRow.path,
                lineNumber: row.line_number,
                startOffset: row.start_offset,
                endOffset: row.end_offset,
                source: 'composable',
                viaSymbol: call.name,
                getSourceRaw: () => getCalleeRaw(calleeFileRow.path),
                seenBoundary,
                outboundHttp,
                diagnostics,
              });
              if (recorded) verification = 'semantic';
            }
          }
        }
      }
    }

    if (outboundHttp.length > 0) {
      const matchApiRoute = createApiRouteMatcher(db);
      const resolveFromCallers = createCallerEndpointResolver(db, matchApiRoute);
      for (const item of outboundHttp) {
        let hint = matchApiRoute(item.url, item.method);
        if (!hint) {
          const resolved = resolveFromCallers(item.url, item.method, fileRow.id, fileRow.rel_path);
          const matched = resolved.find((entry) => entry.hint !== undefined);
          if (matched?.hint) {
            hint = matched.hint;
            item.url = matched.url;
          }
        }
        if (hint) item.backendTargetHint = hint;
      }
    }

    data.boundaries = { outboundHttp };
  }

  if (sections.includes('imports')) {
    const impRows = db
      .query(
        `SELECT e.target_name, tf.path AS target_path, e.line_number, e.payload_json
         FROM symbol_edges e
         LEFT JOIN files tf ON tf.id = e.target_file_id
         WHERE e.source_file_id = ? AND e.edge_kind = 'imports'
         ORDER BY e.line_number ASC`
      )
      .all(fileRow.id) as Array<{
      target_name: string;
      target_path: string | null;
      line_number: number;
      payload_json: string | null;
    }>;

    data.imports = impRows.map((r) => {
      const payload = safeJsonParse<{ isTypeOnly?: boolean }>(r.payload_json, {});
      return {
        specifier: r.target_name,
        resolvedFilePath: r.target_path,
        isTypeOnly: Boolean(payload.isTypeOnly),
        line: r.line_number,
      };
    });
  }

  try {
    const decisionEnv = queryDecisions({
      workspaceRoot: absRoot,
      file: targetFile,
      limit: 10,
    });
    if (decisionEnv.data.decisions.length > 0) {
      data.decisions = decisionEnv.data.decisions;
    }
  } catch {
    // Non-fatal: inspection must succeed even if decision storage is unavailable.
  }

  return createQueryEnvelope({
    scope: targetFile,
    verification,
    ...(workspaceRevision ? { workspaceRevision } : {}),
    data,
    omissions,
    diagnostics,
  });
}
