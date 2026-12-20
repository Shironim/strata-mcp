import { existsSync } from 'node:fs';
import { dirname, normalize, resolve } from 'node:path';
import ts from 'typescript';
import type { RouteParam } from '../../contracts/types';
import { canonicalizePath } from '../path-resolver';
import { contains } from '../project-ownership';
import { readSourceFile } from '../source-file';
import { parseTypeScript } from '../source-parser';
import {
  discoverWorkspacePackages,
  matchOwningPackage,
  resolvePackageAliasImport,
  type WorkspacePackageInfo,
} from '../workspace-packages';

/**
 * Extracts route parameters from a normalized route path string (e.g. [id], [...slug], [[...slug]]).
 */
export function extractRouteParams(routePath: string): RouteParam[] {
  const params: RouteParam[] = [];
  const segments = routePath.split('/');

  for (const seg of segments) {
    const optCatchAll = seg.match(/^\[\[\.\.\.([A-Za-z0-9_$]+)\]\]$/);
    if (optCatchAll?.[1] !== undefined) {
      params.push({ name: optCatchAll[1], type: 'optional-catch-all' });
      continue;
    }

    const catchAll = seg.match(/^\[\.\.\.([A-Za-z0-9_$]+)\]$/);
    if (catchAll?.[1] !== undefined) {
      params.push({ name: catchAll[1], type: 'catch-all' });
      continue;
    }

    const dynamic = seg.match(/^\[([A-Za-z0-9_$]+)\]$/);
    if (dynamic?.[1] !== undefined) {
      params.push({ name: dynamic[1], type: 'dynamic' });
      continue;
    }

    // 4. Vue router colon parameters (:param, :pathMatch(.*)*, etc.)
    const colonParam = seg.match(/^:([A-Za-z0-9_$]+)(\(.*?\))?(\*|\+)?$/);
    if (colonParam?.[1] !== undefined) {
      const isCatchAll = colonParam[3] === '*' || colonParam[3] === '+';
      params.push({ name: colonParam[1], type: isCatchAll ? 'catch-all' : 'dynamic' });
      continue;
    }
  }

  return params;
}

export interface RouteScanDiagnostic {
  code: string;
  reason: string;
  filePath?: string;
}

/**
 * Extracts exported HTTP methods (GET, POST, etc.) from an API route file.
 */
export async function extractApiHandlers(
  filePath: string,
  diagnostics?: RouteScanDiagnostic[]
): Promise<string[]> {
  try {
    const content = await readSourceFile(filePath);
    const methods = new Set<string>();
    const httpMethods = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS'];
    const sf = parseTypeScript(filePath, content, ts.ScriptKind.TS);
    for (const statement of sf.statements) {
      if (ts.isExportDeclaration(statement) && !statement.isTypeOnly && statement.exportClause && ts.isNamedExports(statement.exportClause)) {
        for (const entry of statement.exportClause.elements) if (!entry.isTypeOnly) methods.add(entry.name.text);
      } else if ((ts.isFunctionDeclaration(statement) || ts.isVariableStatement(statement))
        && statement.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword)
        && !statement.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.DefaultKeyword)) {
        if (ts.isFunctionDeclaration(statement) && statement.name) methods.add(statement.name.text);
        if (ts.isVariableStatement(statement)) for (const declaration of statement.declarationList.declarations) {
          if (ts.isIdentifier(declaration.name)) methods.add(declaration.name.text);
        }
      }
    }
    const handlers = httpMethods.filter(method => methods.has(method));
    return handlers.length > 0 ? handlers : ['ALL'];
  } catch (err) {
    diagnostics?.push({
      code: 'ROUTE_HANDLER_READ_FAILED',
      reason: `Failed to extract API handlers: ${err instanceof Error ? err.message : String(err)}`,
      filePath,
    });
    return [];
  }
}

export async function loadRouterConfigAst(
  routerConfigFile: string,
  projectRoot?: string,
  diagnostics?: RouteScanDiagnostic[]
): Promise<{
  sf: ts.SourceFile;
  dir: string;
  absConfig: string;
  ownerPkg: WorkspacePackageInfo | undefined;
} | null> {
  let content: string;
  try {
    content = await readSourceFile(routerConfigFile);
  } catch (err) {
    diagnostics?.push({
      code: 'ROUTER_CONFIG_READ_FAILED',
      reason: `Failed to read router config: ${err instanceof Error ? err.message : String(err)}`,
      filePath: routerConfigFile,
    });
    return null;
  }
  let sf: ts.SourceFile;
  try {
    sf = parseTypeScript(routerConfigFile, content);
  } catch (err) {
    diagnostics?.push({
      code: 'ROUTER_CONFIG_PARSE_FAILED',
      reason: `Failed to parse router config: ${err instanceof Error ? err.message : String(err)}`,
      filePath: routerConfigFile,
    });
    return null;
  }
  const dir = dirname(routerConfigFile);
  const absConfig = canonicalizePath(routerConfigFile);
  const rootHint = projectRoot ? canonicalizePath(projectRoot) : dirname(dir);
  const packages = discoverWorkspacePackages(rootHint);
  const ownerPkg = matchOwningPackage(absConfig, packages) ?? packages[0];
  return { sf, dir, absConfig, ownerPkg };
}

export function collectRouterImports(sf: ts.SourceFile): Map<string, string> {
  const importMap = new Map<string, string>();
  for (const statement of sf.statements) {
    if (
      ts.isImportDeclaration(statement) &&
      statement.importClause &&
      ts.isStringLiteral(statement.moduleSpecifier)
    ) {
      const modulePath = statement.moduleSpecifier.text;
      if (statement.importClause.name) {
        importMap.set(statement.importClause.name.text, modulePath);
      }
      if (
        statement.importClause.namedBindings &&
        ts.isNamedImports(statement.importClause.namedBindings)
      ) {
        for (const el of statement.importClause.namedBindings.elements) {
          importMap.set(el.name.text, modulePath);
        }
      }
    }
  }
  return importMap;
}

export function resolveRouterComponentPath(
  specifier: string,
  dir: string,
  ownerPkg: WorkspacePackageInfo | undefined,
  extensions: readonly string[]
): string {
  if (!specifier.startsWith('.') && ownerPkg) {
    const aliased = resolvePackageAliasImport(specifier, ownerPkg);
    if (aliased) return normalize(aliased);
  }
  const candidate = resolve(dir, specifier);
  for (const ext of extensions) {
    const p = candidate + ext;
    if (existsSync(p)) return normalize(canonicalizePath(p));
  }
  return normalize(candidate);
}

export function findDynamicImportSpecifier(node: ts.Node): string | undefined {
  let found: string | undefined;
  const walk = (n: ts.Node) => {
    if (found) return;
    if (
      ts.isCallExpression(n) &&
      n.expression.kind === ts.SyntaxKind.ImportKeyword &&
      n.arguments.length > 0
    ) {
      const arg = n.arguments[0];
      if (arg && (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg))) {
        found = arg.text;
        return;
      }
    }
    ts.forEachChild(n, walk);
  };
  walk(node);
  return found;
}

/**
 * Walks up from `fileDir` to `baseDir`, collecting matching layout files ordered root-to-leaf.
 */
export function collectLayoutChain(
  baseDir: string,
  fileDir: string,
  layoutFiles: string[],
  matchLayout?: (layoutFile: string) => boolean
): string[] {
  const chain: string[] = [];
  let cur = fileDir;
  while (contains(baseDir, cur)) {
    const match = layoutFiles.find(
      (l) => dirname(l) === cur && (!matchLayout || matchLayout(l))
    );
    if (match) {
      chain.unshift(normalize(match));
    }
    if (cur === baseDir) break;
    cur = dirname(cur);
  }
  return chain;
}
