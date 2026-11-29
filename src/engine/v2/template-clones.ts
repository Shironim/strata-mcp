import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import ts from 'typescript';
import { NodeTypes } from '@vue/compiler-dom';
import { lineStarts, positionFromLineStarts } from '../../utils/source-position';
import { collapseCompoundFamily, isCompoundSubPart } from './health-signals';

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

export interface TemplateCloneSample {
  packageKey: string;
  filePath: string;
  relPath: string;
  startLine: number;
  endLine: number;
  lineCount: number;
}

export interface TemplateCloneClusterItem {
  packageKey: string;
  hash: string;
  patternSummary: string;
  fileCount: number;
  occurrenceCount: number;
  avgLineCount: number;
  similarity: number;
  confidence: 'high' | 'medium';
  samples: TemplateCloneSample[];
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
      if (!isCompoundSubPart(tag)) {
        stats.nonCompoundFamilies.add(collapseCompoundFamily(tag));
      } else {
        stats.nonCompoundFamilies.add(collapseCompoundFamily(tag));
      }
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

  // Deduplicate identical hashes inside the same file (keep first occurrence) and cap per file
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

function shingleJaccard(a: readonly string[], b: readonly string[]): number {
  if (a.length < 4 || b.length < 4) return 0;
  const setA = new Set(a);
  const setB = new Set(b);
  let inter = 0;
  for (const tok of setA) {
    if (setB.has(tok)) inter++;
  }
  const union = setA.size + setB.size - inter;
  return union === 0 ? 0 : inter / union;
}

export interface TemplateCloneOptions {
  excludeMatcher?: (relPath: string) => boolean;
}

/**
 * Aggregates cross-file structural `<template>` clone clusters from indexed `contract_json`
 * fingerprints without re-reading source files from disk.
 */
export function computeTemplateCloneClusters(
  db: Database,
  packageKey?: string,
  options?: TemplateCloneOptions
): TemplateCloneClusterItem[] {
  const rows = db
    .query(
      `SELECT p.package_key, f.path AS file_path, f.rel_path, f.contract_json
       FROM files f
       JOIN packages p ON p.id = f.package_id
       WHERE f.template_lines >= 20
         AND f.contract_json IS NOT NULL
         AND (? IS NULL OR p.package_key = ?)
       ORDER BY p.package_key ASC, f.rel_path ASC`
    )
    .all(packageKey ?? null, packageKey ?? null) as Array<{
    package_key: string;
    file_path: string;
    rel_path: string;
    contract_json: string;
  }>;

  if (rows.length < 2) return [];

  const excludeMatcher = options?.excludeMatcher;

  interface IndexedFp {
    packageKey: string;
    filePath: string;
    relPath: string;
    fp: TemplateSubtreeFingerprint;
  }

  const byPkgHash = new Map<string, IndexedFp[]>();
  const allFpsByPkg = new Map<string, IndexedFp[]>();

  for (const row of rows) {
    if (excludeMatcher && excludeMatcher(row.rel_path)) continue;
    let parsed: { templateFingerprints?: TemplateSubtreeFingerprint[] };
    try {
      parsed = JSON.parse(row.contract_json) as {
        templateFingerprints?: TemplateSubtreeFingerprint[];
      };
    } catch {
      continue;
    }
    const fps = parsed.templateFingerprints;
    if (!Array.isArray(fps) || fps.length === 0) continue;

    for (const fp of fps) {
      const entry: IndexedFp = {
        packageKey: row.package_key,
        filePath: row.file_path,
        relPath: row.rel_path,
        fp,
      };
      const exactKey = `${row.package_key}\0${fp.hash}`;
      let list = byPkgHash.get(exactKey);
      if (!list) {
        list = [];
        byPkgHash.set(exactKey, list);
      }
      list.push(entry);

      let pkgList = allFpsByPkg.get(row.package_key);
      if (!pkgList) {
        pkgList = [];
        allFpsByPkg.set(row.package_key, pkgList);
      }
      pkgList.push(entry);
    }
  }

  const clusters: TemplateCloneClusterItem[] = [];
  const exactMatchedFilePairs = new Set<string>();

  // 1. Exact structural hash clusters across >= 2 distinct files
  for (const entries of byPkgHash.values()) {
    const distinctFiles = new Map<string, IndexedFp>();
    for (const e of entries) {
      if (!distinctFiles.has(e.filePath)) {
        distinctFiles.set(e.filePath, e);
      }
    }
    if (distinctFiles.size < 2) continue;

    const ordered = [...distinctFiles.values()].sort((a, b) => a.relPath.localeCompare(b.relPath));
    for (let i = 0; i < ordered.length; i++) {
      for (let j = i + 1; j < ordered.length; j++) {
        exactMatchedFilePairs.add(`${ordered[i]!.filePath}\0${ordered[j]!.filePath}`);
      }
    }

    const avgLineCount = Math.round(
      ordered.reduce((sum, e) => sum + e.fp.lineCount, 0) / ordered.length
    );

    clusters.push({
      packageKey: ordered[0]!.packageKey,
      hash: ordered[0]!.fp.hash,
      patternSummary: ordered[0]!.fp.summary,
      fileCount: ordered.length,
      occurrenceCount: entries.length,
      avgLineCount,
      similarity: 1,
      confidence: 'high',
      samples: ordered.slice(0, 6).map((e) => ({
        packageKey: e.packageKey,
        filePath: e.filePath,
        relPath: e.relPath,
        startLine: e.fp.startLine,
        endLine: e.fp.endLine,
        lineCount: e.fp.lineCount,
      })),
    });
  }

  // 2. Bounded near-clone detection (Jaccard >= 0.80) for top subtrees not already exact-matched
  for (const [pkgKey, entries] of allFpsByPkg.entries()) {
    // Bound pairwise comparisons to top 120 largest fingerprints per package for O(1) latency
    const topEntries = [...entries]
      .filter((e) => e.fp.shingles.length >= 5)
      .sort((a, b) => b.fp.nodeCount - a.fp.nodeCount || a.relPath.localeCompare(b.relPath))
      .slice(0, 120);

    const usedInNearCluster = new Set<number>();
    for (let i = 0; i < topEntries.length; i++) {
      if (usedInNearCluster.has(i)) continue;
      const anchor = topEntries[i]!;
      const group: Array<{ idx: number; entry: IndexedFp; sim: number }> = [
        { idx: i, entry: anchor, sim: 1 },
      ];
      const seenFiles = new Set<string>([anchor.filePath]);

      for (let j = i + 1; j < topEntries.length; j++) {
        if (usedInNearCluster.has(j)) continue;
        const cand = topEntries[j]!;
        if (seenFiles.has(cand.filePath)) continue;
        if (cand.fp.hash === anchor.fp.hash) continue;
        // Skip pairs already covered by an exact structural clone
        const pairKey =
          anchor.filePath < cand.filePath
            ? `${anchor.filePath}\0${cand.filePath}`
            : `${cand.filePath}\0${anchor.filePath}`;
        if (exactMatchedFilePairs.has(pairKey)) continue;

        const sim = shingleJaccard(anchor.fp.shingles, cand.fp.shingles);
        if (sim >= 0.8) {
          seenFiles.add(cand.filePath);
          group.push({ idx: j, entry: cand, sim });
        }
      }

      if (group.length >= 2) {
        for (const g of group) usedInNearCluster.add(g.idx);
        const ordered = group
          .map((g) => g.entry)
          .sort((a, b) => a.relPath.localeCompare(b.relPath));
        const avgSim =
          Math.round(
            (group.slice(1).reduce((s, g) => s + g.sim, 0) / (group.length - 1)) * 100
          ) / 100;
        const avgLineCount = Math.round(
          ordered.reduce((sum, e) => sum + e.fp.lineCount, 0) / ordered.length
        );

        clusters.push({
          packageKey: pkgKey,
          hash: `near:${anchor.fp.hash}`,
          patternSummary: anchor.fp.summary,
          fileCount: ordered.length,
          occurrenceCount: ordered.length,
          avgLineCount,
          similarity: avgSim,
          confidence: avgSim >= 0.9 ? 'high' : 'medium',
          samples: ordered.slice(0, 6).map((e) => ({
            packageKey: e.packageKey,
            filePath: e.filePath,
            relPath: e.relPath,
            startLine: e.fp.startLine,
            endLine: e.fp.endLine,
            lineCount: e.fp.lineCount,
          })),
        });
      }
    }
  }

  return clusters
    .sort(
      (a, b) =>
        (a.confidence === b.confidence ? 0 : a.confidence === 'high' ? -1 : 1) ||
        b.fileCount * b.avgLineCount - a.fileCount * a.avgLineCount ||
        b.fileCount - a.fileCount ||
        a.hash.localeCompare(b.hash)
    )
    .slice(0, 15);
}
