import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, relative, resolve } from 'node:path';
import { collectFiles } from '../collector';
import { canonicalizePath } from '../path-resolver';
import { createQueryEnvelope, paginateItems, type DiagnosticRecord, type QueryEnvelope } from './contracts';
import { openSyncedWorkspaceDb } from './service-context';

export type ComponentTestStatus =
  | 'covered'
  | 'rendered_no_assertion'
  | 'imported_not_rendered'
  | 'untested';

export interface TestReferenceItem {
  testFilePath: string;
  testRelPath: string;
  status: Exclude<ComponentTestStatus, 'untested'>;
  hasAssertion: boolean;
}

export interface UntestedComponentItem {
  filePath: string;
  relPath: string;
  packageKey: string;
  framework: string;
  status: ComponentTestStatus;
  tests: TestReferenceItem[];
}

export interface UntestedComponentsData {
  verdict: 'clean' | 'affected';
  summary: {
    totalComponents: number;
    coveredCount: number;
    weakCount: number;
    untestedCount: number;
  };
  items: UntestedComponentItem[];
}

const TEST_FILE_RE =
  /(?:^|\/)(?:__tests__|tests?|spec|specs|e2e|cypress)\/|\.(?:test|spec)\.[a-z]+$/i;
const NON_UI_ROUTE_RE = /(?:^|\/)(?:route\.[tj]sx?|api\/.+\.[tj]sx?)$/i;
const IMPORT_SPECIFIER_RE =
  /(?:import\s+(?:[\s\S]*?\s+from\s+)?|export\s+[\s\S]*?\s+from\s+|(?:require|import|vi\.mock|jest\.mock)\s*\(\s*)['"]([^'"]+)['"]/g;
const ASSERTION_RE = /\b(?:expect|assert)\s*[.(]/;
const SOURCE_EXTS = ['', '.vue', '.svelte', '.astro', '.tsx', '.ts', '.jsx', '.js'];
const MAX_TEST_FILE_BYTES = 512 * 1024;

interface ParsedTestFile {
  testFilePath: string;
  testRelPath: string;
  specifiers: string[];
  content: string;
  hasAssertion: boolean;
}

function stemName(filePath: string): string {
  const base = basename(filePath);
  const ext = extname(base);
  return ext ? base.slice(0, -ext.length) : base;
}

function resolveImportCandidate(
  testFilePath: string,
  specifier: string,
  indexedByPath: Map<string, string>,
  indexedByRel: Map<string, string>
): string | null {
  if (specifier.startsWith('.')) {
    const baseDir = dirname(testFilePath);
    for (const ext of SOURCE_EXTS) {
      const candidate = canonicalizePath(resolve(baseDir, `${specifier}${ext}`));
      if (indexedByPath.has(candidate) || existsSync(candidate)) {
        return candidate;
      }
      if (ext === '') {
        for (const idxExt of ['.vue', '.svelte', '.astro', '.tsx', '.ts', '.jsx', '.js']) {
          const idxCandidate = canonicalizePath(resolve(baseDir, specifier, `index${idxExt}`));
          if (indexedByPath.has(idxCandidate) || existsSync(idxCandidate)) {
            return idxCandidate;
          }
        }
      }
    }
    return null;
  }

  const isSvelteLib = specifier.startsWith('$lib/');
  const normalized = specifier
    .replace(/^[@~]{1,2}\//, '')
    .replace(/^\$lib\//, '')
    .replace(/^src\//, '');
  const prefixes = isSvelteLib ? ['src/lib/', 'lib/', '', 'src/'] : ['', 'app/', 'src/'];

  for (const prefix of prefixes) {
    for (const ext of SOURCE_EXTS) {
      const direct = indexedByRel.get(`${prefix}${normalized}${ext}`);
      if (direct) return direct;
    }
  }

  if (normalized.includes('/')) {
    for (const ext of SOURCE_EXTS) {
      const suffix = `/${normalized}${ext}`;
      for (const [rel, abs] of indexedByRel) {
        if (rel.endsWith(suffix)) return abs;
      }
    }
  }

  return null;
}

function toPascalCase(stem: string): string {
  return stem
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('');
}

function extractImportedComponentAliases(content: string, stem: string): string[] {
  const safeStem = stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const importRe = new RegExp(
    `import\\s+([A-Za-z_$][\\w$]*)(?:\\s*,|\\s+from)\\s*[^;\\n]*['"][^'"]*(?:^|\\/)${safeStem}(?:\\.[a-z]+)?['"]`,
    'gi'
  );
  const aliases: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = importRe.exec(content)) !== null) {
    if (match[1]) aliases.push(match[1]);
  }
  return aliases;
}

function classifyTestForComponent(
  parsed: ParsedTestFile,
  componentFilePath: string
): Exclude<ComponentTestStatus, 'untested'> {
  const name = stemName(componentFilePath);
  const candidates = Array.from(
    new Set(
      [name, toPascalCase(name), ...extractImportedComponentAliases(parsed.content, name)].filter(
        Boolean
      )
    )
  );
  const escapedGroup = candidates
    .map((candidate) => candidate.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|');
  const renderedRe = new RegExp(
    `<(?:${escapedGroup})(?:\\s|>|\\/|\\r|\\n)|\\b(?:mount|mountSuspended|shallowMount|render|renderSuspended|renderWithProviders|h|createElement)\\s*\\(\\s*(?:${escapedGroup})\\b`
  );
  const isRendered = renderedRe.test(parsed.content);
  if (!isRendered) return 'imported_not_rendered';
  return parsed.hasAssertion ? 'covered' : 'rendered_no_assertion';
}

async function scanWorkspaceTests(absRoot: string): Promise<ParsedTestFile[]> {
  const allFiles = await collectFiles(absRoot, { includeTests: true });
  const parsed: ParsedTestFile[] = [];

  for (const filePath of allFiles) {
    const relPath = relative(absRoot, filePath).replace(/\\/g, '/');
    if (!TEST_FILE_RE.test(relPath)) continue;
    try {
      const st = statSync(filePath);
      if (!st.isFile() || st.size > MAX_TEST_FILE_BYTES) continue;
      const content = readFileSync(filePath, 'utf8');
      const specifiers: string[] = [];
      let match: RegExpExecArray | null;
      IMPORT_SPECIFIER_RE.lastIndex = 0;
      while ((match = IMPORT_SPECIFIER_RE.exec(content)) !== null) {
        if (match[1]) specifiers.push(match[1]);
      }
      parsed.push({
        testFilePath: canonicalizePath(filePath),
        testRelPath: relPath,
        specifiers,
        content,
        hasAssertion: ASSERTION_RE.test(content),
      });
    } catch {
      // Skip unreadable test files.
    }
  }

  return parsed;
}

/**
 * Finds test files referencing any of the given component/source file paths
 * and classifies whether each test renders and asserts on the target.
 */
export async function findTestsForFiles(
  workspaceRoot: string,
  targetFiles: Iterable<string>
): Promise<TestReferenceItem[]> {
  const absRoot = canonicalizePath(workspaceRoot);
  const targets = new Set<string>();
  const indexedByPath = new Map<string, string>();
  const indexedByRel = new Map<string, string>();

  for (const f of targetFiles) {
    const canon = isAbsolute(f) ? canonicalizePath(f) : canonicalizePath(resolve(absRoot, f));
    targets.add(canon);
    indexedByPath.set(canon, canon);
    indexedByRel.set(relative(absRoot, canon).replace(/\\/g, '/'), canon);
  }
  if (targets.size === 0) return [];

  const parsedTests = await scanWorkspaceTests(absRoot);
  const results: TestReferenceItem[] = [];
  const seen = new Set<string>();

  for (const pt of parsedTests) {
    for (const spec of pt.specifiers) {
      const resolved = resolveImportCandidate(pt.testFilePath, spec, indexedByPath, indexedByRel);
      if (resolved && targets.has(resolved) && !seen.has(pt.testFilePath)) {
        seen.add(pt.testFilePath);
        results.push({
          testFilePath: pt.testFilePath,
          testRelPath: pt.testRelPath,
          status: classifyTestForComponent(pt, resolved),
          hasAssertion: pt.hasAssertion,
        });
      }
    }
  }

  return results;
}

/**
 * Audits workspace UI components against discovered test files across all
 * supported frameworks (Vue, Svelte, Astro, React/TSX/JSX).
 */
export async function getUntestedComponents(options: {
  workspaceRoot: string;
  packageKey?: string;
  targetFile?: string;
  includeCovered?: boolean;
  limit?: number;
  cursor?: string;
  expectedRevision?: string;
}): Promise<QueryEnvelope<UntestedComponentsData>> {
  const { absRoot, db, workspaceRevision } = await openSyncedWorkspaceDb(options.workspaceRoot, {
    expectedRevision: options.expectedRevision,
  });

  const rows = db
    .query(
      `SELECT f.path, f.rel_path, f.framework, p.package_key
       FROM files f
       JOIN packages p ON p.id = f.package_id
       ${options.packageKey ? 'WHERE p.package_key = ?' : ''}
       ORDER BY f.rel_path ASC`
    )
    .all(...(options.packageKey ? [options.packageKey] : [])) as Array<{
    path: string;
    rel_path: string;
    framework: string;
    package_key: string;
  }>;

  const indexedByPath = new Map<string, string>();
  const indexedByRel = new Map<string, string>();
  const components: typeof rows = [];

  for (const r of rows) {
    const canon = canonicalizePath(r.path);
    indexedByPath.set(canon, canon);
    indexedByRel.set(r.rel_path.replace(/\\/g, '/'), canon);
    if (TEST_FILE_RE.test(r.rel_path) || NON_UI_ROUTE_RE.test(r.rel_path)) continue;
    if (
      r.framework === 'vue' ||
      r.framework === 'svelte' ||
      r.framework === 'astro' ||
      r.framework === 'react' ||
      /\.(vue|svelte|astro|tsx|jsx)$/i.test(r.rel_path)
    ) {
      components.push(r);
    }
  }

  const parsedTests = await scanWorkspaceTests(absRoot);
  const testsByTarget = new Map<string, TestReferenceItem[]>();

  for (const pt of parsedTests) {
    for (const spec of pt.specifiers) {
      const resolved = resolveImportCandidate(pt.testFilePath, spec, indexedByPath, indexedByRel);
      if (!resolved) continue;
      const list = testsByTarget.get(resolved) ?? [];
      if (!list.some((item) => item.testFilePath === pt.testFilePath)) {
        list.push({
          testFilePath: pt.testFilePath,
          testRelPath: pt.testRelPath,
          status: classifyTestForComponent(pt, resolved),
          hasAssertion: pt.hasAssertion,
        });
        testsByTarget.set(resolved, list);
      }
    }
  }

  const normalizedTarget = options.targetFile
    ? canonicalizePath(resolve(absRoot, options.targetFile))
    : null;

  let coveredCount = 0;
  let weakCount = 0;
  let untestedCount = 0;
  const items: UntestedComponentItem[] = [];

  for (const comp of components) {
    const canon = canonicalizePath(comp.path);
    if (normalizedTarget && canon !== normalizedTarget && comp.rel_path !== options.targetFile) {
      continue;
    }
    const tests = testsByTarget.get(canon) ?? [];
    let status: ComponentTestStatus = 'untested';
    if (tests.some((t) => t.status === 'covered')) {
      status = 'covered';
      coveredCount += 1;
    } else if (tests.some((t) => t.status === 'rendered_no_assertion')) {
      status = 'rendered_no_assertion';
      weakCount += 1;
    } else if (tests.some((t) => t.status === 'imported_not_rendered')) {
      status = 'imported_not_rendered';
      weakCount += 1;
    } else {
      untestedCount += 1;
    }

    if (options.includeCovered || normalizedTarget || status !== 'covered') {
      items.push({
        filePath: comp.path,
        relPath: comp.rel_path,
        packageKey: comp.package_key,
        framework: comp.framework,
        status,
        tests,
      });
    }
  }

  const limit = Math.max(1, Math.min(options.limit ?? 50, 200));
  const totalComponents = coveredCount + weakCount + untestedCount;
  const diagnostics: DiagnosticRecord[] = [];
  const { page: pagedItems, pagination } = paginateItems(
    items,
    limit,
    options.cursor,
    workspaceRevision,
    diagnostics
  );

  return createQueryEnvelope({
    scope: normalizedTarget ?? absRoot,
    verification: 'graph',
    workspaceRevision,
    data: {
      verdict: untestedCount > 0 || weakCount > 0 ? 'affected' : 'clean',
      summary: {
        totalComponents,
        coveredCount,
        weakCount,
        untestedCount,
      },
      items: pagedItems,
    },
    pagination,
    omissions: [],
    diagnostics,
  });
}
