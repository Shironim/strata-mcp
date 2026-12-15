import { extname } from 'node:path';
import ts from 'typescript';
import { NodeTypes, parse as parseVueDom } from '@vue/compiler-dom';
import { parseVueSource } from '../engine/vue-parser';
import { extractPropsFromType, formatReadableType } from './ts-prop-helpers';
import { VirtualDocumentBuilder } from './virtual-doc';
import { blockLineCount } from '../engine/sfc-metrics';
import {
  extractVueTemplateFingerprints,
  type TemplateSubtreeFingerprint,
} from '../engine/template-fingerprints';
import type {
  EnrichedComponentContract,
  EnrichedPropInfo,
  FrameworkPlugin,
  ProjectionOmission,
  SfcBlockMetrics,
  Tier1FileFacts,
  Tier1TemplateComponentUsage,
  VirtualDocument,
} from './types';

const VUE_BUILTINS = new Set([
  'template',
  'slot',
  'component',
  'transition',
  'transition-group',
  'transitiongroup',
  'keep-alive',
  'keepalive',
  'teleport',
  'suspense',
]);

const HTML_TAGS = new Set([
  'a', 'abbr', 'address', 'area', 'article', 'aside', 'audio', 'b', 'base', 'bdi', 'bdo',
  'blockquote', 'body', 'br', 'button', 'canvas', 'caption', 'cite', 'code', 'col', 'colgroup',
  'data', 'datalist', 'dd', 'del', 'details', 'dfn', 'dialog', 'div', 'dl', 'dt', 'em', 'embed',
  'fieldset', 'figcaption', 'figure', 'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'head', 'header', 'hgroup', 'hr', 'html', 'i', 'iframe', 'img', 'input', 'ins', 'kbd', 'label',
  'legend', 'li', 'link', 'main', 'map', 'mark', 'menu', 'meta', 'meter', 'nav', 'noscript',
  'object', 'ol', 'optgroup', 'option', 'output', 'p', 'param', 'picture', 'pre', 'progress',
  'q', 'rp', 'rt', 'ruby', 's', 'samp', 'script', 'search', 'section', 'select', 'small',
  'source', 'span', 'strong', 'style', 'sub', 'summary', 'sup', 'svg', 'path', 'g', 'circle',
  'rect', 'line', 'polygon', 'table', 'tbody', 'td', 'textarea', 'tfoot', 'th', 'thead', 'time',
  'title', 'tr', 'track', 'u', 'ul', 'var', 'video', 'wbr',
]);

function kebabToPascal(tag: string): string {
  return tag
    .split('-')
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('');
}

function kebabToCamel(name: string): string {
  return name.replace(/-([a-zA-Z0-9])/g, (_, ch: string) => ch.toUpperCase());
}

function isCustomVueComponent(tag: string): boolean {
  const lower = tag.toLowerCase();
  if (VUE_BUILTINS.has(lower)) return false;
  // PascalCase tags (e.g. <Button>, <Select>, <Dialog>, <Input>, <Table>, <Label>)
  // are always Vue components, never native HTML elements.
  if (/^[A-Z]/.test(tag)) return true;
  if (HTML_TAGS.has(lower)) return false;
  return tag.includes('-');
}

function safeJsxPropName(raw: string): string {
  const camel = kebabToCamel(raw);
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(camel) ? camel : '';
}

function safeEventHandlerName(raw: string): string {
  const camel = kebabToCamel(raw);
  if (!camel || !/^[A-Za-z0-9_$]+$/.test(camel)) return '';
  return `on${camel.charAt(0).toUpperCase()}${camel.slice(1)}`;
}

interface VueProjectionScan {
  componentUsages: Tier1TemplateComponentUsage[];
  slots: string[];
  omissions: ProjectionOmission[];
  blockMetrics: SfcBlockMetrics;
  templateFingerprints: TemplateSubtreeFingerprint[];
}

function projectVueSfc(
  filePath: string,
  content: string,
  sourceHash: string
): { doc: VirtualDocument; scan: VueProjectionScan } {
  const builder = new VirtualDocumentBuilder(filePath, content, sourceHash, 'vue');
  const componentUsages: Tier1TemplateComponentUsage[] = [];
  const slots = new Set<string>();
  const omissions: ProjectionOmission[] = [];
  let templateFingerprints: TemplateSubtreeFingerprint[] = [];

  const parsed = parseVueSource(content, { filename: filePath, pad: false });
  for (const err of parsed.errors) {
    omissions.push({
      code: 'PARSE_DIAGNOSTIC',
      originalStart: 0,
      originalEnd: 0,
      reason: typeof err === 'string' ? err : err.message,
    });
  }

  const { descriptor } = parsed;

  if (descriptor.script) {
    const start = descriptor.script.loc.start.offset;
    const end = descriptor.script.loc.end.offset;
    builder.appendMapped(start, end, 'script').appendSynthetic('\n');
  }

  if (descriptor.scriptSetup) {
    const start = descriptor.scriptSetup.loc.start.offset;
    const end = descriptor.scriptSetup.loc.end.offset;
    builder.appendMapped(start, end, 'script-setup').appendSynthetic('\n');
  }

  if (descriptor.template) {
    const tplBase = descriptor.template.loc.start.offset;
    const tplContent = descriptor.template.content;

    builder.appendSynthetic('\nfunction __strata_template__() {\n');

    try {
      const domAst = parseVueDom(tplContent, { comments: false });

      const visitNode = (node: any): void => {
        if (!node || typeof node !== 'object') return;

        if (node.type === NodeTypes.INTERPOLATION) {
          const exp = node.content;
          if (exp?.type === NodeTypes.SIMPLE_EXPRESSION && exp.content?.trim()) {
            const s = tplBase + exp.loc.start.offset;
            const e = tplBase + exp.loc.end.offset;
            builder.appendSynthetic('  void (').appendMapped(s, e, 'template-expr').appendSynthetic(');\n');
          }
          return;
        }

        if (node.type === NodeTypes.ELEMENT) {
          const tag: string = node.tag;

          if (tag === 'slot') {
            let slotName = 'default';
            for (const p of node.props ?? []) {
              if (p.type === NodeTypes.ATTRIBUTE && p.name === 'name' && p.value?.content) {
                slotName = p.value.content;
              }
            }
            slots.add(slotName);
          }

          const isComponent = isCustomVueComponent(tag);
          const normalizedTag = isComponent ? kebabToPascal(tag) : tag;
          const tagStart = tplBase + node.loc.start.offset + 1; // skip '<'
          const tagEnd = tagStart + tag.length;

          if (isComponent) {
            const compProps: Tier1TemplateComponentUsage['props'] = [];
            const compEvents: Tier1TemplateComponentUsage['events'] = [];
            let hasDynamicSpread = false;

            builder.appendSynthetic('  void (<');
            if (normalizedTag === tag) {
              builder.appendMapped(tagStart, tagEnd, 'template-tag');
            } else {
              builder.appendRenamed(normalizedTag, tagStart, tagEnd, 'template-tag');
            }

            for (const prop of node.props ?? []) {
              if (prop.type === NodeTypes.ATTRIBUTE) {
                const jsxProp = safeJsxPropName(prop.name);
                const pStart = tplBase + prop.loc.start.offset;
                const pEnd = tplBase + prop.loc.end.offset;
                compProps.push({
                  name: kebabToCamel(prop.name),
                  isDynamic: false,
                  originalStart: pStart,
                  originalEnd: pEnd,
                });
                if (jsxProp) {
                  builder.appendSynthetic(' ');
                  builder.appendRenamed(jsxProp, pStart, pStart + prop.name.length, 'template-prop');
                  if (prop.value?.content !== undefined) {
                    builder.appendSynthetic(`=${JSON.stringify(prop.value.content)}`);
                  }
                }
              } else if (prop.type === NodeTypes.DIRECTIVE) {
                const dirName: string = prop.name;
                const pStart = tplBase + prop.loc.start.offset;
                const pEnd = tplBase + prop.loc.end.offset;
                const exp = prop.exp;
                const expStart = exp?.loc ? tplBase + exp.loc.start.offset : pStart;
                const expEnd = exp?.loc ? tplBase + exp.loc.end.offset : pEnd;

                if (dirName === 'bind') {
                  if (!prop.arg) {
                    // v-bind="obj" dynamic spread
                    hasDynamicSpread = true;
                    const om: ProjectionOmission = {
                      code: 'DYNAMIC_SPREAD',
                      originalStart: pStart,
                      originalEnd: pEnd,
                      reason: `Vue dynamic v-bind spread on <${tag}>`,
                    };
                    omissions.push(om);
                    builder.addOmission(om);
                    if (exp?.content?.trim()) {
                      builder
                        .appendSynthetic(' {...(')
                        .appendMapped(expStart, expEnd, 'template-expr')
                        .appendSynthetic(')}');
                    }
                  } else if (prop.arg.type === NodeTypes.SIMPLE_EXPRESSION && prop.arg.isStatic) {
                    const rawArg: string = prop.arg.content;
                    const jsxProp = safeJsxPropName(rawArg);
                    const argStart = tplBase + prop.arg.loc.start.offset;
                    const argEnd = tplBase + prop.arg.loc.end.offset;
                    compProps.push({
                      name: kebabToCamel(rawArg),
                      isDynamic: true,
                      originalStart: pStart,
                      originalEnd: pEnd,
                    });
                    if (jsxProp) {
                      builder.appendSynthetic(' ');
                      builder.appendRenamed(jsxProp, argStart, argEnd, 'template-prop');
                      if (exp?.content?.trim()) {
                        builder
                          .appendSynthetic('={')
                          .appendMapped(expStart, expEnd, 'template-expr')
                          .appendSynthetic('}');
                      }
                    }
                  }
                } else if (dirName === 'on' && prop.arg?.isStatic) {
                  const rawEvent: string = prop.arg.content;
                  const handlerProp = safeEventHandlerName(rawEvent);
                  const argStart = tplBase + prop.arg.loc.start.offset;
                  const argEnd = tplBase + prop.arg.loc.end.offset;
                  compEvents.push({
                    name: rawEvent,
                    originalStart: pStart,
                    originalEnd: pEnd,
                  });
                  if (handlerProp && exp?.content?.trim()) {
                    builder.appendSynthetic(' ');
                    builder.appendRenamed(handlerProp, argStart, argEnd, 'template-event');
                    builder
                      .appendSynthetic('={() => (')
                      .appendMapped(expStart, expEnd, 'template-expr')
                      .appendSynthetic(')}');
                  }
                } else if (dirName === 'model') {
                  const rawArg: string = prop.arg?.isStatic ? prop.arg.content : 'modelValue';
                  const jsxProp = safeJsxPropName(rawArg);
                  compProps.push({
                    name: kebabToCamel(rawArg),
                    isDynamic: true,
                    originalStart: pStart,
                    originalEnd: pEnd,
                  });
                  if (jsxProp && exp?.content?.trim()) {
                    builder.appendSynthetic(` ${jsxProp}={`);
                    builder.appendMapped(expStart, expEnd, 'template-model');
                    builder.appendSynthetic('}');
                  }
                }
              }
            }

            builder.appendSynthetic(' />);\n');

            // Also emit structural directive expressions on the component (v-if, v-show)
            for (const prop of node.props ?? []) {
              if (
                prop.type === NodeTypes.DIRECTIVE &&
                (prop.name === 'if' || prop.name === 'else-if' || prop.name === 'show') &&
                prop.exp?.content?.trim()
              ) {
                builder
                  .appendSynthetic('  void (')
                  .appendMapped(
                    tplBase + prop.exp.loc.start.offset,
                    tplBase + prop.exp.loc.end.offset,
                    'template-expr'
                  )
                  .appendSynthetic(');\n');
              }
            }

            componentUsages.push({
              tagName: tag,
              normalizedName: normalizedTag,
              originalStart: tagStart,
              originalEnd: tagEnd,
              props: compProps,
              events: compEvents,
              hasDynamicSpread,
            });
          } else {
            // Native HTML element: emit directive expressions so references to script bindings are preserved
            for (const prop of node.props ?? []) {
              if (prop.type === NodeTypes.DIRECTIVE && prop.exp?.content?.trim()) {
                const expStart = tplBase + prop.exp.loc.start.offset;
                const expEnd = tplBase + prop.exp.loc.end.offset;
                if (prop.name === 'for') {
                  // v-for="item in items" -> extract source expression after `in`/`of`
                  const m = /\b(?:in|of)\s+([\s\S]+)$/.exec(prop.exp.content);
                  const srcExpr = m?.[1];
                  if (srcExpr !== undefined) {
                    const srcOffset = prop.exp.content.lastIndexOf(srcExpr);
                    builder
                      .appendSynthetic('  void (')
                      .appendMapped(expStart + srcOffset, expStart + srcOffset + srcExpr.length, 'template-expr')
                      .appendSynthetic(');\n');
                  }
                } else {
                  builder
                    .appendSynthetic('  void (')
                    .appendMapped(
                      expStart,
                      expEnd,
                      prop.name === 'model' ? 'template-model' : 'template-expr'
                    )
                    .appendSynthetic(');\n');
                }
              }
            }
          }

          for (const child of node.children ?? []) {
            visitNode(child);
          }
          return;
        }

        for (const child of node.children ?? []) {
          visitNode(child);
        }
      };

      visitNode(domAst);
      if (blockLineCount(descriptor.template) >= 20) {
        templateFingerprints = extractVueTemplateFingerprints(
          domAst,
          descriptor.template.loc.start.line
        );
      }
    } catch (err) {
      const om: ProjectionOmission = {
        code: 'PARSE_DIAGNOSTIC',
        originalStart: tplBase,
        originalEnd: descriptor.template.loc.end.offset,
        reason: `Vue template parse error: ${err instanceof Error ? err.message : String(err)}`,
      };
      omissions.push(om);
      builder.addOmission(om);
    }

    builder.appendSynthetic('}\nvoid __strata_template__;\n');
  }

  for (const om of omissions) {
    // ensure non-duplicate additions (builder already received DYNAMIC_SPREAD & template parse errors)
    if (om.code === 'PARSE_DIAGNOSTIC' && om.originalStart === 0 && om.originalEnd === 0) {
      builder.addOmission(om);
    }
  }

  // Ensure SFC modules always expose a default export for TypeScript consumers
  const scriptText = `${descriptor.script?.content ?? ''}\n${descriptor.scriptSetup?.content ?? ''}`;
  if (!/\bexport\s+default\b/.test(scriptText)) {
    builder.appendSynthetic('\nexport default {} as Record<string, any>;\n');
  }

  const totalLines = content.length === 0 ? 0 : content.split('\n').length;
  const blockMetrics: SfcBlockMetrics = {
    totalLines,
    scriptLines: blockLineCount(descriptor.script),
    scriptSetupLines: blockLineCount(descriptor.scriptSetup),
    templateLines: blockLineCount(descriptor.template),
    styleLines: (descriptor.styles ?? []).reduce((sum, st) => sum + blockLineCount(st), 0),
  };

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

function buildVueTier1Facts(scan: ReturnType<typeof projectVueSfc>['scan']): Tier1FileFacts {
  return {
    framework: 'vue',
    renderBoundary: 'universal',
    componentUsages: scan.componentUsages,
    slots: scan.slots,
    omissions: scan.omissions,
    blockMetrics: scan.blockMetrics,
    templateFingerprints: scan.templateFingerprints,
  };
}

export const vuePlugin: FrameworkPlugin = {
  id: 'vue',
  extensions: ['.vue'] as const,

  matchesFile(filePath: string): boolean {
    return extname(filePath).toLowerCase() === '.vue';
  },

  projectToVirtualTs(filePath: string, content: string, sourceHash: string): VirtualDocument {
    return projectVueSfc(filePath, content, sourceHash).doc;
  },

  extractTier1Facts(doc: VirtualDocument, rawContent: string): Tier1FileFacts {
    const { scan } = projectVueSfc(doc.originalPath, rawContent, doc.sourceHash);
    return buildVueTier1Facts(scan);
  },

  projectAndExtract(filePath: string, content: string, sourceHash: string) {
    const { doc, scan } = projectVueSfc(filePath, content, sourceHash);
    return { doc, facts: buildVueTier1Facts(scan) };
  },

  enrichContractWithTypes(
    _doc: VirtualDocument,
    checker: ts.TypeChecker,
    sf: ts.SourceFile,
    baseFacts: Tier1FileFacts
  ): EnrichedComponentContract {
    const mapVueRuntimeType = (expr: ts.Expression): string => {
      if (
        (ts.isAsExpression(expr) || ts.isSatisfiesExpression(expr)) &&
        ts.isTypeReferenceNode(expr.type) &&
        ts.isIdentifier(expr.type.typeName) &&
        expr.type.typeName.text === 'PropType' &&
        expr.type.typeArguments?.length
      ) {
        return formatReadableType(checker, sf, checker.getTypeFromTypeNode(expr.type.typeArguments[0]!));
      }

      let cur: ts.Expression = expr;
      while (
        ts.isAsExpression(cur) ||
        ts.isSatisfiesExpression(cur) ||
        ts.isParenthesizedExpression(cur)
      ) {
        cur = cur.expression;
      }

      if (cur.kind === ts.SyntaxKind.NullKeyword) return 'any';
      if (ts.isIdentifier(cur)) {
        switch (cur.text) {
          case 'String': return 'string';
          case 'Number': return 'number';
          case 'Boolean': return 'boolean';
          case 'Array': return 'unknown[]';
          case 'Object': return 'Record<string, unknown>';
          case 'Function': return '(...args: any[]) => any';
          case 'Date': return 'Date';
          case 'Symbol': return 'symbol';
          default: return cur.text;
        }
      }
      if (ts.isArrayLiteralExpression(cur)) {
        const mapped = Array.from(
          new Set(cur.elements.map((el) => mapVueRuntimeType(el)).filter(Boolean))
        );
        return mapped.length > 0 ? mapped.join(' | ') : 'unknown';
      }
      return formatReadableType(checker, sf, checker.getTypeAtLocation(cur));
    };

    const extractVueRuntimeProps = (arg: ts.Expression): EnrichedPropInfo[] => {
      const unwrapped = ts.isParenthesizedExpression(arg) ? arg.expression : arg;
      if (ts.isArrayLiteralExpression(unwrapped)) {
        const list: EnrichedPropInfo[] = [];
        for (const el of unwrapped.elements) {
          if (ts.isStringLiteralLike(el) && el.text.trim()) {
            list.push({ name: el.text, type: 'any', required: false });
          }
        }
        return list;
      }
      if (!ts.isObjectLiteralExpression(unwrapped)) return [];

      const props: EnrichedPropInfo[] = [];
      for (const prop of unwrapped.properties) {
        if (!ts.isPropertyAssignment(prop)) continue;
        const propName =
          ts.isIdentifier(prop.name) || ts.isStringLiteralLike(prop.name)
            ? prop.name.text
            : null;
        if (!propName) continue;

        let init = prop.initializer;
        while (ts.isParenthesizedExpression(init)) init = init.expression;

        if (ts.isObjectLiteralExpression(init)) {
          let propType = 'any';
          let required = false;
          let hasExplicitType = false;
          let defaultLiteralType: string | null = null;

          for (const opt of init.properties) {
            if (!ts.isPropertyAssignment(opt)) continue;
            const optName =
              ts.isIdentifier(opt.name) || ts.isStringLiteralLike(opt.name)
                ? opt.name.text
                : null;
            if (!optName) continue;

            if (optName === 'type') {
              propType = mapVueRuntimeType(opt.initializer);
              hasExplicitType = true;
            } else if (optName === 'required') {
              required = opt.initializer.kind === ts.SyntaxKind.TrueKeyword;
            } else if (optName === 'default') {
              if (ts.isStringLiteralLike(opt.initializer)) defaultLiteralType = 'string';
              else if (ts.isNumericLiteral(opt.initializer)) defaultLiteralType = 'number';
              else if (
                opt.initializer.kind === ts.SyntaxKind.TrueKeyword ||
                opt.initializer.kind === ts.SyntaxKind.FalseKeyword
              ) {
                defaultLiteralType = 'boolean';
              }
            }
          }

          if (!hasExplicitType && defaultLiteralType) propType = defaultLiteralType;
          props.push({ name: propName, type: propType, required });
        } else {
          props.push({ name: propName, type: mapVueRuntimeType(init), required: false });
        }
      }
      return props;
    };

    let propsType: ts.Type | undefined;
    let runtimeVueProps: EnrichedPropInfo[] | null = null;
    const emits = new Set<string>();

    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
        if (node.expression.text === 'defineProps' && !propsType && !runtimeVueProps) {
          const firstTypeArg = node.typeArguments?.[0];
          if (firstTypeArg) {
            propsType = checker.getTypeFromTypeNode(firstTypeArg);
          } else if (node.arguments.length > 0) {
            const parsed = extractVueRuntimeProps(node.arguments[0]!);
            if (parsed.length > 0) runtimeVueProps = parsed;
            else propsType = checker.getTypeAtLocation(node);
          } else {
            propsType = checker.getTypeAtLocation(node);
          }
        } else if (node.expression.text === 'defineEmits' && node.typeArguments?.length) {
          const emitsType = checker.getTypeFromTypeNode(node.typeArguments[0]!);
          for (const prop of checker.getPropertiesOfType(emitsType)) {
            emits.add(prop.getName());
          }
          for (const sig of emitsType.getCallSignatures()) {
            const firstParam = sig.getParameters()[0];
            if (firstParam) {
              const pType = checker.getTypeOfSymbolAtLocation(firstParam, node);
              if (pType.isStringLiteral()) {
                emits.add(pType.value);
              } else if (pType.isUnion()) {
                for (const u of pType.types) {
                  if (u.isStringLiteral()) emits.add(u.value);
                }
              }
            }
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);

    const props = runtimeVueProps
      ? runtimeVueProps
      : propsType
        ? extractPropsFromType(checker, sf, propsType)
        : [];

    return {
      props,
      emits: [...emits].map((name) => ({ name })),
      slots: baseFacts.slots,
      models: [],
    };
  },
};
