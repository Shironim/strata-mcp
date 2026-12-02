import type {
  FrontendFrameworkId,
  ProjectionOmission,
  SfcBlockMetrics,
} from '../../../plugins/types';

export type ExtractedSymbolKind =
  | 'component'
  | 'function'
  | 'class'
  | 'method'
  | 'composable'
  | 'store'
  | 'context'
  | 'type'
  | 'interface'
  | 'enum'
  | 'variable'
  | 'prop'
  | 'emit'
  | 'slot'
  | 'model';

export interface ExtractedSymbol {
  symbolUid: string;
  name: string;
  kind: ExtractedSymbolKind;
  parentSymbolUid?: string;
  isExported: boolean;
  isDefault: boolean;
  signature: string;
  startOffset: number;
  endOffset: number;
  startLine: number;
  endLine: number;
  meta?: Record<string, unknown>;
}

export type ExtractedEdgeKind =
  | 'imports'
  | 'reexports'
  | 'renders'
  | 'calls'
  | 'reads_state'
  | 'writes_state'
  | 'watches_state'
  | 'passes_prop'
  | 'listens_event'
  | 'provides_context'
  | 'consumes_context'
  | 'extends_type'
  | 'outbound_http'
  | 'submits_form';

export interface ExtractedEdge {
  sourceSymbolUid?: string;
  targetFilePath?: string;
  targetName: string;
  edgeKind: ExtractedEdgeKind;
  isDynamic: boolean;
  confidence: 'syntax' | 'semantic' | 'heuristic';
  lineNumber: number;
  startOffset: number;
  endOffset: number;
  payload?: Record<string, unknown>;
}

export interface Tier1ExtractionResult {
  filePath: string;
  relPath: string;
  framework: string;
  contentHash: string;
  lineCount: number;
  templateLines: number;
  isPage: boolean;
  isLayout: boolean;
  renderBoundary: string;
  boundaryDirective?: string;
  symbols: ExtractedSymbol[];
  edges: ExtractedEdge[];
  omissionsCount: number;
  contractSummary: Record<string, unknown>;
}
