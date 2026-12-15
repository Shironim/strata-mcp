import { createHash } from 'node:crypto';
import ts from 'typescript';
import { NodeTypes } from '@vue/compiler-dom';
import { lineStarts, positionFromLineStarts } from '../utils/source-position';
import { collapseCompoundFamily, isCompoundSubPart } from './compound-family';

export interface TemplateSubtreeFingerprint {
  hash: string;
  rootTag: string;
  summary: string;
  nodeCount: number;
  lineCount: number;
  startLine: number;
  endLine: number;
  /** Compact structural token sequence used for near-clone Jaccard verification. */
  shingles: string[];
}

const LAYOUT_CLASS_RE = /^(?:grid|flex|inline-flex|grid-cols-\d+|md:grid-cols-\d+|lg:grid-cols-\d+|sm:grid-cols-\d+|flex-col|flex-row)$/;

function isPascalTag(tag: string): boolean {
  return /^[A-Z]/.test(tag);
}

function extractNodeSignature(node: any): string {
  const tag: string = node.tag ?? 'el';
  const parts: string[] = [tag];
  const dirs: string[] = [];
  const props: string[] = [];
  const layoutClasses: string[] = [];

  for (const prop of node.props ?? []) {
    if (prop.type === NodeTypes.DIRECTIVE) {
      const name: string = prop.name;
      const arg: string = prop.arg?.isStatic ? prop.arg.content : '';
      if (name === 'for' || name === 'if' || name === 'else-if' || name === 'else' || name === 'show' || name === 'slot') {
        dirs.push(`v-${name}`);
      } else if (name === 'model') {
        dirs.push(arg ? `v-model:${arg}` : 'v-model');
      } else if (name === 'on' && arg) {
        props.push(`@${arg}`);
      } else if (name === 'bind' && arg) {
        // Ignore dynamic class/style expressions; keep semantic prop bindings
        if (arg !== 'class' && arg !== 'style' && arg !== 'key') {
          props.push(`:${arg}`);
        }
      }
    } else if (prop.type === NodeTypes.ATTRIBUTE) {
      const name: string = prop.name;
      if (name === 'class' && prop.value?.content) {
        const tokens = String(prop.value.content).split(/\s+/).filter((t) => LAYOUT_CLASS_RE.test(t));
        for (const t of tokens.slice(0, 3)) layoutClasses.push(t);
      } else if (name === 'type' || name === 'variant' || name === 'size' || name === 'role') {
        props.push(`${name}=${prop.value?.content ?? ''}`);
      }
    }
  }

  dirs.sort();
  props.sort();
  layoutClasses.sort();

  if (dirs.length > 0) parts.push(...dirs);
  if (props.length > 0) parts.push(...props.slice(0, 4));
  if (layoutClasses.length > 0) parts.push(`.${layoutClasses.join('.')}`);
  return parts.join('|');
}

interface SubtreeStats {
  nodeCount: number;
  tokens: string[];
  nonCompoundFamilies: Set<string>;
  customComponentCount: number;
  hasStructuralDirective: boolean;
}

function walkSubtree(node: any, maxDepth: number, depth = 0): SubtreeStats {
  const stats: SubtreeStats = {
    nodeCount: 0,
    tokens: [],
    nonCompoundFamilies: new Set<string>(),
    customComponentCount: 0,
    hasStructuralDirective: false,
  };

  if (!node || typeof node !== 'object' || depth > maxDepth) return stats;

  if (node.type === NodeTypes.ELEMENT) {
    const tag: string = node.tag;
    stats.nodeCount = 1;
    const sig = extractNodeSignature(node);
    stats.tokens.push(`${depth}:${sig}`);

    if (isPascalTag(tag) || tag.includes('-')) {
      stats.customComponentCount++;
      stats.nonCompoundFamilies.add(collapseCompoundFamily(tag));
    } else {
      stats.nonCompoundFamilies.add(tag);
    }

    if (sig.includes('v-for') || sig.includes('v-if') || sig.includes('v-model')) {
      stats.hasStructuralDirective = true;
    }

    for (const child of node.children ?? []) {
      const childStats = walkSubtree(child, maxDepth, depth + 1);
      stats.nodeCount += childStats.nodeCount;
      for (const tok of childStats.tokens) stats.tokens.push(tok);
      for (const fam of childStats.nonCompoundFamilies) stats.nonCompoundFamilies.add(fam);
      stats.customComponentCount += childStats.customComponentCount;
      if (childStats.hasStructuralDirective) stats.hasStructuralDirective = true;
    }
    return stats;
  }

  return stats;
}

function buildShingles(tokens: readonly string[]): string[] {
  if (tokens.length < 3) return [...tokens];
  const set = new Set<string>();
  for (let i = 0; i <= tokens.length - 3; i++) {
    set.add(`${tokens[i]}>${tokens[i + 1]}>${tokens[i + 2]}`);
  }
  return [...set].slice(0, 48);
}

function buildPatternSummary(rootTag: string, families: Set<string>, lineCount: number): string {
  const custom = [...families].filter((f) => /^[A-Z]/.test(f));
  const tags = (custom.length > 0 ? custom : [...families]).slice(0, 4);
  const tagList = tags.length > 0 ? tags.join(' + ') : rootTag;
  return `<${rootTag}> (${tagList}, ~${lineCount}L)`;
}

/**
 * Extracts alpha-equivalent structural fingerprints for non-trivial Vue `<template>` subtrees.
 * Variable names, literal text, and dynamic expressions are normalized out so copy-pasted UI
 * blocks (e.g. KPI card grids, filter toolbars, repeated form/table sections) produce matching hashes.
 */
export function extractVueTemplateFingerprints(
  domAst: any,
  templateStartLine: number
): TemplateSubtreeFingerprint[] {
  const rawCandidates: Array<TemplateSubtreeFingerprint & { depth: number }> = [];

  const visit = (node: any, depth: number): void => {
    if (!node || typeof node !== 'object') return;

    if (node.type === NodeTypes.ELEMENT) {
      const relStart: number = node.loc?.start?.line ?? 1;
      const relEnd: number = node.loc?.end?.line ?? relStart;
      const startLine = templateStartLine + relStart - 1;
      const endLine = templateStartLine + relEnd - 1;
      const lineCount = Math.max(1, endLine - startLine + 1);

      // Only fingerprint meaningful blocks (>= 12 lines) and skip root-level full-page wrappers (> 250 lines)
      if (lineCount >= 12 && lineCount <= 250 && depth >= 1 && depth <= 6) {
        const stats = walkSubtree(node, 6);
        // Anti-boilerplate guard: require >= 8 nodes AND >= 3 distinct tag families
        // AND either >= 2 custom components or a structural directive (v-for/v-if/v-model)
        if (
          stats.nodeCount >= 8 &&
          stats.nonCompoundFamilies.size >= 3 &&
          (stats.customComponentCount >= 2 || stats.hasStructuralDirective)
        ) {
          const canonical = stats.tokens.join('\n');
          const hash = createHash('sha1').update(canonical).digest('hex').slice(0, 12);
          rawCandidates.push({
            hash,
            rootTag: node.tag,
            summary: buildPatternSummary(node.tag, stats.nonCompoundFamilies, lineCount),
            nodeCount: stats.nodeCount,
            lineCount,
            startLine,
            endLine,
            shingles: buildShingles(stats.tokens),
            depth,
          });
        }
      }

      for (const child of node.children ?? []) {
        visit(child, depth + 1);
      }
      return;
    }

    for (const child of node.children ?? []) {
      visit(child, depth);
    }
  };

  visit(domAst, 0);
  return finalizeFingerprints(rawCandidates);
}

function finalizeFingerprints(
  rawCandidates: Array<TemplateSubtreeFingerprint & { depth: number }>
): TemplateSubtreeFingerprint[] {
  const seenHashes = new Set<string>();
  const deduped: TemplateSubtreeFingerprint[] = [];
  rawCandidates.sort((a, b) => b.nodeCount - a.nodeCount || a.startLine - b.startLine);

  for (const c of rawCandidates) {
    if (seenHashes.has(c.hash)) continue;
    seenHashes.add(c.hash);
    deduped.push({
      hash: c.hash,
      rootTag: c.rootTag,
      summary: c.summary,
      nodeCount: c.nodeCount,
      lineCount: c.lineCount,
      startLine: c.startLine,
      endLine: c.endLine,
      shingles: c.shingles,
    });
    if (deduped.length >= 12) break;
  }
  return deduped;
}

/**
 * Extracts alpha-equivalent structural fingerprints for non-trivial React/Next.js JSX subtrees.
 * Variable identifiers, literal strings, and dynamic expressions are normalized out.
 */
export function extractJsxTemplateFingerprints(
  sf: ts.SourceFile,
  rawContent: string
): TemplateSubtreeFingerprint[] {
  const starts = lineStarts(rawContent);
  const rawCandidates: Array<TemplateSubtreeFingerprint & { depth: number }> = [];

  const jsxNodeSig = (opening: ts.JsxOpeningElement | ts.JsxSelfClosingElement): string => {
    const tag = opening.tagName.getText(sf);
    const parts: string[] = [tag];
    const props: string[] = [];
    const layoutClasses: string[] = [];

    for (const attr of opening.attributes.properties) {
      if (!ts.isJsxAttribute(attr)) continue;
      const name = attr.name.getText(sf);
      if (name === 'className' || name === 'class') {
        if (attr.initializer && ts.isStringLiteral(attr.initializer)) {
          const tokens = attr.initializer.text.split(/\s+/).filter((t) => LAYOUT_CLASS_RE.test(t));
          for (const t of tokens.slice(0, 3)) layoutClasses.push(t);
        }
      } else if (/^on[A-Z]/.test(name)) {
        props.push(`@${name.slice(2).toLowerCase()}`);
      } else if (name === 'type' || name === 'variant' || name === 'size' || name === 'role') {
        const val = attr.initializer && ts.isStringLiteral(attr.initializer) ? attr.initializer.text : '';
        props.push(`${name}=${val}`);
      } else if (name !== 'key' && name !== 'style') {
        props.push(`:${name}`);
      }
    }
    props.sort();
    layoutClasses.sort();
    if (props.length > 0) parts.push(...props.slice(0, 4));
    if (layoutClasses.length > 0) parts.push(`.${layoutClasses.join('.')}`);
    return parts.join('|');
  };

  const walkJsx = (node: ts.Node, maxDepth: number, depth = 0): SubtreeStats => {
    const stats: SubtreeStats = {
      nodeCount: 0,
      tokens: [],
      nonCompoundFamilies: new Set<string>(),
      customComponentCount: 0,
      hasStructuralDirective: false,
    };
    if (depth > maxDepth) return stats;

    if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) {
      const opening = ts.isJsxElement(node) ? node.openingElement : node;
      const tag = opening.tagName.getText(sf);
      stats.nodeCount = 1;
      stats.tokens.push(`${depth}:${jsxNodeSig(opening)}`);
      if (isPascalTag(tag) || tag.includes('.')) {
        stats.customComponentCount++;
        stats.nonCompoundFamilies.add(collapseCompoundFamily(tag));
      } else {
        stats.nonCompoundFamilies.add(tag);
      }

      if (ts.isJsxElement(node)) {
        for (const child of node.children) {
          const cs = walkJsx(child, maxDepth, depth + 1);
          stats.nodeCount += cs.nodeCount;
          for (const t of cs.tokens) stats.tokens.push(t);
          for (const f of cs.nonCompoundFamilies) stats.nonCompoundFamilies.add(f);
          stats.customComponentCount += cs.customComponentCount;
          if (cs.hasStructuralDirective) stats.hasStructuralDirective = true;
        }
      }
      return stats;
    }

    if (ts.isJsxExpression(node) && node.expression) {
      if (
        ts.isCallExpression(node.expression) &&
        ts.isPropertyAccessExpression(node.expression.expression) &&
        node.expression.expression.name.text === 'map'
      ) {
        stats.hasStructuralDirective = true;
        stats.tokens.push(`${depth}:jsx-map`);
      } else if (
        ts.isConditionalExpression(node.expression) ||
        (ts.isBinaryExpression(node.expression) &&
          node.expression.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken)
      ) {
        stats.hasStructuralDirective = true;
        stats.tokens.push(`${depth}:jsx-cond`);
      }
      ts.forEachChild(node.expression, (child) => {
        const cs = walkJsx(child, maxDepth, depth);
        stats.nodeCount += cs.nodeCount;
        for (const t of cs.tokens) stats.tokens.push(t);
        for (const f of cs.nonCompoundFamilies) stats.nonCompoundFamilies.add(f);
        stats.customComponentCount += cs.customComponentCount;
        if (cs.hasStructuralDirective) stats.hasStructuralDirective = true;
      });
      return stats;
    }

    ts.forEachChild(node, (child) => {
      const cs = walkJsx(child, maxDepth, depth);
      stats.nodeCount += cs.nodeCount;
      for (const t of cs.tokens) stats.tokens.push(t);
      for (const f of cs.nonCompoundFamilies) stats.nonCompoundFamilies.add(f);
      stats.customComponentCount += cs.customComponentCount;
      if (cs.hasStructuralDirective) stats.hasStructuralDirective = true;
    });
    return stats;
  };

  const visit = (node: ts.Node, jsxDepth: number): void => {
    if (ts.isJsxElement(node)) {
      const startLine = positionFromLineStarts(starts, node.getStart(sf)).line;
      const endLine = positionFromLineStarts(starts, Math.max(node.getStart(sf), node.getEnd() - 1)).line;
      const lineCount = Math.max(1, endLine - startLine + 1);

      if (lineCount >= 12 && lineCount <= 250 && jsxDepth >= 1 && jsxDepth <= 6) {
        const stats = walkJsx(node, 6);
        if (
          stats.nodeCount >= 8 &&
          stats.nonCompoundFamilies.size >= 3 &&
          (stats.customComponentCount >= 2 || stats.hasStructuralDirective)
        ) {
          const hash = createHash('sha1').update(stats.tokens.join('\n')).digest('hex').slice(0, 12);
          const rootTag = node.openingElement.tagName.getText(sf);
          rawCandidates.push({
            hash,
            rootTag,
            summary: buildPatternSummary(rootTag, stats.nonCompoundFamilies, lineCount),
            nodeCount: stats.nodeCount,
            lineCount,
            startLine,
            endLine,
            shingles: buildShingles(stats.tokens),
            depth: jsxDepth,
          });
        }
      }
      ts.forEachChild(node, (child) => visit(child, jsxDepth + 1));
      return;
    }
    ts.forEachChild(node, (child) => visit(child, jsxDepth));
  };

  visit(sf, 0);
  return finalizeFingerprints(rawCandidates);
}

/**
 * Extracts alpha-equivalent structural fingerprints for non-trivial Svelte template subtrees.
 */
export function extractSvelteTemplateFingerprints(
  fragment: any,
  rawContent: string
): TemplateSubtreeFingerprint[] {
  if (!fragment) return [];
  const starts = lineStarts(rawContent);
  const rawCandidates: Array<TemplateSubtreeFingerprint & { depth: number }> = [];

  const svelteNodeSig = (node: any): string => {
    const tag: string = node.name ?? 'el';
    const parts: string[] = [tag];
    const props: string[] = [];
    const layoutClasses: string[] = [];
    for (const attr of node.attributes ?? []) {
      if (attr.type === 'BindDirective') {
        props.push(`v-model:${attr.name}`);
      } else if (attr.type === 'OnDirective') {
        props.push(`@${attr.name}`);
      } else if (attr.type === 'Attribute') {
        const name: string = attr.name;
        if (name === 'class' && Array.isArray(attr.value)) {
          const text = attr.value.map((v: any) => v.data ?? '').join(' ');
          for (const t of text.split(/\s+/).filter((tok: string) => LAYOUT_CLASS_RE.test(tok)).slice(0, 3)) {
            layoutClasses.push(t);
          }
        } else if (name !== 'style') {
          props.push(`:${name}`);
        }
      }
    }
    props.sort();
    layoutClasses.sort();
    if (props.length > 0) parts.push(...props.slice(0, 4));
    if (layoutClasses.length > 0) parts.push(`.${layoutClasses.join('.')}`);
    return parts.join('|');
  };

  const walkSvelte = (node: any, maxDepth: number, depth = 0): SubtreeStats => {
    const stats: SubtreeStats = {
      nodeCount: 0,
      tokens: [],
      nonCompoundFamilies: new Set<string>(),
      customComponentCount: 0,
      hasStructuralDirective: false,
    };
    if (!node || typeof node !== 'object' || depth > maxDepth) return stats;
    if (Array.isArray(node)) {
      for (const item of node) {
        const cs = walkSvelte(item, maxDepth, depth);
        stats.nodeCount += cs.nodeCount;
        for (const t of cs.tokens) stats.tokens.push(t);
        for (const f of cs.nonCompoundFamilies) stats.nonCompoundFamilies.add(f);
        stats.customComponentCount += cs.customComponentCount;
        if (cs.hasStructuralDirective) stats.hasStructuralDirective = true;
      }
      return stats;
    }

    if (node.type === 'IfBlock' || node.type === 'EachBlock') {
      stats.hasStructuralDirective = true;
      stats.tokens.push(`${depth}:${node.type}`);
    } else if (node.type === 'Component' || node.type === 'RegularElement') {
      const tag: string = node.name;
      stats.nodeCount = 1;
      stats.tokens.push(`${depth}:${svelteNodeSig(node)}`);
      if (node.type === 'Component') {
        stats.customComponentCount++;
        stats.nonCompoundFamilies.add(collapseCompoundFamily(tag));
      } else {
        stats.nonCompoundFamilies.add(tag);
      }
    }

    for (const [k, v] of Object.entries(node)) {
      if (k === 'attributes' || k === 'expression' || k === 'test' || k === 'metadata') continue;
      if (v && typeof v === 'object') {
        const cs = walkSvelte(v, maxDepth, node.type === 'Component' || node.type === 'RegularElement' ? depth + 1 : depth);
        stats.nodeCount += cs.nodeCount;
        for (const t of cs.tokens) stats.tokens.push(t);
        for (const f of cs.nonCompoundFamilies) stats.nonCompoundFamilies.add(f);
        stats.customComponentCount += cs.customComponentCount;
        if (cs.hasStructuralDirective) stats.hasStructuralDirective = true;
      }
    }
    return stats;
  };

  const visit = (node: any, depth: number): void => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item, depth);
      return;
    }

    if (node.type === 'Component' || node.type === 'RegularElement') {
      if (typeof node.start === 'number' && typeof node.end === 'number' && node.end > node.start) {
        const startLine = positionFromLineStarts(starts, node.start).line;
        const endLine = positionFromLineStarts(starts, Math.max(node.start, node.end - 1)).line;
        const lineCount = Math.max(1, endLine - startLine + 1);
        if (lineCount >= 12 && lineCount <= 250 && depth >= 1 && depth <= 6) {
          const stats = walkSvelte(node, 6);
          if (
            stats.nodeCount >= 8 &&
            stats.nonCompoundFamilies.size >= 3 &&
            (stats.customComponentCount >= 2 || stats.hasStructuralDirective)
          ) {
            const hash = createHash('sha1').update(stats.tokens.join('\n')).digest('hex').slice(0, 12);
            rawCandidates.push({
              hash,
              rootTag: node.name,
              summary: buildPatternSummary(node.name, stats.nonCompoundFamilies, lineCount),
              nodeCount: stats.nodeCount,
              lineCount,
              startLine,
              endLine,
              shingles: buildShingles(stats.tokens),
              depth,
            });
          }
        }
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

  visit(fragment, 0);
  return finalizeFingerprints(rawCandidates);
}

