import { extname } from 'node:path';
import ts from 'typescript';
import { parse as parseSfc } from '@vue/compiler-sfc';
import { NodeTypes, parse as parseVueDom } from '@vue/compiler-dom';
import { parse as parseSvelteCompiler } from 'svelte/compiler';
import type { SfcBlockMetrics } from '../../plugins/types';
import { lineStarts, positionFromLineStarts } from '../../utils/source-position';
import { parseAstro } from '../astro-sfc';
import { isOverlayRootComponent } from './health-signals';

export type TemplateOutlineKind = 'overlay' | 'tabs' | 'conditional' | 'form' | 'table' | 'section';

export interface TemplateOutlineItem {
  kind: TemplateOutlineKind;
  tag: string;
  condition?: string;
  label?: string;
  startLine: number;
  endLine: number;
  lineCount: number;
  depth: number;
}

export interface SfcTemplateAnalysis {
  blockMetrics: SfcBlockMetrics;
  templateOutline: TemplateOutlineItem[];
}

function blockLineCount(
  block: { loc: { start: { line: number }; end: { line: number } } } | null | undefined
): number {
  if (!block) return 0;
  return Math.max(0, block.loc.end.line - block.loc.start.line + 1);
}

function offsetSpanLines(
  starts: number[],
  rawLength: number,
  startOffset: number | undefined,
  endOffset: number | undefined
): { startLine: number; endLine: number; lineCount: number } {
  if (typeof startOffset !== 'number' || typeof endOffset !== 'number' || endOffset <= startOffset) {
    return { startLine: 1, endLine: 1, lineCount: 0 };
  }
  const safeStart = Math.max(0, Math.min(startOffset, rawLength));
  const safeEnd = Math.max(safeStart, Math.min(endOffset - 1, rawLength));
  const startLine = positionFromLineStarts(starts, safeStart).line;
  const endLine = positionFromLineStarts(starts, safeEnd).line;
  return { startLine, endLine, lineCount: Math.max(1, endLine - startLine + 1) };
}

function classifyTagLandmark(
  tag: string,
  lineCount: number,
  depth: number,
  hasStructuralDirective: boolean
): TemplateOutlineKind | null {
  if (isOverlayRootComponent(tag)) {
    return 'overlay';
  }
  if (tag === 'Tabs' || tag === 'TabsContent' || tag === 'TabPanel') {
    return 'tabs';
  }
  if (hasStructuralDirective && (lineCount >= 15 || (depth <= 3 && lineCount >= 8))) {
    return 'conditional';
  }
  if (tag === 'form' && lineCount >= 20) {
    return 'form';
  }
  if ((tag === 'Table' || tag === 'table') && lineCount >= 25) {
    return 'table';
  }
  if (
    (tag === 'section' || tag === 'Card' || tag === 'aside' || tag === 'header' || tag === 'footer') &&
    depth <= 3 &&
    lineCount >= 25
  ) {
    return 'section';
  }
  return null;
}

/**
 * Computes script vs JSX template line counts for `.tsx` / `.jsx` files by summing
 * top-level (non-nested) JSX element/fragment line spans.
 */
export function computeJsxBlockMetrics(sf: ts.SourceFile, rawContent: string): SfcBlockMetrics {
  const totalLines = rawContent.length === 0 ? 0 : rawContent.split('\n').length;
  const starts = lineStarts(rawContent);
  let templateLines = 0;

  const visitTopJsx = (node: ts.Node): void => {
    if (ts.isJsxElement(node) || ts.isJsxFragment(node) || ts.isJsxSelfClosingElement(node)) {
      const span = offsetSpanLines(starts, rawContent.length, node.getStart(sf), node.getEnd());
      templateLines += span.lineCount;
      // Do not double-count nested JSX inside this top-level JSX tree
      return;
    }
    ts.forEachChild(node, visitTopJsx);
  };
  visitTopJsx(sf);

  templateLines = Math.min(totalLines, templateLines);
  return {
    totalLines,
    scriptLines: Math.max(0, totalLines - templateLines),
    scriptSetupLines: 0,
    templateLines,
    styleLines: 0,
  };
}

function extractVueAttrSummary(node: any): {
  condition?: string;
  label?: string;
  hasStructuralDirective: boolean;
} {
  let condition: string | undefined;
  let label: string | undefined;
  let hasStructuralDirective = false;

  for (const prop of node.props ?? []) {
    if (prop.type === NodeTypes.DIRECTIVE) {
      const dirName: string = prop.name;
      const expText: string | undefined = prop.exp?.content?.trim();
      if (dirName === 'if' || dirName === 'else-if' || dirName === 'show') {
        hasStructuralDirective = true;
        if (expText && !condition) {
          condition = `v-${dirName}="${expText.slice(0, 60)}"`;
        }
      } else if (dirName === 'else') {
        hasStructuralDirective = true;
        if (!condition) condition = 'v-else';
      } else if (dirName === 'model' && expText) {
        const arg = prop.arg?.content?.trim();
        if (!condition && (arg === 'open' || arg === 'visible' || !arg)) {
          condition = `v-model${arg ? `:${arg}` : ''}="${expText.slice(0, 50)}"`;
        }
      } else if (dirName === 'bind' && expText) {
        const arg = prop.arg?.content?.trim();
        if (!condition && (arg === 'open' || arg === 'visible')) {
          condition = `:${arg}="${expText.slice(0, 50)}"`;
        } else if (!label && (arg === 'value' || arg === 'title' || arg === 'name')) {
          label = `:${arg}="${expText.slice(0, 40)}"`;
        }
      }
    } else if (prop.type === NodeTypes.ATTRIBUTE) {
      const name: string = prop.name;
      const val: string | undefined = prop.value?.content?.trim();
      if (val && !label && (name === 'value' || name === 'title' || name === 'id' || name === 'aria-label')) {
        label = `${name}="${val.slice(0, 40)}"`;
      }
    }
  }

  return { condition, label, hasStructuralDirective };
}

function extractVueAnalysis(rawContent: string, filePath: string, totalLines: number): SfcTemplateAnalysis {
  const parsed = parseSfc(rawContent, { filename: filePath, pad: false });
  const { descriptor } = parsed;

  const blockMetrics: SfcBlockMetrics = {
    totalLines,
    scriptLines: blockLineCount(descriptor.script),
    scriptSetupLines: blockLineCount(descriptor.scriptSetup),
    templateLines: blockLineCount(descriptor.template),
    styleLines: (descriptor.styles ?? []).reduce((sum, st) => sum + blockLineCount(st), 0),
  };

  const templateOutline: TemplateOutlineItem[] = [];
  if (!descriptor.template) {
    return { blockMetrics, templateOutline };
  }

  const templateStartLine = descriptor.template.loc.start.line;
  try {
    const domAst = parseVueDom(descriptor.template.content, { comments: false });
    const visit = (node: any, depth: number): void => {
      if (!node || typeof node !== 'object') return;
      if (node.type === NodeTypes.ELEMENT) {
        const tag: string = node.tag;
        const relStartLine: number = node.loc?.start?.line ?? 1;
        const relEndLine: number = node.loc?.end?.line ?? relStartLine;
        const startLine = templateStartLine + relStartLine - 1;
        const endLine = templateStartLine + relEndLine - 1;
        const lineCount = Math.max(1, endLine - startLine + 1);
        const { condition, label, hasStructuralDirective } = extractVueAttrSummary(node);
        const matchedKind = classifyTagLandmark(tag, lineCount, depth, hasStructuralDirective);
        if (matchedKind) {
          templateOutline.push({
            kind: matchedKind,
            tag,
            ...(condition ? { condition } : {}),
            ...(label ? { label } : {}),
            startLine,
            endLine,
            lineCount,
            depth,
          });
        }
        for (const child of node.children ?? []) visit(child, depth + 1);
        return;
      }
      for (const child of node.children ?? []) visit(child, depth);
    };
    visit(domAst, 0);
  } catch {
    // Malformed template
  }

  templateOutline.sort((a, b) => a.startLine - b.startLine || a.depth - b.depth);
  return { blockMetrics, templateOutline: templateOutline.slice(0, 40) };
}

function extractJsxAnalysis(rawContent: string, filePath: string): SfcTemplateAnalysis {
  const sf = ts.createSourceFile(filePath, rawContent, ts.ScriptTarget.Latest, false, ts.ScriptKind.TSX);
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
    // Conditional JSX blocks: `{cond && (<section>...</section>)}` or `{cond ? (...) : (...)}`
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
}

function extractSvelteAnalysis(rawContent: string, filePath: string, totalLines: number): SfcTemplateAnalysis {
  const starts = lineStarts(rawContent);
  let ast: any;
  try {
    try {
      ast = parseSvelteCompiler(rawContent, { modern: true, filename: filePath, loose: true });
    } catch {
      ast = parseSvelteCompiler(rawContent, { modern: true, filename: filePath });
    }
  } catch {
    return {
      blockMetrics: { totalLines, scriptLines: 0, scriptSetupLines: 0, templateLines: totalLines, styleLines: 0 },
      templateOutline: [],
    };
  }

  const scriptLines = offsetSpanLines(starts, rawContent.length, ast.module?.start, ast.module?.end).lineCount;
  const scriptSetupLines = offsetSpanLines(starts, rawContent.length, ast.instance?.start, ast.instance?.end).lineCount;
  const styleLines = offsetSpanLines(starts, rawContent.length, ast.css?.start, ast.css?.end).lineCount;
  const templateLines = Math.max(0, totalLines - scriptLines - scriptSetupLines - styleLines);

  const blockMetrics: SfcBlockMetrics = {
    totalLines,
    scriptLines,
    scriptSetupLines,
    templateLines,
    styleLines,
  };

  const templateOutline: TemplateOutlineItem[] = [];
  if (ast.fragment) {
    const visit = (node: any, depth: number): void => {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) {
        for (const item of node) visit(item, depth);
        return;
      }

      if (node.type === 'IfBlock') {
        const span = offsetSpanLines(starts, rawContent.length, node.start, node.end);
        if (span.lineCount >= 12 || (depth <= 3 && span.lineCount >= 8)) {
          const condText =
            typeof node.test?.start === 'number' && typeof node.test?.end === 'number'
              ? `{#if ${rawContent.slice(node.test.start, node.test.end).trim().slice(0, 55)}}`
              : '{#if ...}';
          templateOutline.push({
            kind: 'conditional',
            tag: '#if',
            condition: condText,
            startLine: span.startLine,
            endLine: span.endLine,
            lineCount: span.lineCount,
            depth,
          });
        }
      } else if (node.type === 'Component' || node.type === 'RegularElement') {
        const tag: string = node.name;
        const span = offsetSpanLines(starts, rawContent.length, node.start, node.end);
        let condition: string | undefined;
        let label: string | undefined;
        for (const attr of node.attributes ?? []) {
          const attrName: string | undefined = attr.name;
          if (!attrName) continue;
          if (!condition && (attrName === 'open' || attrName === 'isOpen' || attrName === 'visible')) {
            const snippet = rawContent.slice(attr.start, attr.end).trim().slice(0, 50);
            if (snippet) condition = snippet;
          } else if (!label && (attrName === 'value' || attrName === 'title' || attrName === 'id')) {
            const snippet = rawContent.slice(attr.start, attr.end).trim().slice(0, 40);
            if (snippet) label = snippet;
          }
        }
        const matchedKind = classifyTagLandmark(tag, span.lineCount, depth, false);
        if (matchedKind) {
          templateOutline.push({
            kind: matchedKind,
            tag,
            ...(condition ? { condition } : {}),
            ...(label ? { label } : {}),
            startLine: span.startLine,
            endLine: span.endLine,
            lineCount: span.lineCount,
            depth,
          });
        }
        for (const [k, v] of Object.entries(node)) {
          if (k === 'attributes' || k === 'expression' || k === 'test' || k === 'metadata') continue;
          if (v && typeof v === 'object') visit(v, depth + 1);
        }
        return;
      }

      for (const [k, v] of Object.entries(node)) {
        if (k === 'attributes' || k === 'expression' || k === 'test' || k === 'metadata') continue;
        if (v && typeof v === 'object') visit(v, depth);
      }
    };
    visit(ast.fragment, 0);
  }

  templateOutline.sort((a, b) => a.startLine - b.startLine || a.depth - b.depth);
  return { blockMetrics, templateOutline: templateOutline.slice(0, 40) };
}

function extractAstroAnalysis(rawContent: string, filePath: string, totalLines: number): SfcTemplateAnalysis {
  const descriptor = parseAstro(rawContent, filePath);
  const scriptSetupLines = blockLineCount(descriptor.frontmatter);
  const scriptLines = (descriptor.scripts ?? []).reduce((sum, s) => sum + blockLineCount(s), 0);
  const styleLines = (descriptor.styles ?? []).reduce((sum, s) => sum + blockLineCount(s), 0);
  const rawTplLines = blockLineCount(descriptor.template);
  const templateLines = Math.max(0, rawTplLines - scriptLines - styleLines);

  const blockMetrics: SfcBlockMetrics = {
    totalLines,
    scriptLines,
    scriptSetupLines,
    templateLines,
    styleLines,
  };

  const templateOutline: TemplateOutlineItem[] = [];
  if (descriptor.template) {
    const starts = lineStarts(rawContent);
    const tplBase = descriptor.template.loc.start.offset;
    const tpl = descriptor.template.content;
    // Lightweight paired-tag landmark scanner for Astro templates
    const openRe = /<([A-Za-z][A-Za-z0-9_.-]*)(?:\s[^>]*)?>/g;
    let m: RegExpExecArray | null;
    while ((m = openRe.exec(tpl)) !== null) {
      const fullTag = m[0];
      if (fullTag.endsWith('/>')) continue;
      const tag = m[1]!;
      const isCandidate =
        isOverlayRootComponent(tag) ||
        tag === 'Tabs' ||
        tag === 'TabsContent' ||
        tag === 'form' ||
        tag === 'Table' ||
        tag === 'table' ||
        tag === 'section' ||
        tag === 'Card' ||
        tag === 'aside' ||
        tag === 'header' ||
        tag === 'footer';
      if (!isCandidate) continue;

      const closeTag = `</${tag}>`;
      const closeIdx = tpl.indexOf(closeTag, m.index + fullTag.length);
      if (closeIdx === -1) continue;
      const span = offsetSpanLines(
        starts,
        rawContent.length,
        tplBase + m.index,
        tplBase + closeIdx + closeTag.length
      );
      const matchedKind = classifyTagLandmark(tag, span.lineCount, 1, false);
      if (matchedKind) {
        templateOutline.push({
          kind: matchedKind,
          tag,
          startLine: span.startLine,
          endLine: span.endLine,
          lineCount: span.lineCount,
          depth: 1,
        });
      }
    }
  }

  templateOutline.sort((a, b) => a.startLine - b.startLine);
  return { blockMetrics, templateOutline: templateOutline.slice(0, 40) };
}

/**
 * Multi-framework block metrics (`script`, `scriptSetup`, `template`, `style`)
 * and structural template/JSX outline across Vue, Nuxt, React, Next.js, Svelte, and Astro.
 */
export function extractSfcTemplateAnalysis(
  rawContent: string,
  filePath: string
): SfcTemplateAnalysis {
  const totalLines = rawContent.length === 0 ? 0 : rawContent.split('\n').length;
  const ext = extname(filePath).toLowerCase();

  if (ext === '.vue') {
    return extractVueAnalysis(rawContent, filePath, totalLines);
  }
  if (ext === '.tsx' || ext === '.jsx') {
    return extractJsxAnalysis(rawContent, filePath);
  }
  if (ext === '.svelte') {
    return extractSvelteAnalysis(rawContent, filePath, totalLines);
  }
  if (ext === '.astro') {
    return extractAstroAnalysis(rawContent, filePath, totalLines);
  }

  return {
    blockMetrics: {
      totalLines,
      scriptLines: totalLines,
      scriptSetupLines: 0,
      templateLines: 0,
      styleLines: 0,
    },
    templateOutline: [],
  };
}
