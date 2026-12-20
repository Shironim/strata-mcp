import { extname } from 'node:path';
import ts from 'typescript';
import { VirtualDocumentBuilder } from './virtual-doc';
import { extractPropsFromType } from './ts-prop-helpers';
import { lineStarts } from '../utils/source-position';
import { offsetSpanLines, parseSvelteLoose } from '../engine/sfc-metrics';
import { parseSvelte } from '../engine/svelte-sfc';
import { getOrParseSfcIr } from './sfc-ir-cache';
import { scanRoutesAsEntries } from './route-adapter';
import { classifyTagLandmark } from './template-outline-helpers';
import {
  extractSvelteTemplateFingerprints,
  type TemplateSubtreeFingerprint,
} from '../engine/template-fingerprints';
import type {
  EnrichedComponentContract,
  FrameworkPlugin,
  ProjectionOmission,
  SfcBlockKind,
  SfcBlockMetrics,
  SfcTemplateAnalysis,
  TemplateOutlineItem,
  Tier1FileFacts,
  Tier1TemplateComponentUsage,
  VirtualDocument,
} from './types';

interface SvelteScanResult {
  componentUsages: Tier1TemplateComponentUsage[];
  slots: string[];
  omissions: ProjectionOmission[];
  blockMetrics: SfcBlockMetrics;
  templateFingerprints: TemplateSubtreeFingerprint[];
}

function svelteSpanLines(
  starts: number[],
  rawLen: number,
  node: { start?: number; end?: number } | null | undefined
): number {
  return offsetSpanLines(starts, rawLen, node?.start, node?.end).lineCount;
}

function projectSvelteSfc(
  filePath: string,
  content: string,
  sourceHash: string
): { doc: VirtualDocument; scan: SvelteScanResult } {
  const builder = new VirtualDocumentBuilder(filePath, content, sourceHash, 'svelte');
  const componentUsages: Tier1TemplateComponentUsage[] = [];
  const slots = new Set<string>();
  const omissions: ProjectionOmission[] = [];

  let ast: any;
  try {
    ast = getOrParseSfcIr(
      'svelte-loose',
      filePath,
      content,
      () => parseSvelteLoose(content),
      sourceHash
    );
  } catch (err) {
    const om: ProjectionOmission = {
      code: 'PARSE_DIAGNOSTIC',
      originalStart: 0,
      originalEnd: content.length,
      reason: `Svelte parse error: ${err instanceof Error ? err.message : String(err)}`,
    };
    omissions.push(om);
    builder.addOmission(om);
    return {
      doc: builder.build(),
      scan: {
        componentUsages,
        slots: [],
        omissions,
        blockMetrics: {
          totalLines: content.length === 0 ? 0 : content.split('\n').length,
          scriptLines: 0,
          scriptSetupLines: 0,
          templateLines: 0,
          styleLines: 0,
        },
        templateFingerprints: [],
      },
    };
  }

  const emitScriptBlock = (scriptNode: any, kind: 'script' | 'script-setup') => {
    if (!scriptNode?.content) return;
    const start: number = scriptNode.content.start;
    const end: number = scriptNode.content.end;
    if (typeof start === 'number' && typeof end === 'number' && end > start) {
      builder.appendMapped(start, end, kind).appendSynthetic('\n');
    }
  };

  emitScriptBlock(ast.module, 'script');
  emitScriptBlock(ast.instance, 'script-setup');

  if (ast.fragment) {
    builder.appendSynthetic('\nfunction __strata_template__() {\n');

    const emitExpression = (expr: any, kind: 'template-expr' | 'template-model' = 'template-expr') => {
      if (!expr || typeof expr.start !== 'number' || typeof expr.end !== 'number') return;
      if (expr.end <= expr.start) return;
      builder.appendSynthetic('  void (').appendMapped(expr.start, expr.end, kind).appendSynthetic(');\n');
    };

    const visit = (node: any): void => {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) {
        for (const item of node) visit(item);
        return;
      }

      if (node.type === 'ExpressionTag' && node.expression) {
        emitExpression(node.expression);
        return;
      }

      if (node.type === 'SlotElement') {
        let slotName = 'default';
        for (const attr of node.attributes ?? []) {
          if (attr.type === 'Attribute' && attr.name === 'name' && Array.isArray(attr.value)) {
            const first = attr.value[0];
            if (first?.data) slotName = first.data;
          }
        }
        slots.add(slotName);
      }

      if (node.type === 'RenderTag' && node.expression) {
        const expr = node.expression;
        const callee = expr.type === 'CallExpression' || expr.type === 'ChainExpression'
          ? (expr.expression?.callee ?? expr.callee)
          : undefined;
        if (callee?.type === 'Identifier' && typeof callee.name === 'string') {
          slots.add(callee.name);
        }
      }

      if (node.type === 'Component') {
        const tagName: string = node.name;
        const tagStart: number = node.start + 1;
        const tagEnd = tagStart + tagName.length;
        const props: Tier1TemplateComponentUsage['props'] = [];
        const events: Tier1TemplateComponentUsage['events'] = [];
        let hasDynamicSpread = false;

        builder.appendSynthetic('  void (<').appendMapped(tagStart, tagEnd, 'template-tag');

        for (const attr of node.attributes ?? []) {
          if (attr.type === 'SpreadAttribute') {
            hasDynamicSpread = true;
            const om: ProjectionOmission = {
              code: 'DYNAMIC_SPREAD',
              originalStart: attr.start,
              originalEnd: attr.end,
              reason: `Svelte spread attribute on <${tagName}>`,
            };
            omissions.push(om);
            builder.addOmission(om);
            if (attr.expression?.start !== undefined && attr.expression?.end !== undefined) {
              builder
                .appendSynthetic(' {...(')
                .appendMapped(attr.expression.start, attr.expression.end, 'template-expr')
                .appendSynthetic(')}');
            }
          } else if (attr.type === 'Attribute') {
            const isEvent = /^on[a-zA-Z]/.test(attr.name);
            if (isEvent) {
              events.push({ name: attr.name, originalStart: attr.start, originalEnd: attr.end });
            } else {
              props.push({
                name: attr.name,
                isDynamic: attr.value !== true && !(Array.isArray(attr.value) && attr.value.every((v: any) => v.type === 'Text')),
                originalStart: attr.start,
                originalEnd: attr.end,
              });
            }

            if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(attr.name)) {
              const nameStart = content[attr.start] === '{' ? content.indexOf(attr.name, attr.start) : attr.start;
              const safeNameStart = nameStart >= 0 ? nameStart : attr.start;
              builder
                .appendSynthetic(' ')
                .appendMapped(safeNameStart, safeNameStart + attr.name.length, isEvent ? 'template-event' : 'template-prop');
              if (attr.value?.type === 'ExpressionTag' && attr.value.expression) {
                builder
                  .appendSynthetic('={')
                  .appendMapped(attr.value.expression.start, attr.value.expression.end, 'template-expr')
                  .appendSynthetic('}');
              } else if (Array.isArray(attr.value) && attr.value.length === 1 && attr.value[0]?.type === 'ExpressionTag') {
                const expr = attr.value[0].expression;
                if (expr) {
                  builder
                    .appendSynthetic('={')
                    .appendMapped(expr.start, expr.end, 'template-expr')
                    .appendSynthetic('}');
                }
              } else if (Array.isArray(attr.value) && attr.value.length === 1 && attr.value[0]?.type === 'Text') {
                builder.appendSynthetic(`=${JSON.stringify(attr.value[0].data)}`);
              }
            }
          } else if (attr.type === 'OnDirective') {
            events.push({ name: attr.name, originalStart: attr.start, originalEnd: attr.end });
            if (attr.expression) {
              const handlerName = `on${attr.name.charAt(0).toUpperCase()}${attr.name.slice(1)}`;
              builder
                .appendSynthetic(' ')
                .appendRenamed(handlerName, attr.start, attr.end, 'template-event')
                .appendSynthetic('={')
                .appendMapped(attr.expression.start, attr.expression.end, 'template-expr')
                .appendSynthetic('}');
            }
          } else if (attr.type === 'BindDirective') {
            props.push({
              name: attr.name,
              isDynamic: true,
              originalStart: attr.start,
              originalEnd: attr.end,
            });
            if (attr.expression && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(attr.name)) {
              builder
                .appendSynthetic(` ${attr.name}={`)
                .appendMapped(attr.expression.start, attr.expression.end, 'template-model')
                .appendSynthetic('}');
            }
          }
        }

        builder.appendSynthetic(' />);\n');

        componentUsages.push({
          tagName,
          normalizedName: tagName,
          originalStart: tagStart,
          originalEnd: tagEnd,
          props,
          events,
          hasDynamicSpread,
        });
      } else if (node.type === 'RegularElement') {
        for (const attr of node.attributes ?? []) {
          if (attr.expression) {
            emitExpression(
              attr.expression,
              attr.type === 'BindDirective' ? 'template-model' : 'template-expr'
            );
          }
          if (attr.value?.type === 'ExpressionTag' && attr.value.expression) {
            emitExpression(attr.value.expression);
          } else if (Array.isArray(attr.value)) {
            for (const part of attr.value) {
              if (part?.type === 'ExpressionTag' && part.expression) emitExpression(part.expression);
            }
          }
        }
      } else if (node.type === 'IfBlock' && node.test) {
        emitExpression(node.test);
      } else if (node.type === 'EachBlock' && node.expression) {
        emitExpression(node.expression);
      }

      for (const [key, val] of Object.entries(node)) {
        if (key === 'attributes' || key === 'expression' || key === 'test' || key === 'metadata') continue;
        if (val && typeof val === 'object') visit(val);
      }
    };

    visit(ast.fragment);
    builder.appendSynthetic('}\nvoid __strata_template__;\n');
  }

  // Ensure SFC modules always expose a default export for TypeScript consumers
  builder.appendSynthetic('\nexport default {} as Record<string, any>;\n');

  const totalLines = content.length === 0 ? 0 : content.split('\n').length;
  const starts = lineStarts(content);
  const scriptLines = svelteSpanLines(starts, content.length, ast.module);
  const scriptSetupLines = svelteSpanLines(starts, content.length, ast.instance);
  const styleLines = svelteSpanLines(starts, content.length, ast.css);
  const templateLines = Math.max(0, totalLines - scriptLines - scriptSetupLines - styleLines);
  const blockMetrics: SfcBlockMetrics = {
    totalLines,
    scriptLines,
    scriptSetupLines,
    templateLines,
    styleLines,
  };
  const templateFingerprints =
    templateLines >= 20 && ast.fragment
      ? extractSvelteTemplateFingerprints(ast.fragment, content)
      : [];

  return {
    doc: builder.build(),
    scan: {
      componentUsages,
      slots: [...slots],
      omissions,
      blockMetrics,
      templateFingerprints,
    },
  };
}

function buildSvelteTier1Facts(scan: ReturnType<typeof projectSvelteSfc>['scan']): Tier1FileFacts {
  return {
    framework: 'svelte',
    renderBoundary: 'universal',
    componentUsages: scan.componentUsages,
    slots: scan.slots,
    omissions: scan.omissions,
    blockMetrics: scan.blockMetrics,
    templateFingerprints: scan.templateFingerprints,
  };
}

export const sveltePlugin: FrameworkPlugin = {
  id: 'svelte',
  extensions: ['.svelte'] as const,
  routers: ['sveltekit'] as const,
  capabilities: {
    routes: 'supported',
    component: 'supported',
    httpFlows: 'supported',
  },

  matchesFile(filePath: string): boolean {
    return extname(filePath).toLowerCase() === '.svelte';
  },

  projectToVirtualTs(filePath: string, content: string, sourceHash: string): VirtualDocument {
    return projectSvelteSfc(filePath, content, sourceHash).doc;
  },

  extractTier1Facts(doc: VirtualDocument, rawContent: string): Tier1FileFacts {
    const { scan } = projectSvelteSfc(doc.originalPath, rawContent, doc.sourceHash);
    return buildSvelteTier1Facts(scan);
  },

  projectAndExtract(filePath: string, content: string, sourceHash: string) {
    const { doc, scan } = projectSvelteSfc(filePath, content, sourceHash);
    return { doc, facts: buildSvelteTier1Facts(scan) };
  },

  locateBlock(raw: string, filePath: string, block: SfcBlockKind): { start: number; end: number } | null {
    const desc = getOrParseSfcIr('svelte-desc', filePath, raw, () => parseSvelte(raw, filePath));
    if (block === 'script' && desc.module) {
      return { start: desc.module.loc.start.offset, end: desc.module.loc.end.offset };
    }
    if ((block === 'scriptSetup' || block === 'script') && desc.instance) {
      return { start: desc.instance.loc.start.offset, end: desc.instance.loc.end.offset };
    }
    if (block === 'template' && desc.template) {
      return { start: desc.template.loc.start.offset, end: desc.template.loc.end.offset };
    }
    if (block === 'style' && desc.styles?.[0]) {
      return { start: desc.styles[0].loc.start.offset, end: desc.styles[0].loc.end.offset };
    }
    return null;
  },

  extractTemplateOutline(rawContent: string, filePath: string): SfcTemplateAnalysis {
    const totalLines = rawContent.length === 0 ? 0 : rawContent.split('\n').length;
    const starts = lineStarts(rawContent);
    let ast: any;
    try {
      ast = getOrParseSfcIr('svelte-loose', filePath, rawContent, () => parseSvelteLoose(rawContent));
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
  },

  enrichContractWithTypes(
    _doc: VirtualDocument,
    checker: ts.TypeChecker,
    sf: ts.SourceFile,
    baseFacts: Tier1FileFacts
  ): EnrichedComponentContract {
    let propsType: ts.Type | undefined;
    const models = new Set<string>();
    const visit = (node: ts.Node) => {
      if (
        ts.isVariableDeclaration(node) &&
        node.initializer &&
        ts.isCallExpression(node.initializer) &&
        ts.isIdentifier(node.initializer.expression) &&
        node.initializer.expression.text === '$props'
      ) {
        if (!propsType) {
          if (node.type) {
            propsType = checker.getTypeFromTypeNode(node.type);
          } else if (node.initializer.typeArguments?.[0]) {
            propsType = checker.getTypeFromTypeNode(node.initializer.typeArguments[0]);
          }
        }
        if (ts.isObjectBindingPattern(node.name)) {
          for (const el of node.name.elements) {
            if (
              el.initializer &&
              ts.isCallExpression(el.initializer) &&
              ts.isIdentifier(el.initializer.expression) &&
              el.initializer.expression.text === '$bindable'
            ) {
              const nameNode = el.propertyName ?? el.name;
              if (ts.isIdentifier(nameNode) || ts.isStringLiteralLike(nameNode)) {
                models.add(nameNode.text);
              }
            }
          }
        }
        return;
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);

    return {
      props: propsType ? extractPropsFromType(checker, sf, propsType) : [],
      emits: [],
      slots: baseFacts.slots,
      models: [...models],
    };
  },

  async scanPackageRoutes(packageRoot: string) {
    return scanRoutesAsEntries(packageRoot, 'sveltekit');
  },
};
