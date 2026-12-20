import { extname } from 'node:path';
import { parseAstro } from '../engine/astro-sfc';
import { getOrParseSfcIr } from './sfc-ir-cache';
import { scanRoutesAsEntries } from './route-adapter';
import { astroExpressionEnd, astroOpeningTags } from '../engine/astro-template';
import { blockLineCount as astroBlockLineCount, offsetSpanLines } from '../engine/sfc-metrics';
import { isOverlayRootComponent } from '../engine/compound-family';
import { lineStarts } from '../utils/source-position';
import { classifyTagLandmark } from './template-outline-helpers';
import { extractPropsFromType } from './ts-prop-helpers';
import { VirtualDocumentBuilder } from './virtual-doc';
import ts from 'typescript';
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

interface AstroScanResult {
  componentUsages: Tier1TemplateComponentUsage[];
  slots: string[];
  omissions: ProjectionOmission[];
  hasClientIsland: boolean;
  clientDirective?: string;
  blockMetrics: SfcBlockMetrics;
}

function projectAstroFile(
  filePath: string,
  content: string,
  sourceHash: string
): { doc: VirtualDocument; scan: AstroScanResult } {
  const builder = new VirtualDocumentBuilder(filePath, content, sourceHash, 'astro');
  const componentUsages: Tier1TemplateComponentUsage[] = [];
  const slots = new Set<string>();
  const omissions: ProjectionOmission[] = [];
  let hasClientIsland = false;
  let clientDirective: string | undefined;

  const descriptor = getOrParseSfcIr(
    'astro',
    filePath,
    content,
    () => parseAstro(content, filePath),
    sourceHash
  );

  if (descriptor.frontmatter) {
    builder
      .appendMapped(
        descriptor.frontmatter.loc.start.offset,
        descriptor.frontmatter.loc.end.offset,
        'script-setup'
      )
      .appendSynthetic('\n');
  }

  for (const scriptBlock of descriptor.scripts ?? []) {
    builder
      .appendMapped(scriptBlock.loc.start.offset, scriptBlock.loc.end.offset, 'script')
      .appendSynthetic('\n');
  }

  if (descriptor.template) {
    const tplBase = descriptor.template.loc.start.offset;
    // Mask HTML comments with spaces (preserving newlines and character offsets)
    const tpl = descriptor.template.content.replace(/<!--[\s\S]*?(?:-->|$)/g, (comment) =>
      comment.replace(/[^\r\n]/g, ' ')
    );

    builder.appendSynthetic('\nfunction __strata_template__() {\n');

    // Scan <slot ...> declarations
    const slotRegex = /<slot(?:\s+[^>]*name\s*=\s*["']([^"']+)["'])?[^>]*>/gi;
    let slotMatch: RegExpExecArray | null;
    while ((slotMatch = slotRegex.exec(tpl)) !== null) {
      slots.add(slotMatch[1] || 'default');
    }

    // Scan custom PascalCase component tags in Astro template
    const tagRegex = /<([A-Z][A-Za-z0-9_.]*)\b/g;
    let match: RegExpExecArray | null;
    while ((match = tagRegex.exec(tpl)) !== null) {
      const tagName = match[1];
      if (tagName === undefined) continue;
      const tagStart = tplBase + match.index + 1;
      const tagEnd = tagStart + tagName.length;

      // Scan attributes until closing '>' respecting quoted strings and nested { ... }
      let i = match.index + match[0].length;
      const props: Tier1TemplateComponentUsage['props'] = [];
      let hasDynamicSpread = false;

      builder.appendSynthetic('  void (<').appendMapped(tagStart, tagEnd, 'template-tag');

      while (i < tpl.length) {
        while (i < tpl.length && /\s/.test(tpl[i] ?? '')) i++;
        if (i >= tpl.length || tpl[i] === '>' || (tpl[i] === '/' && tpl[i + 1] === '>')) {
          break;
        }

        if (tpl[i] === '{') {
          const exprEnd = astroExpressionEnd(tpl, i);
          const inner = tpl.slice(i + 1, exprEnd - 1).trim();
          if (inner.startsWith('...')) {
            hasDynamicSpread = true;
            const om: ProjectionOmission = {
              code: 'DYNAMIC_SPREAD',
              originalStart: tplBase + i,
              originalEnd: tplBase + exprEnd,
              reason: `Astro spread attribute on <${tagName}>`,
            };
            omissions.push(om);
            builder.addOmission(om);
            builder.appendSynthetic(' ').appendMapped(tplBase + i, tplBase + exprEnd, 'template-expr');
          }
          i = exprEnd;
          continue;
        }

        const keyStart = i;
        while (i < tpl.length && /[A-Za-z0-9_:@.-]/.test(tpl[i] ?? '')) i++;
        const key = tpl.slice(keyStart, i);
        if (!key) {
          i++;
          continue;
        }

        if (key.startsWith('client:')) {
          hasClientIsland = true;
          clientDirective ??= key;
        }

        while (i < tpl.length && /\s/.test(tpl[i] ?? '')) i++;
        let attrEnd = i;
        let isDynamic = false;

        if (tpl[i] === '=') {
          i++;
          while (i < tpl.length && /\s/.test(tpl[i] ?? '')) i++;
          if (tpl[i] === '"' || tpl[i] === "'") {
            const quote = tpl[i++];
            const valStart = i;
            while (i < tpl.length && tpl[i] !== quote) {
              if (tpl[i] === '\\') i += 2;
              else i++;
            }
            const valStr = tpl.slice(valStart, i);
            if (i < tpl.length) i++;
            attrEnd = i;
            if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key)) {
              builder
                .appendSynthetic(' ')
                .appendMapped(tplBase + keyStart, tplBase + keyStart + key.length, 'template-prop')
                .appendSynthetic(`=${JSON.stringify(valStr)}`);
            }
          } else if (tpl[i] === '{') {
            isDynamic = true;
            const exprStart = i + 1;
            const exprEnd = astroExpressionEnd(tpl, i);
            attrEnd = exprEnd;
            if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key)) {
              builder
                .appendSynthetic(' ')
                .appendMapped(tplBase + keyStart, tplBase + keyStart + key.length, 'template-prop')
                .appendSynthetic('={')
                .appendMapped(tplBase + exprStart, tplBase + exprEnd - 1, 'template-expr')
                .appendSynthetic('}');
            }
            i = exprEnd;
          }
        } else if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key)) {
          builder
            .appendSynthetic(' ')
            .appendMapped(tplBase + keyStart, tplBase + keyStart + key.length, 'template-prop');
        }

        if (!key.startsWith('client:')) {
          props.push({
            name: key,
            isDynamic,
            originalStart: tplBase + keyStart,
            originalEnd: tplBase + attrEnd,
          });
        }
      }

      builder.appendSynthetic(' />);\n');

      componentUsages.push({
        tagName,
        normalizedName: tagName,
        originalStart: tagStart,
        originalEnd: tagEnd,
        props,
        events: [],
        hasDynamicSpread,
      });
    }

    builder.appendSynthetic('}\nvoid __strata_template__;\n');
  }

  if (!/\bexport\s+default\b/.test(descriptor.frontmatter?.content ?? '')) {
    builder.appendSynthetic('\nexport default {} as Record<string, any>;\n');
  }

  const totalLines = content.length === 0 ? 0 : content.split('\n').length;
  const scriptSetupLines = astroBlockLineCount(descriptor.frontmatter);
  const scriptLines = (descriptor.scripts ?? []).reduce((sum, s) => sum + astroBlockLineCount(s), 0);
  const styleLines = (descriptor.styles ?? []).reduce((sum, s) => sum + astroBlockLineCount(s), 0);
  const templateLines = Math.max(0, astroBlockLineCount(descriptor.template) - scriptLines - styleLines);
  const blockMetrics: SfcBlockMetrics = {
    totalLines,
    scriptLines,
    scriptSetupLines,
    templateLines,
    styleLines,
  };

  return {
    doc: builder.build(),
    scan: {
      componentUsages,
      slots: [...slots],
      omissions,
      hasClientIsland,
      clientDirective,
      blockMetrics,
    },
  };
}

function buildAstroTier1Facts(scan: ReturnType<typeof projectAstroFile>['scan']): Tier1FileFacts {
  return {
    framework: 'astro',
    renderBoundary: scan.hasClientIsland ? 'island' : 'server',
    boundaryDirective: scan.clientDirective,
    componentUsages: scan.componentUsages,
    slots: scan.slots,
    omissions: scan.omissions,
    blockMetrics: scan.blockMetrics,
  };
}

export const astroPlugin: FrameworkPlugin = {
  id: 'astro',
  extensions: ['.astro'] as const,
  routers: ['astro'] as const,
  capabilities: {
    routes: 'supported',
    component: 'partial',
    httpFlows: 'supported',
  },

  matchesFile(filePath: string): boolean {
    return extname(filePath).toLowerCase() === '.astro';
  },

  projectToVirtualTs(filePath: string, content: string, sourceHash: string): VirtualDocument {
    return projectAstroFile(filePath, content, sourceHash).doc;
  },

  extractTier1Facts(doc: VirtualDocument, rawContent: string): Tier1FileFacts {
    const { scan } = projectAstroFile(doc.originalPath, rawContent, doc.sourceHash);
    return buildAstroTier1Facts(scan);
  },

  projectAndExtract(filePath: string, content: string, sourceHash: string) {
    const { doc, scan } = projectAstroFile(filePath, content, sourceHash);
    return { doc, facts: buildAstroTier1Facts(scan) };
  },

  locateBlock(raw: string, filePath: string, block: SfcBlockKind): { start: number; end: number } | null {
    const desc = getOrParseSfcIr('astro', filePath, raw, () => parseAstro(raw, filePath));
    if ((block === 'scriptSetup' || block === 'script') && desc.frontmatter) {
      return { start: desc.frontmatter.loc.start.offset, end: desc.frontmatter.loc.end.offset };
    }
    if (block === 'template' && desc.template) {
      return { start: desc.template.loc.start.offset, end: desc.template.loc.end.offset };
    }
    return null;
  },

  extractTemplateOutline(rawContent: string, filePath: string): SfcTemplateAnalysis {
    const totalLines = rawContent.length === 0 ? 0 : rawContent.split('\n').length;
    const descriptor = getOrParseSfcIr('astro', filePath, rawContent, () =>
      parseAstro(rawContent, filePath)
    );
    const scriptSetupLines = astroBlockLineCount(descriptor.frontmatter);
    const scriptLines = (descriptor.scripts ?? []).reduce((sum, s) => sum + astroBlockLineCount(s), 0);
    const styleLines = (descriptor.styles ?? []).reduce((sum, s) => sum + astroBlockLineCount(s), 0);
    const rawTplLines = astroBlockLineCount(descriptor.template);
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
      for (const openTag of astroOpeningTags(tpl)) {
        if (tpl.slice(openTag.start, openTag.end).endsWith('/>')) continue;
        const tag = openTag.name;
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
        const closeIdx = tpl.indexOf(closeTag, openTag.end);
        if (closeIdx === -1) continue;
        const span = offsetSpanLines(
          starts,
          rawContent.length,
          tplBase + openTag.start,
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
  },

  enrichContractWithTypes(
    _doc: VirtualDocument,
    checker: ts.TypeChecker,
    sf: ts.SourceFile,
    baseFacts: Tier1FileFacts,
  ): EnrichedComponentContract {
    let props: EnrichedComponentContract['props'] = [];
    for (const stmt of sf.statements) {
      if ((ts.isInterfaceDeclaration(stmt) || ts.isTypeAliasDeclaration(stmt)) && stmt.name.text === 'Props') {
        const propsType = checker.getTypeAtLocation(stmt);
        props = extractPropsFromType(checker, sf, propsType);
        break;
      }
    }
    return {
      props,
      emits: [],
      slots: [...baseFacts.slots],
      models: [],
    };
  },

  async scanPackageRoutes(packageRoot: string) {
    return scanRoutesAsEntries(packageRoot, 'astro');
  },
};
