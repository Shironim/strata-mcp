import { extname } from 'node:path';
import ts from 'typescript';
import { scanRoutesAsEntries } from './route-adapter';
import { createIdentityVirtualDocument } from './virtual-doc';
import { extractPropsFromType } from './ts-prop-helpers';
import { extractJsxTemplateFingerprints } from '../engine/template-fingerprints';
import { computeJsxBlockMetrics, offsetSpanLines } from '../engine/sfc-metrics';
import { parseTypeScript } from '../engine/source-parser';
import { lineStarts } from '../utils/source-position';
import { classifyTagLandmark } from './template-outline-helpers';
import type {
  EnrichedComponentContract,
  FrameworkPlugin,
  ProjectionOmission,
  SfcBlockMetrics,
  SfcTemplateAnalysis,
  TemplateOutlineItem,
  Tier1FileFacts,
  Tier1TemplateComponentUsage,
  VirtualDocument,
} from './types';

const REACT_EXTENSIONS = ['.tsx', '.jsx', '.ts', '.js', '.mts', '.mjs', '.cts', '.cjs'] as const;

function isCustomJsxTag(tagName: string): boolean {
  return /^[A-Z]/.test(tagName) || tagName.includes('.');
}

function extractReactTier1Facts(filePath: string, rawContent: string): Tier1FileFacts {
  const ext = extname(filePath).toLowerCase();
  const isJsx = ext === '.tsx' || ext === '.jsx';
  const sf = parseTypeScript(
    filePath,
    rawContent,
    isJsx ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  );

  let renderBoundary: Tier1FileFacts['renderBoundary'] = 'universal';
  let boundaryDirective: string | undefined;

  for (const stmt of sf.statements) {
    if (ts.isExpressionStatement(stmt) && ts.isStringLiteral(stmt.expression)) {
      const text = stmt.expression.text;
      if (text === 'use client') {
        renderBoundary = 'client';
        boundaryDirective = 'use client';
        break;
      }
      if (text === 'use server') {
        renderBoundary = 'server';
        boundaryDirective = 'use server';
        break;
      }
    } else {
      break;
    }
  }

  const componentUsages: Tier1TemplateComponentUsage[] = [];
  const omissions: ProjectionOmission[] = [];

  if (isJsx) {
    const visit = (node: ts.Node) => {
      if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
        const tagName = node.tagName.getText(sf);
        if (isCustomJsxTag(tagName)) {
          const props: Tier1TemplateComponentUsage['props'] = [];
          const events: Tier1TemplateComponentUsage['events'] = [];
          let hasDynamicSpread = false;

          for (const attr of node.attributes.properties) {
            if (ts.isJsxSpreadAttribute(attr)) {
              hasDynamicSpread = true;
              omissions.push({
                code: 'DYNAMIC_SPREAD',
                originalStart: attr.getStart(sf),
                originalEnd: attr.getEnd(),
                reason: `JSX spread attribute on <${tagName}>: ${attr.getText(sf)}`,
              });
            } else if (ts.isJsxAttribute(attr)) {
              const attrName = attr.name.getText(sf);
              const start = attr.getStart(sf);
              const end = attr.getEnd();
              if (/^on[A-Z]/.test(attrName)) {
                events.push({ name: attrName, originalStart: start, originalEnd: end });
              } else {
                props.push({
                  name: attrName,
                  isDynamic: Boolean(attr.initializer && ts.isJsxExpression(attr.initializer)),
                  originalStart: start,
                  originalEnd: end,
                });
              }
            }
          }

          componentUsages.push({
            tagName,
            normalizedName: tagName,
            originalStart: node.tagName.getStart(sf),
            originalEnd: node.tagName.getEnd(),
            props,
            events,
            hasDynamicSpread,
          });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }

  const blockMetrics: SfcBlockMetrics | undefined = isJsx
    ? computeJsxBlockMetrics(sf, rawContent)
    : undefined;
  const templateFingerprints =
    isJsx && (blockMetrics?.templateLines ?? 0) >= 20
      ? extractJsxTemplateFingerprints(sf, rawContent)
      : undefined;

  return {
    framework: isJsx ? 'react' : 'ts',
    renderBoundary,
    boundaryDirective,
    componentUsages,
    slots: [],
    omissions,
    ...(blockMetrics ? { blockMetrics } : {}),
    ...(templateFingerprints && templateFingerprints.length > 0 ? { templateFingerprints } : {}),
    sourceFile: sf,
  };
}

export const reactPlugin: FrameworkPlugin = {
  id: 'react',
  extensions: REACT_EXTENSIONS,
  routers: ['next-app', 'next-pages', 'react-router'] as const,
  capabilities: {
    routes: 'supported',
    component: 'partial',
    httpFlows: 'supported',
  },

  matchesFile(filePath: string): boolean {
    const ext = extname(filePath).toLowerCase();
    return (REACT_EXTENSIONS as readonly string[]).includes(ext);
  },

  projectToVirtualTs(filePath: string, content: string, sourceHash: string): VirtualDocument {
    const ext = extname(filePath).toLowerCase();
    const framework = ext === '.tsx' || ext === '.jsx' ? 'react' : 'ts';
    return createIdentityVirtualDocument(filePath, content, sourceHash, framework);
  },

  extractTier1Facts(doc: VirtualDocument, rawContent: string): Tier1FileFacts {
    return extractReactTier1Facts(doc.originalPath, rawContent);
  },

  extractTemplateOutline(rawContent: string, filePath: string): SfcTemplateAnalysis | null {
    const ext = extname(filePath).toLowerCase();
    if (ext !== '.tsx' && ext !== '.jsx') return null;

    const sf = parseTypeScript(filePath, rawContent, ts.ScriptKind.TSX);
    const blockMetrics = computeJsxBlockMetrics(sf, rawContent);
    const starts = lineStarts(rawContent);
    const templateOutline: TemplateOutlineItem[] = [];

    const getJsxAttrs = (attrs: ts.JsxAttributes): { condition?: string; label?: string } => {
      let condition: string | undefined;
      let label: string | undefined;
      for (const prop of attrs.properties) {
        if (!ts.isJsxAttribute(prop)) continue;
        const name = prop.name.getText(sf);
        if (!condition && (name === 'open' || name === 'isOpen' || name === 'visible') && prop.initializer) {
          const val = ts.isJsxExpression(prop.initializer)
            ? prop.initializer.expression?.getText(sf)?.trim()
            : prop.initializer.getText(sf).trim();
          if (val) condition = `${name}={${val.slice(0, 50)}}`;
        } else if (!label && (name === 'value' || name === 'title' || name === 'id' || name === 'aria-label') && prop.initializer) {
          const val = ts.isStringLiteral(prop.initializer)
            ? prop.initializer.text
            : prop.initializer.getText(sf).trim();
          if (val) label = `${name}="${val.slice(0, 40)}"`;
        }
      }
      return { condition, label };
    };

    const containsJsx = (node: ts.Node): boolean => {
      let found = false;
      const check = (n: ts.Node) => {
        if (found) return;
        if (ts.isJsxElement(n) || ts.isJsxSelfClosingElement(n) || ts.isJsxFragment(n)) {
          found = true;
          return;
        }
        ts.forEachChild(n, check);
      };
      check(node);
      return found;
    };

    const visit = (node: ts.Node, jsxDepth: number): void => {
      if (jsxDepth > 0 && ts.isJsxExpression(node) && node.expression) {
        const expr = node.expression;
        if (
          ts.isBinaryExpression(expr) &&
          expr.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken &&
          containsJsx(expr.right)
        ) {
          const span = offsetSpanLines(starts, rawContent.length, node.getStart(sf), node.getEnd());
          if (span.lineCount >= 12 || (jsxDepth <= 3 && span.lineCount >= 8)) {
            templateOutline.push({
              kind: 'conditional',
              tag: 'jsx-branch',
              condition: `${expr.left.getText(sf).trim().slice(0, 60)} && ...`,
              startLine: span.startLine,
              endLine: span.endLine,
              lineCount: span.lineCount,
              depth: jsxDepth,
            });
          }
        } else if (ts.isConditionalExpression(expr) && (containsJsx(expr.whenTrue) || containsJsx(expr.whenFalse))) {
          const span = offsetSpanLines(starts, rawContent.length, node.getStart(sf), node.getEnd());
          if (span.lineCount >= 12 || (jsxDepth <= 3 && span.lineCount >= 8)) {
            templateOutline.push({
              kind: 'conditional',
              tag: 'jsx-ternary',
              condition: `${expr.condition.getText(sf).trim().slice(0, 60)} ? ...`,
              startLine: span.startLine,
              endLine: span.endLine,
              lineCount: span.lineCount,
              depth: jsxDepth,
            });
          }
        }
      }

      if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) {
        const opening = ts.isJsxElement(node) ? node.openingElement : node;
        const tag = opening.tagName.getText(sf);
        const span = offsetSpanLines(starts, rawContent.length, node.getStart(sf), node.getEnd());
        const { condition, label } = getJsxAttrs(opening.attributes);
        const matchedKind = classifyTagLandmark(tag, span.lineCount, jsxDepth, false);
        if (matchedKind) {
          templateOutline.push({
            kind: matchedKind,
            tag,
            ...(condition ? { condition } : {}),
            ...(label ? { label } : {}),
            startLine: span.startLine,
            endLine: span.endLine,
            lineCount: span.lineCount,
            depth: jsxDepth,
          });
        }
        ts.forEachChild(node, (child) => visit(child, jsxDepth + 1));
        return;
      }

      ts.forEachChild(node, (child) => visit(child, jsxDepth));
    };

    visit(sf, 0);
    templateOutline.sort((a, b) => a.startLine - b.startLine || a.depth - b.depth);
    return { blockMetrics, templateOutline: templateOutline.slice(0, 40) };
  },

  enrichContractWithTypes(
    _doc: VirtualDocument,
    checker: ts.TypeChecker,
    sf: ts.SourceFile,
    baseFacts: Tier1FileFacts
  ): EnrichedComponentContract {
    let propsType: ts.Type | undefined;

    const resolveReactWrapperPropsType = (expr: ts.Expression): ts.Type | undefined => {
      if (ts.isArrowFunction(expr) || ts.isFunctionExpression(expr)) {
        if (expr.parameters.length > 0) {
          const firstParam = expr.parameters[0]!;
          return firstParam.type
            ? checker.getTypeFromTypeNode(firstParam.type)
            : checker.getTypeAtLocation(firstParam);
        }
        return undefined;
      }
      if (ts.isCallExpression(expr)) {
        const calleeName = ts.isIdentifier(expr.expression)
          ? expr.expression.text
          : ts.isPropertyAccessExpression(expr.expression)
            ? expr.expression.name.text
            : '';
        if (calleeName === 'forwardRef') {
          if (expr.typeArguments && expr.typeArguments.length >= 2) {
            return checker.getTypeFromTypeNode(expr.typeArguments[1]!);
          }
          if (expr.arguments.length > 0) {
            return resolveReactWrapperPropsType(expr.arguments[0]!);
          }
        } else if (calleeName === 'memo') {
          if (expr.typeArguments && expr.typeArguments.length >= 1) {
            return checker.getTypeFromTypeNode(expr.typeArguments[0]!);
          }
          if (expr.arguments.length > 0) {
            return resolveReactWrapperPropsType(expr.arguments[0]!);
          }
        }
      }
      return undefined;
    };

    for (const stmt of sf.statements) {
      if (propsType) break;
      if (
        ts.isFunctionDeclaration(stmt) &&
        stmt.name &&
        /^[A-Z]/.test(stmt.name.text) &&
        stmt.parameters.length > 0
      ) {
        const firstParam = stmt.parameters[0]!;
        propsType = firstParam.type
          ? checker.getTypeFromTypeNode(firstParam.type)
          : checker.getTypeAtLocation(firstParam);
      } else if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) {
          if (
            ts.isIdentifier(decl.name) &&
            /^[A-Z]/.test(decl.name.text) &&
            decl.initializer
          ) {
            propsType = resolveReactWrapperPropsType(decl.initializer);
            if (propsType) break;
          }
        }
      } else if (ts.isExportAssignment(stmt) && !stmt.isExportEquals) {
        propsType = resolveReactWrapperPropsType(stmt.expression);
      }
    }

    const props = propsType ? extractPropsFromType(checker, sf, propsType) : [];
    const emits = props
      .filter((p) => /^on[A-Z]/.test(p.name))
      .map((p) => ({ name: p.name }));

    return {
      props,
      emits,
      slots: baseFacts.slots,
      models: [],
    };
  },

  async scanPackageRoutes(packageRoot: string) {
    return scanRoutesAsEntries(packageRoot);
  },
};
