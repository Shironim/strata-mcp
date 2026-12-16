import type { Database } from 'bun:sqlite';
import type {
  DiagnosticRecord,
  OmissionRecord,
  ServiceRuntimeOptions,
} from '../contracts';
import type { DecisionRecord } from '../decisions';
import type { SemanticProjectPool } from '../semantic';

export type GraphQueryKind =
  | 'definition'
  | 'references'
  | 'callHierarchy'
  | 'componentTree'
  | 'stateFlow'
  | 'impact';

export type GraphDirection = 'up' | 'down' | 'both';
export type GraphGroupBy = 'package' | 'file' | 'target' | 'none';

export interface GraphQueryTarget {
  symbolId?: string;
  file?: string;
  symbol?: string;
  member?: string;
  line?: number;
  column?: number;
}

export interface GraphQueryRequest extends ServiceRuntimeOptions {
  workspaceRoot: string;
  query: GraphQueryKind;
  target: GraphQueryTarget;
  direction?: GraphDirection;
  scope?: {
    packages?: string[];
    maxDepth?: number;
    internalOnly?: boolean;
    excludePaths?: string[];
  };
  groupBy?: GraphGroupBy;
  excludeGenerated?: boolean;
  limit?: number;
  cursor?: string;
}

export interface GraphLocationItem {
  packageKey: string;
  filePath: string;
  relPath: string;
  line: number;
  column: number;
  kind: string;
  snippet: string;
  sourceRef: string;
  isDefinition?: boolean;
  isWriteAccess?: boolean;
  edgeKind?: string;
  confidence?: string;
  ownerSymbolId?: string;
  ownerName?: string;
  targetSymbolId?: string;
  targetName?: string;
  targetFilePath?: string;
  targetRelPath?: string;
  callCount?: number;
  lines?: number[];
}

export interface ComponentTreeEdgeEvidence {
  line: number;
  column: number;
  sourceRef: string;
  edgeKind: string;
  confidence: string;
}

export type ComponentTreeNodeKind = 'component' | 'route' | 'file';

export interface ComponentTreeNodeItem {
  symbolId?: string;
  nodeKind: ComponentTreeNodeKind;
  packageKey: string;
  filePath: string;
  relPath: string;
  componentName: string;
  depth: number;
  isPage: boolean;
  evidence?: ComponentTreeEdgeEvidence;
  children: ComponentTreeNodeItem[];
  ancestors?: ComponentTreeNodeItem[];
}

export interface PackageGroupSummary {
  packageKey: string;
  count: number;
  fileCount: number;
}

export interface GraphQueryData {
  query: GraphQueryKind;
  targetSummary: string;
  items?: GraphLocationItem[];
  summaryByPackage?: PackageGroupSummary[];
  tree?: ComponentTreeNodeItem;
  decisions?: DecisionRecord[];
}

export interface ResolvedTarget {
  fileId: number;
  filePath: string;
  packageKey: string;
  symbolId?: number;
  symbolUid?: string;
  symbolName: string;
  symbolKind: string;
  offset: number;
}

export interface RawLocationDescriptor {
  packageKey: string;
  filePath: string;
  relPath?: string;
  contentHash?: string;
  line: number;
  column: number;
  startOffset: number;
  endOffset: number;
  kind: string;
  isDefinition?: boolean;
  isWriteAccess?: boolean;
  edgeKind?: string;
  confidence?: string;
  ownerSymbolId?: string;
  ownerName?: string;
  targetSymbolId?: string;
  targetName?: string;
  targetFilePath?: string;
  targetRelPath?: string;
  callCount?: number;
  lines?: number[];
}

export interface LocationItemBuilder {
  getFileMeta: (filePath: string) => { packageKey: string; relPath: string; contentHash?: string };
  getCachedFile: (filePath: string, hint?: { packageKey?: string; relPath?: string; contentHash?: string }) => {
    packageKey: string;
    relPath: string;
    lines: string[];
    starts: number[];
    rawLength: number;
    hash8: string;
  };
  computeColumn: (filePath: string, startOffset: number, fallbackLine: number, hint?: { packageKey?: string; relPath?: string; contentHash?: string }) => number;
  toLocationItem: (
    filePath: string,
    line: number,
    column: number,
    startOffset: number,
    endOffset: number,
    kind: string,
    extra?: Partial<GraphLocationItem> & { contentHash?: string }
  ) => GraphLocationItem;
  buildFromDescriptor: (desc: RawLocationDescriptor) => GraphLocationItem;
}

export interface GraphQueryContext {
  db: Database;
  absRoot: string;
  requestedRoot: string;
  request: GraphQueryRequest;
  semanticPool: SemanticProjectPool;
  limit: number;
  omissions: OmissionRecord[];
  diagnostics: DiagnosticRecord[];
  workspaceRevision: string | undefined;
  builder: LocationItemBuilder;
}
