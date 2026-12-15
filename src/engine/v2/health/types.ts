import type { DiagnosticRecord } from '../contracts';

export interface HealthCandidateItem {
  packageKey: string;
  symbolId: string;
  name: string;
  kind: string;
  filePath: string;
  relPath: string;
  workspacePath?: string;
  line: number;
  reason: string;
  confidence: 'medium' | 'low';
}

export interface ExtractionCandidateItem {
  packageKey: string;
  filePath: string;
  relPath: string;
  workspacePath?: string;
  componentName: string;
  lineCount: number;
  templateLines: number;
  symbolCount: number;
  renderedComponentCount: number;
  dialogRenderCount: number;
  inlineHttpCount: number;
  score: number;
  severity: 'high' | 'medium';
  reasons: string[];
}

export interface DuplicateCandidateItem {
  packageKey: string;
  files: [string, string];
  relPaths: [string, string];
  workspacePaths?: [string, string];
  sharedSymbols: string[];
  verifiedSimilarSymbols: string[];
  sharedRenderCount: number;
  confidence: 'high' | 'medium';
  reason: string;
}

export interface OrphanFileItem {
  packageKey: string;
  filePath: string;
  relPath: string;
  workspacePath?: string;
  framework: string;
  lineCount: number;
  primarySymbol?: string;
  reason: string;
  confidence: 'medium';
}

export type CouplingHotspotRole = 'god-hub' | 'high-fan-in' | 'high-fan-out';

export interface CouplingHotspotItem {
  packageKey: string;
  filePath: string;
  relPath: string;
  workspacePath?: string;
  framework: string;
  lineCount: number;
  symbolCount: number;
  fanIn: number;
  fanOut: number;
  instability: number;
  role: CouplingHotspotRole;
  primarySymbol?: string;
  reasons: string[];
}

export interface CircularDependencyItem {
  packageKey: string;
  cycle: string[];
  filePaths: string[];
  edgeKinds: string[];
  length: number;
  severity: 'high' | 'medium';
}

export type StateCouplingSeverity = 'high' | 'medium';

export interface StateCouplingHotspotItem {
  packageKey: string;
  stateName: string;
  targetFilePath?: string;
  targetRelPath?: string;
  writerFileCount: number;
  readerFileCount: number;
  totalFileCount: number;
  writeEdgeCount: number;
  readEdgeCount: number;
  sampleWriters: string[];
  severity: StateCouplingSeverity;
  reasons: string[];
}

export interface UntypedVueScriptItem {
  packageKey: string;
  filePath: string;
  relPath: string;
  workspacePath?: string;
  line: number;
  reason: string;
}

export interface DirectStorageAccessItem {
  packageKey: string;
  filePath: string;
  relPath: string;
  workspacePath?: string;
  storageKind: 'localStorage' | 'sessionStorage';
  line: number;
  snippet: string;
  reason: string;
}

export type ExtractionSortBy = 'score' | 'lines' | 'templateLines' | 'fanOut';

export interface HealthSignalOptions {
  excludeMatcher?: (relPath: string) => boolean;
  sortBy?: ExtractionSortBy;
  onDiagnostic?: (diagnostic: DiagnosticRecord) => void;
}
