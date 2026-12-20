import { existsSync } from 'node:fs';
import { join, normalize } from 'node:path';
import ts from 'typescript';
import type { RouteInfo } from '../../contracts/types';
import {
  collectRouterImports,
  extractRouteParams,
  findDynamicImportSpecifier,
  loadRouterConfigAst,
  resolveRouterComponentPath,
} from './shared';

const REACT_ROUTER_EXTENSIONS = ['', '.tsx', '.ts', '.jsx', '.js', '/index.tsx', '/index.ts'] as const;

/**
 * Scans a React Router configuration file (e.g. src/router/index.tsx) using TypeScript AST.
 * Supports createBrowserRouter/createHashRouter/createMemoryRouter route arrays and JSX <Route path="..." />.
 */
export async function scanReactRouterFromConfig(
  routerConfigFile: string,
  projectRoot?: string
): Promise<RouteInfo[] | null> {
  const loaded = await loadRouterConfigAst(routerConfigFile, projectRoot);
  if (!loaded) return null;
  const { sf, dir, absConfig, ownerPkg } = loaded;

  const routes: RouteInfo[] = [];
  const importMap = collectRouterImports(sf);
  const lazyMap = new Map<string, string>();
  const arrayVarMap = new Map<string, ts.ArrayLiteralExpression>();

  for (const statement of sf.statements) {
    if (ts.isVariableStatement(statement)) {
      for (const decl of statement.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.initializer) {
          if (ts.isArrayLiteralExpression(decl.initializer)) {
            arrayVarMap.set(decl.name.text, decl.initializer);
          } else if (ts.isCallExpression(decl.initializer)) {
            const spec = findDynamicImportSpecifier(decl.initializer);
            if (spec) lazyMap.set(decl.name.text, spec);
          }
        }
      }
    }
  }

  function resolveComponentPath(specifier: string): string {
    return resolveRouterComponentPath(specifier, dir, ownerPkg, REACT_ROUTER_EXTENSIONS);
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

  function walkJsxRoute(node: ts.JsxElement | ts.JsxSelfClosingElement, parentPath: string) {
    const opening = ts.isJsxElement(node) ? node.openingElement : node;
    const tag = opening.tagName.getText(sf);
    if (tag === 'Route') {
      let segment: string | undefined;
      let isIndex = false;
      let compFile: string | null = null;
      for (const attr of opening.attributes.properties) {
        if (!ts.isJsxAttribute(attr) || !ts.isIdentifier(attr.name)) continue;
        if (attr.name.text === 'index') {
          isIndex = true;
        } else if (attr.name.text === 'path' && attr.initializer) {
          if (ts.isStringLiteral(attr.initializer)) {
            segment = attr.initializer.text;
          } else if (
            ts.isJsxExpression(attr.initializer) &&
            attr.initializer.expression &&
            ts.isStringLiteralLike(attr.initializer.expression)
          ) {
            segment = attr.initializer.expression.text;
          }
        } else if ((attr.name.text === 'element' || attr.name.text === 'Component') && attr.initializer && ts.isJsxExpression(attr.initializer) && attr.initializer.expression) {
          compFile = compFile ?? extractComponentFromExpr(attr.initializer.expression);
        }
      }
      const nextPath =
        segment !== undefined ? joinPaths(parentPath, segment) : isIndex ? (parentPath || '/') : parentPath;
      const hasChildren = ts.isJsxElement(node) && node.children.some((c) => ts.isJsxElement(c) || ts.isJsxSelfClosingElement(c));
      if ((segment !== undefined || isIndex) && (compFile || !hasChildren)) {
        pushRoute(nextPath, compFile);
      }
      if (ts.isJsxElement(node)) {
        for (const child of node.children) {
          if (ts.isJsxElement(child) || ts.isJsxSelfClosingElement(child)) {
            walkJsxRoute(child, nextPath);
          }
        }
      }
      return;
    }
    if (ts.isJsxElement(node)) {
      for (const child of node.children) {
        if (ts.isJsxElement(child) || ts.isJsxSelfClosingElement(child)) {
          walkJsxRoute(child, parentPath);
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
    } else if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) {
      const opening = ts.isJsxElement(node) ? node.openingElement : node;
      if (opening.tagName.getText(sf) === 'Routes') {
        walkJsxRoute(node, '');
        return;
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
