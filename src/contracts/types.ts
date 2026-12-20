export type SfcBlockType =
  | 'template'
  | 'script'
  | 'scriptSetup'
  | 'style'
  | 'custom'
  | 'frontmatter'
  | 'astroTemplate';

export interface Position {
  line: number;
  column: number;
  offset: number;
}

export type SourcePosition = Position;

export interface SourceLocation {
  start: Position;
  end: Position;
}

export interface SourceSnapshot {
  file: string;
  sha256: string;
  encoding: 'utf-8';
  offsetUnit: 'utf16';
  lineCount: number;
}

export interface SourceRef {
  sha256: string;
  startOffset: number;
  endOffset: number;
}

export interface SourceLineRange {
  startLine: number;
  endLine: number;
}

export type EvidenceBasis = 'source' | 'derived' | 'heuristic';
export type EvidenceResolution = 'resolved' | 'candidate' | 'unresolved' | 'unsupported';

export interface Evidence {
  basis: EvidenceBasis;
  resolution: EvidenceResolution;
  method: string;
  reason?: string;
  refs?: SourceRef[];
}

export interface InputDependency {
  path: string;
  hash: string;
  isExternal: boolean;
}

export interface SfcBlock {
  type: SfcBlockType;
  content: string;
  lang: string;
  loc: SourceLocation;
  scoped?: boolean;
  module?: boolean | string;
  attrs?: Record<string, string | true>;
}

export interface SfcDescriptor {
  filename: string;
  rawContent: string;
  template: SfcBlock | null;
  script: SfcBlock | null;
  scriptSetup: SfcBlock | null;
  styles: SfcBlock[];
  customBlocks: SfcBlock[];
  diagnostics?: Array<{ code: string; message: string }>;
}

export interface AstroDescriptor {
  filename: string;
  rawContent: string;
  frontmatter: SfcBlock | null;
  template: SfcBlock | null;
  scripts?: SfcBlock[];
  styles?: SfcBlock[];
  diagnostics?: Array<{ code: string; message: string }>;
}

export interface SvelteDescriptor {
  filename: string;
  rawContent: string;
  instance: SfcBlock | null;
  module: SfcBlock | null;
  template: SfcBlock | null;
  styles?: SfcBlock[];
  legacySlots?: ComponentSlotDetail[];
  diagnostics?: Array<{ code: string; message: string }>;
}

export interface ProjectOwnershipInfo {
  scopeRoot: string | null;
  ownerRoot: string | null;
  status: 'owned' | 'unverified' | 'conflict' | 'outside-scope';
  applicationFramework: 'next' | 'nuxt' | 'astro' | 'svelte' | null;
  appRoot: string | null;
  configFiles: string[];
  dependencies: InputDependency[];
  diagnostics: Array<{ code: string; reason: string }>;
}

export interface ComponentSlotDetail {
  name: string;
  isScoped: boolean;
  description?: string;
  bindings?: string[];
  payload?: Record<string, string>;
}

export interface UnresolvedMetadataField {
  field: string;
  expression: string;
  reason: string;
}

export interface NuxtPageMetaContract {
  layout?: string | false;
  middleware?: string[];
  alias?: string[];
  keepalive?: boolean;
  pageTransition?: boolean;
  customMetaKeys: string[];
  unresolvedFields?: UnresolvedMetadataField[];
}

export interface NextSegmentConfigContract {
  dynamic?: 'auto' | 'force-dynamic' | 'error' | 'force-static' | string;
  dynamicParams?: boolean;
  revalidate?: false | 0 | number;
  fetchCache?: 'auto' | 'default-cache' | 'only-cache' | 'force-cache' | 'force-no-store' | 'default-no-store' | 'only-no-store' | string;
  runtime?: 'nodejs' | 'edge' | string;
  preferredRegion?: string | string[];
  maxDuration?: number;
  hasGenerateMetadata?: boolean;
  hasGenerateStaticParams?: boolean;
  unresolvedFields?: UnresolvedMetadataField[];
}

export interface NextEffectiveSegmentConfig {
  scope: 'observed-segment-config';
  config: Pick<NextSegmentConfigContract, 'revalidate' | 'runtime' | 'preferredRegion' | 'maxDuration'>;
  sources: InputDependency[];
  freshness: 'current' | 'stale';
  unresolvedFields: UnresolvedMetadataField[];
  limitations: string[];
}

export interface ResolveRouteEntryResult {
  matched: boolean;
  routePath: string;
  matchedPattern?: string;
  filePath?: string;
  framework?: RouteFramework;
  layouts?: string[];
  params?: Record<string, string>;
  availableRoutes?: string[];
}

export interface EngineMetadata {
  engine?: 'in-memory-ast' | 'sqlite-graph-cache' | 'ast-grep' | 'template-similarity-comparator' | string;
  durationMs?: number;
  cached?: boolean;
  syncGeneration?: number;
  configFingerprint?: string;
  version?: string;
  framework?: string;
}

export type RouteFramework =
  | 'next-app'
  | 'next-pages'
  | 'nuxt'
  | 'astro'
  | 'inertia'
  | 'vue-router'
  | 'react-router'
  | 'sveltekit'
  | 'angular-router'
  | 'unknown';

export type RouteType =
  | 'page'
  | 'api'
  | 'layout'
  | 'loading'
  | 'error'
  | 'not-found'
  | 'template'
  | 'default';

export interface RouteParam {
  name: string;
  type: 'dynamic' | 'catch-all' | 'optional-catch-all';
}

export interface RouteInfo {
  path: string;
  filePath: string;
  type: RouteType;
  framework: RouteFramework;
  params: RouteParam[];
  layouts?: string[];
  handlers?: string[];
  nuxtPageMeta?: NuxtPageMetaContract;
  routeGroups?: string[];
  parallelSlot?: string;
  intercepting?: string;
  nextSegmentConfig?: NextSegmentConfigContract;
  redirect?: string;
  nextEffectiveSegmentConfig?: NextEffectiveSegmentConfig;
}

export interface RouteManifestResult {
  projectContext?: ProjectOwnershipInfo;
  framework: RouteFramework;
  baseDirectory: string;
  totalRoutes: number;
  routes: RouteInfo[];
  viewMode?: 'summary' | 'full' | 'tree';
  summaries?: Record<string, number>;
  _meta?: EngineMetadata;
}

export interface ScanRoutesOptions {
  targetPath: string;
  excludeDirs?: string[];
  scopePath?: string;
  frameworkHint?: RouteFramework;
  prefix?: string;
  view?: 'summary' | 'full' | 'tree';
  outputFormat?: 'text' | 'json';
}
