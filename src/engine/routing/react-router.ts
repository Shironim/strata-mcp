import { readSourceFile } from '../source-file';
import { existsSync } from 'node:fs';
import { dirname, join, normalize, resolve } from 'node:path';
import ts from 'typescript';
import { canonicalizePath } from '../path-resolver';
import { discoverWorkspacePackages, matchOwningPackage, resolvePackageAliasImport } from '../v2/workspace-packages';
import type { RouteInfo } from '../../types';
import { extractRouteParams } from './shared';

/**
 * Scans a React Router configuration file (e.g. src/router/index.tsx) using TypeScript AST.
 * Supports createBrowserRouter/createHashRouter/createMemoryRouter route arrays and JSX <Route path="..." />.
 */
export async function scanReactRouterFromConfig(
  routerConfigFile: string,
  projectRoot?: string
): Promise<RouteInfo[] | null> {
  let content: string;
  try {
    content = await readSourceFile(routerConfigFile);
  } catch {
    return null;
  }
  let sf: ts.SourceFile;
  try {
    sf = ts.createSourceFile(routerConfigFile, content, ts.ScriptTarget.Latest, true);
  } catch {
    return null;
  }

  const routes: RouteInfo[] = [];
  const dir = dirname(routerConfigFile);
  const absConfig = canonicalizePath(routerConfigFile);
  const rootHint = projectRoot ? canonicalizePath(projectRoot) : dirname(dir);
  const packages = discoverWorkspacePackages(rootHint);
  const ownerPkg = matchOwningPackage(absConfig, packages) ?? packages[0];

  const importMap = new Map<string, string>();
  const lazyMap = new Map<string, string>();
  const arrayVarMap = new Map<string, ts.ArrayLiteralExpression>();

  for (const statement of sf.statements) {
    if (ts.isImportDeclaration(statement) && statement.importClause && ts.isStringLiteral(statement.moduleSpecifier)) {
      const modulePath = statement.moduleSpecifier.text;
      if (statement.importClause.name) {
        importMap.set(statement.importClause.name.text, modulePath);
      }
      if (statement.importClause.namedBindings && ts.isNamedImports(statement.importClause.namedBindings)) {
        for (const el of statement.importClause.namedBindings.elements) {
          importMap.set(el.name.text, modulePath);
        }
      }
    }
    if (ts.isVariableStatement(statement)) {
      for (const decl of statement.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.initializer) {
          if (ts.isArrayLiteralExpression(decl.initializer)) {
            arrayVarMap.set(decl.name.text, decl.initializer);
          } else if (ts.isCallExpression(decl.initializer)) {
            const text = decl.initializer.getText(sf);
            const m = text.match(/import\(\s*['"]([^'"]+)['"]\s*\)/);
            if (m?.[1]) lazyMap.set(decl.name.text, m[1]);
          }
        }
      }
    }
  }

  function resolveComponentPath(specifier: string): string {
    if (!specifier.startsWith('.') && ownerPkg) {
      const aliased = resolvePackageAliasImport(specifier, ownerPkg);
      if (aliased) return normalize(aliased);
    }
    const candidate = resolve(dir, specifier);
    for (const ext of ['', '.tsx', '.ts', '.jsx', '.js', '/index.tsx', '/index.ts']) {
      const p = candidate + ext;
      if (existsSync(p)) return normalize(canonicalizePath(p));
    }
    return normalize(candidate);
  }

  function extractComponentFromExpr(expr: ts.Expression | undefined): string | null {
    if (!expr) return null;
    if (ts.isIdentifier(expr)) {
      const spec = importMap.get(expr.text) ?? lazyMap.get(expr.text);
      return spec ? resolveComponentPath(spec) : null;
    }
    if (ts.isJsxSelfClosingElement(expr) || ts.isJsxElement(expr)) {
      const tagName = ts.isJsxSelfClosingElement(expr)
        ? expr.tagName.getText(sf)
        : expr.openingElement.tagName.getText(sf);
      const spec = importMap.get(tagName) ?? lazyMap.get(tagName);
      return spec ? resolveComponentPath(spec) : null;
    }
    const raw = expr.getText(sf);
    const dyn = raw.match(/import\(\s*['"]([^'"]+)['"]\s*\)/);
    if (dyn?.[1]) return resolveComponentPath(dyn[1]);
    return null;
  }

  function joinPaths(parent: string, child: string): string {
    if (!child) return parent || '/';
    if (child.startsWith('/')) return child;
    const base = parent.endsWith('/') ? parent.slice(0, -1) : parent;
    return `${base}/${child}`.replace(/\/+/g, '/');
  }

  function pushRoute(fullPath: string, filePath: string | null) {
    const normalizedPath = fullPath.startsWith('/') ? fullPath : `/${fullPath}`;
    const params = extractRouteParams(normalizedPath);
    routes.push({
      path: normalizedPath,
      filePath: filePath ?? normalize(absConfig),
      type: 'page',
      framework: 'react-router',
      params,
    });
  }

  function walkRouteObject(obj: ts.ObjectLiteralExpression, parentPath: string) {
    let routePath: string | null = null;
    let isIndex = false;
    let compFile: string | null = null;
    let childrenArr: ts.ArrayLiteralExpression | null = null;

    for (const prop of obj.properties) {
      if (!ts.isPropertyAssignment(prop) || !prop.name) continue;
      const key = ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name) ? prop.name.text : '';
      if (key === 'path' && (ts.isStringLiteral(prop.initializer) || ts.isNoSubstitutionTemplateLiteral(prop.initializer))) {
        routePath = prop.initializer.text;
      } else if (key === 'index' && prop.initializer.kind === ts.SyntaxKind.TrueKeyword) {
        isIndex = true;
      } else if (key === 'element' || key === 'Component' || key === 'lazy') {
        compFile = compFile ?? extractComponentFromExpr(prop.initializer);
      } else if (key === 'children' && ts.isArrayLiteralExpression(prop.initializer)) {
        childrenArr = prop.initializer;
      }
    }

    const currentPath = routePath !== null ? joinPaths(parentPath, routePath) : isIndex ? (parentPath || '/') : parentPath;
    if ((routePath !== null || isIndex) && (compFile || !childrenArr)) {
      pushRoute(currentPath, compFile);
    }
    if (childrenArr) {
      for (const el of childrenArr.elements) {
        if (ts.isObjectLiteralExpression(el)) {
          walkRouteObject(el, currentPath);
        }
      }
    }
  }

  function visit(node: ts.Node) {
    if (ts.isCallExpression(node)) {
      const callee = node.expression.getText(sf);
      if (/^(?:createBrowserRouter|createHashRouter|createMemoryRouter)$/.test(callee)) {
        const firstArg = node.arguments[0];
        const routeArr = firstArg && ts.isArrayLiteralExpression(firstArg)
          ? firstArg
          : firstArg && ts.isIdentifier(firstArg)
            ? arrayVarMap.get(firstArg.text)
            : undefined;
        if (routeArr) {
          for (const el of routeArr.elements) {
            if (ts.isObjectLiteralExpression(el)) walkRouteObject(el, '');
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sf);
  return routes.length > 0 ? routes : null;
}

export async function scanReactRouterPages(baseDir: string, projectRoot?: string): Promise<RouteInfo[]> {
  const root = projectRoot ?? baseDir;
  const candidates = [
    join(root, 'src', 'router', 'index.tsx'),
    join(root, 'src', 'router', 'index.ts'),
    join(root, 'src', 'router', 'index.jsx'),
    join(root, 'src', 'router', 'index.js'),
    join(root, 'src', 'routes', 'index.tsx'),
    join(root, 'src', 'routes', 'index.ts'),
    join(root, 'src', 'App.tsx'),
  ];
  for (const cfg of candidates) {
    if (!existsSync(cfg)) continue;
    const found = await scanReactRouterFromConfig(cfg, root);
    if (found && found.length > 0) return found;
  }
  return [];
}
