import {
  STRATA_ENVELOPE_SCHEMA_VERSION,
  type DiagnosticRecord,
  type OmissionRecord,
  type QueryEnvelope,
} from './contracts';
import { queryDecisions } from './decisions';
import { ValidationError } from './errors';
import { getActiveEngineRuntime } from './runtime-container';
import { openSyncedWorkspaceDb } from './service-context';
import { executeCallHierarchyQuery } from './graph-queries/call-hierarchy';
import { executeComponentTreeQuery } from './graph-queries/component-tree';
import {
  executeDefinitionQuery,
  executeReferencesQuery,
} from './graph-queries/definition-references';
import { executeImpactQuery } from './graph-queries/impact';
import {
  createLocationItemBuilder,
  resolveTarget,
  VALID_QUERIES,
} from './graph-queries/shared';
import { executeStateFlowQuery } from './graph-queries/state-flow';
import type {
  GraphQueryContext,
  GraphQueryData,
  GraphQueryRequest,
} from './graph-queries/types';

export type {
  ComponentTreeEdgeEvidence,
  ComponentTreeNodeItem,
  GraphDirection,
  GraphGroupBy,
  GraphLocationItem,
  GraphQueryData,
  GraphQueryKind,
  GraphQueryRequest,
  GraphQueryTarget,
  PackageGroupSummary,
} from './graph-queries/types';

/**
 * Unified Graph Query Service:
 * Answers definition, references, callHierarchy, componentTree, stateFlow, and impact
 * using SQLite candidate filtering, TypeScript Language Service verification, and package-grouped summaries.
 */
export async function queryGraph(
  request: GraphQueryRequest
): Promise<QueryEnvelope<GraphQueryData>> {
  if (!VALID_QUERIES.has(request.query)) {
    throw new ValidationError(
      `Invalid graph query "${String(request.query)}". Expected one of: definition, references, callHierarchy, componentTree, stateFlow, impact.`
    );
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

  const omissions: OmissionRecord[] = [];
  const diagnostics: DiagnosticRecord[] = [];
  const ctx: GraphQueryContext = {
    db,
    absRoot,
    requestedRoot,
    request,
    semanticPool: request.semanticPool ?? getActiveEngineRuntime().semanticPool,
    limit: request.limit ?? 30,
    omissions,
    diagnostics,
    workspaceRevision,
    builder: createLocationItemBuilder(db, absRoot),
  };

  const withSchemaVersion = (env: QueryEnvelope<GraphQueryData>): QueryEnvelope<GraphQueryData> =>
    env.schemaVersion ? env : { schemaVersion: STRATA_ENVELOPE_SCHEMA_VERSION, ...env };

  // Special case: stateFlow can query by state identifier name directly even without file
  if (request.query === 'stateFlow') {
    return withSchemaVersion(executeStateFlowQuery(ctx));
  }

  const resolved = resolveTarget(db, absRoot, requestedRoot, request.target);

  switch (request.query) {
    case 'definition':
      return withSchemaVersion(executeDefinitionQuery(ctx, resolved));
    case 'references':
      return withSchemaVersion(executeReferencesQuery(ctx, resolved));
    case 'componentTree':
      return withSchemaVersion(executeComponentTreeQuery(ctx, resolved));
    case 'callHierarchy':
      return withSchemaVersion(executeCallHierarchyQuery(ctx, resolved));
    case 'impact': {
      const impactEnvelope = withSchemaVersion(executeImpactQuery(ctx, resolved));
      try {
        const decisionEnv = queryDecisions({
          workspaceRoot: absRoot,
          symbolId: resolved.symbolUid,
          file: resolved.filePath,
          symbol: resolved.symbolName,
          limit: 10,
        });
        if (decisionEnv.data.decisions.length > 0) {
          impactEnvelope.data.decisions = decisionEnv.data.decisions;
        }
      } catch {
        // Non-fatal: graph impact must succeed even if decision storage is unavailable.
      }
      return impactEnvelope;
    }
  }
}
