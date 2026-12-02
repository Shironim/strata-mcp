import type { DiagnosticRecord, OmissionRecord, QueryEnvelope } from './contracts';
import { ValidationError } from './errors';
import { defaultSemanticPool } from './semantic';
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
      skipSync: request.skipSync,
    }
  );

  const omissions: OmissionRecord[] = [];
  const diagnostics: DiagnosticRecord[] = [];
  const ctx: GraphQueryContext = {
    db,
    absRoot,
    requestedRoot,
    request,
    semanticPool: request.semanticPool ?? defaultSemanticPool,
    limit: request.limit ?? 30,
    omissions,
    diagnostics,
    workspaceRevision,
    builder: createLocationItemBuilder(db),
  };

  // Special case: stateFlow can query by state identifier name directly even without file
  if (request.query === 'stateFlow') {
    return executeStateFlowQuery(ctx);
  }

  const resolved = resolveTarget(db, absRoot, requestedRoot, request.target);

  switch (request.query) {
    case 'definition':
      return executeDefinitionQuery(ctx, resolved);
    case 'references':
      return executeReferencesQuery(ctx, resolved);
    case 'componentTree':
      return executeComponentTreeQuery(ctx, resolved);
    case 'callHierarchy':
      return executeCallHierarchyQuery(ctx, resolved);
    case 'impact':
      return executeImpactQuery(ctx, resolved);
  }
}
