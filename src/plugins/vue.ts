import { existsSync } from 'node:fs';
import { extname, join } from 'node:path';
import ts from 'typescript';
import { NodeTypes, parse as parseVueDom } from '@vue/compiler-dom';
import { parseVueSource } from '../engine/vue-parser';
import { loadPackageNuxtAutoImports } from './nuxt-auto-imports';
import { scanRoutesAsEntries } from './route-adapter';
import { getOrParseSfcIr } from './sfc-ir-cache';
import { extractPropsFromType, formatReadableType } from './ts-prop-helpers';
import { blockLineCount } from '../engine/sfc-metrics';
import { classifyTagLandmark } from './template-outline-helpers';
import { buildVueTier1Facts, projectVueSfc } from './vue-sfc-projector';
import type {
  EnrichedComponentContract,
  EnrichedPropInfo,
  FrameworkPlugin,
  SfcBlockKind,
  SfcBlockMetrics,
  SfcTemplateAnalysis,
  TemplateOutlineItem,
  Tier1FileFacts,
  VirtualDocument,
} from './types';

export const vuePlugin: FrameworkPlugin = {
  id: 'vue',
  extensions: ['.vue'] as const,
  routers: ['nuxt', 'vue-router'] as const,
  capabilities: {
    routes: 'supported',
    component: 'supported',
    httpFlows: 'supported',
  },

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

  locateBlock(raw: string, filePath: string, block: SfcBlockKind): { start: number; end: number } | null {
    const { descriptor } = getOrParseSfcIr('vue', filePath, raw, () =>
      parseVueSource(raw, { filename: filePath, pad: false })
    );
    if (block === 'script' && descriptor.script) {
      return { start: descriptor.script.loc.start.offset, end: descriptor.script.loc.end.offset };
    }
    if (block === 'scriptSetup' && descriptor.scriptSetup) {
      return { start: descriptor.scriptSetup.loc.start.offset, end: descriptor.scriptSetup.loc.end.offset };
    }
    if (block === 'template' && descriptor.template) {
      return { start: descriptor.template.loc.start.offset, end: descriptor.template.loc.end.offset };
    }
    if (block === 'style' && descriptor.styles[0]) {
      return { start: descriptor.styles[0].loc.start.offset, end: descriptor.styles[0].loc.end.offset };
    }
    return null;
  },

  extractTemplateOutline(rawContent: string, filePath: string): SfcTemplateAnalysis {
    const totalLines = rawContent.length === 0 ? 0 : rawContent.split('\n').length;
    const parsed = getOrParseSfcIr('vue', filePath, rawContent, () =>
      parseVueSource(rawContent, { filename: filePath, pad: false })
    );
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

    const extractVueAttrSummary = (node: any): {
      condition?: string;
      label?: string;
      hasStructuralDirective: boolean;
    } => {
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
    };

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

    const propsTypeRef = { value: undefined as ts.Type | undefined };
    const models = new Set<string>();

    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
        if (node.expression.text === 'defineProps' && !propsTypeRef.value && !runtimeVueProps) {
          const firstTypeArg = node.typeArguments?.[0];
          if (firstTypeArg) {
            propsTypeRef.value = checker.getTypeFromTypeNode(firstTypeArg);
          } else if (node.arguments.length > 0) {
            const parsed = extractVueRuntimeProps(node.arguments[0]!);
            if (parsed.length > 0) runtimeVueProps = parsed;
            else propsTypeRef.value = checker.getTypeAtLocation(node);
          } else {
            propsTypeRef.value = checker.getTypeAtLocation(node);
          }
        } else if (node.expression.text === 'defineEmits') {
          if (node.typeArguments?.length) {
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
          } else if (node.arguments.length > 0) {
            const arg = node.arguments[0]!;
            if (ts.isArrayLiteralExpression(arg)) {
              for (const el of arg.elements) {
                if (ts.isStringLiteralLike(el) && el.text) emits.add(el.text);
              }
            } else if (ts.isObjectLiteralExpression(arg)) {
              for (const prop of arg.properties) {
                if (
                  (ts.isPropertyAssignment(prop) || ts.isMethodDeclaration(prop)) &&
                  (ts.isIdentifier(prop.name) || ts.isStringLiteralLike(prop.name))
                ) {
                  emits.add(prop.name.text);
                }
              }
            }
          }
        } else if (node.expression.text === 'defineModel') {
          const firstArg = node.arguments[0];
          if (firstArg && ts.isStringLiteralLike(firstArg) && firstArg.text) {
            models.add(firstArg.text);
          } else {
            models.add('modelValue');
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);

    const props = runtimeVueProps
      ? runtimeVueProps
      : propsTypeRef.value
        ? extractPropsFromType(checker, sf, propsTypeRef.value)
        : [];

    return {
      props,
      emits: [...emits].map((name) => ({ name })),
      slots: baseFacts.slots,
      models: [...models],
    };
  },

  resolveSpecialModule(specifier: string, _containingFile: string, packageRoot: string): string | null {
    const nuxtDir = join(packageRoot, '.nuxt');
    if (specifier === '#components' || specifier === '#build/components') {
      const compDts = join(nuxtDir, 'components.d.ts');
      return existsSync(compDts) ? compDts : null;
    }
    if (specifier === '#imports') {
      const importsDts = join(nuxtDir, 'imports.d.ts');
      return existsSync(importsDts) ? importsDts : null;
    }
    if (specifier.startsWith('#components:')) {
      const name = specifier.slice('#components:'.length);
      return loadPackageNuxtAutoImports(packageRoot).components.get(name) ?? null;
    }
    if (specifier.startsWith('#imports:')) {
      const name = specifier.slice('#imports:'.length);
      return loadPackageNuxtAutoImports(packageRoot).imports.get(name)?.absPath ?? null;
    }
    return null;
  },

  collectPackageAutoImports(packageRoot: string) {
    return loadPackageNuxtAutoImports(packageRoot);
  },

  async scanPackageRoutes(packageRoot: string, files: string[]) {
    const isNuxt =
      files.some((f) => /(?:^|[\\/])nuxt\.config\.[^/\\]+$/i.test(f)) ||
      existsSync(join(packageRoot, 'nuxt.config.ts')) ||
      existsSync(join(packageRoot, 'nuxt.config.js')) ||
      existsSync(join(packageRoot, '.nuxt'));
    return scanRoutesAsEntries(packageRoot, isNuxt ? 'nuxt' : undefined);
  },
};
