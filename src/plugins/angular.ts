import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import ts from 'typescript';
import { formatReadableType } from './ts-prop-helpers';
import { createIdentityVirtualDocument } from './virtual-doc';
import type {
  EnrichedComponentContract,
  EnrichedPropInfo,
  FrameworkPlugin,
  ProjectionOmission,
  RouteEntry,
  Tier1FileFacts,
  Tier1TemplateComponentUsage,
  VirtualDocument,
} from './types';

const ANGULAR_EXTENSIONS = ['.component.ts', '.component.html'] as const;
const ANGULAR_ROUTE_FILE_RE = /(?:[.-]routes|routing(?:\.module)?)\.ts$/i;
const IGNORED_DIRS = new Set(['node_modules', 'dist', 'build', '.git', '.angular', 'coverage']);

function normalizeRoutePath(parentPath: string, segment: string): string {
  const cleanParent = parentPath.replace(/^\/+|\/+$/g, '');
  const cleanSeg = segment.replace(/^\/+|\/+$/g, '');
  const joined = [cleanParent, cleanSeg].filter(Boolean).join('/');
  return joined ? `/${joined}` : '/';
}

function extractParams(urlPath: string): string[] {
  const params: string[] = [];
  for (const match of urlPath.matchAll(/:([A-Za-z0-9_]+)/g)) {
    if (match[1]) params.push(match[1]);
  }
  return params;
}

function getPropertyName(name: ts.PropertyName): string | null {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name)) {
    return name.text;
  }
  return null;
}

function extractRoutesFromArray(
  arrayLiteral: ts.ArrayLiteralExpression,
  filePath: string,
  parentPath: string,
  out: RouteEntry[],
  seen: Set<string>,
): void {
  for (const element of arrayLiteral.elements) {
    if (!ts.isObjectLiteralExpression(element)) continue;

    let routeSegment: string | null = null;
    let hasTarget = false;
    let redirectOnly = false;
    let childrenArray: ts.ArrayLiteralExpression | null = null;

    for (const prop of element.properties) {
      if (!ts.isPropertyAssignment(prop)) continue;
      const key = getPropertyName(prop.name);
      if (key === 'path' && (ts.isStringLiteral(prop.initializer) || ts.isNoSubstitutionTemplateLiteral(prop.initializer))) {
        routeSegment = prop.initializer.text;
      } else if (key === 'component' || key === 'loadComponent' || key === 'loadChildren') {
        hasTarget = true;
      } else if (key === 'redirectTo') {
        redirectOnly = true;
      } else if (key === 'children' && ts.isArrayLiteralExpression(prop.initializer)) {
        childrenArray = prop.initializer;
      }
    }

    if (routeSegment === null) continue;
    const urlPath = normalizeRoutePath(parentPath, routeSegment);

    if (hasTarget || (!redirectOnly && childrenArray)) {
      const dedupeKey = `${urlPath}|${filePath}`;
      if (!seen.has(dedupeKey)) {
        seen.add(dedupeKey);
        out.push({
          urlPath,
          filePath,
          routeType: 'page',
          params: extractParams(urlPath),
        });
      }
    }

    if (childrenArray) {
      extractRoutesFromArray(childrenArray, filePath, urlPath, out, seen);
    }
  }
}

function isRouteArrayContext(node: ts.ArrayLiteralExpression): boolean {
  const parent = node.parent;
  if (ts.isVariableDeclaration(parent)) {
    const typeText = parent.type?.getText() ?? '';
    const nameText = parent.name.getText();
    return /\bRoutes\b/.test(typeText) || /\broutes\b/i.test(nameText);
  }
  if (ts.isCallExpression(parent)) {
    const exprText = parent.expression.getText();
    return /RouterModule\.(?:forRoot|forChild)$/.test(exprText) || /\bprovideRouter$/.test(exprText);
  }
  return false;
}

function discoverAngularRouteFiles(packageRoot: string): string[] {
  const results: string[] = [];
  const startDir = existsSync(join(packageRoot, 'src')) ? join(packageRoot, 'src') : packageRoot;
  const walk = (dir: string, depth: number): void => {
    if (depth > 8 || !existsSync(dir)) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (!IGNORED_DIRS.has(entry.name)) walk(join(dir, entry.name), depth + 1);
      } else if (
        entry.isFile() &&
        ANGULAR_ROUTE_FILE_RE.test(entry.name) &&
        !/\.(?:spec|test)\.ts$/i.test(entry.name)
      ) {
        results.push(join(dir, entry.name));
      }
    }
  };
  walk(startDir, 0);
  return results;
}

const ANGULAR_COMPONENT_TAG_RE = /<([a-z][a-z0-9]*(?:-[a-z0-9]+)+)([^>]*?)(\/?)>/gi;
const ANGULAR_TWO_WAY_BINDING_RE = /\[\(([a-zA-Z0-9_.-]+)\)\]\s*=/g;
const ANGULAR_EVENT_BINDING_RE = /\(([a-zA-Z0-9_.-]+)\)\s*=/g;
const ANGULAR_PROP_BINDING_RE = /\[([a-zA-Z0-9_.-]+)\]\s*=/g;
const ANGULAR_SLOT_RE = /<ng-content(?:\s+[^>]*select\s*=\s*["']([^"']+)["'])?[^>]*>/gi;
const ANGULAR_BUILTIN_TAGS = new Set(['ng-content', 'ng-container', 'ng-template']);

function toPascalCase(tag: string): string {
  return tag
    .split('-')
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('');
}

function extractAngularTemplateFacts(template: string, baseOffset = 0): {
  componentUsages: Tier1TemplateComponentUsage[];
  slots: string[];
} {
  // Mask HTML comments with spaces to preserve exact character offsets.
  const masked = template.replace(/<!--[\s\S]*?-->/g, (m) => ' '.repeat(m.length));
  const componentUsages: Tier1TemplateComponentUsage[] = [];
  const slots: string[] = [];
  const seenSlots = new Set<string>();

  for (const match of masked.matchAll(ANGULAR_COMPONENT_TAG_RE)) {
    const tagName = match[1]!;
    if (ANGULAR_BUILTIN_TAGS.has(tagName.toLowerCase())) continue;
    const attrs = match[2] ?? '';
    const originalStart = baseOffset + (match.index ?? 0);
    const originalEnd = originalStart + match[0].length;
    const attrsStart = originalStart + 1 + tagName.length;

    const props: Tier1TemplateComponentUsage['props'] = [];
    const events: Tier1TemplateComponentUsage['events'] = [];
    for (const tw of attrs.matchAll(ANGULAR_TWO_WAY_BINDING_RE)) {
      const start = attrsStart + (tw.index ?? 0);
      const end = start + tw[0].length;
      const name = tw[1]!;
      props.push({ name, isDynamic: true, originalStart: start, originalEnd: end });
      events.push({ name: `${name}Change`, originalStart: start, originalEnd: end });
    }
    for (const pm of attrs.matchAll(ANGULAR_PROP_BINDING_RE)) {
      const pStart = attrsStart + (pm.index ?? 0);
      props.push({
        name: pm[1]!,
        isDynamic: true,
        originalStart: pStart,
        originalEnd: pStart + pm[0].length,
      });
    }

    for (const em of attrs.matchAll(ANGULAR_EVENT_BINDING_RE)) {
      const eStart = attrsStart + (em.index ?? 0);
      events.push({
        name: em[1]!,
        originalStart: eStart,
        originalEnd: eStart + em[0].length,
      });
    }

    componentUsages.push({
      tagName,
      normalizedName: toPascalCase(tagName),
      originalStart,
      originalEnd,
      props,
      events,
      hasDynamicSpread: false,
    });
  }

  for (const sm of masked.matchAll(ANGULAR_SLOT_RE)) {
    const slotName = sm[1]?.trim() || 'default';
    if (!seenSlots.has(slotName)) {
      seenSlots.add(slotName);
      slots.push(slotName);
    }
  }

  return { componentUsages, slots };
}

function extractInlineAngularTemplate(filePath: string, rawContent: string): {
  templateText?: string;
  templateStart?: number;
  hasTemplateUrl: boolean;
} {
  const sf = ts.createSourceFile(filePath, rawContent, ts.ScriptTarget.Latest, true);
  let templateText: string | undefined;
  let templateStart: number | undefined;
  let hasTemplateUrl = false;

  const visit = (node: ts.Node): void => {
    if (ts.isDecorator(node) && ts.isCallExpression(node.expression)) {
      const expr = node.expression.expression;
      if (ts.isIdentifier(expr) && expr.text === 'Component') {
        const arg0 = node.expression.arguments[0];
        if (arg0 && ts.isObjectLiteralExpression(arg0)) {
          for (const prop of arg0.properties) {
            if (!ts.isPropertyAssignment(prop)) continue;
            const key = getPropertyName(prop.name);
            if (key === 'templateUrl') {
              hasTemplateUrl = true;
            } else if (
              key === 'template' &&
              (ts.isStringLiteral(prop.initializer) || ts.isNoSubstitutionTemplateLiteral(prop.initializer))
            ) {
              templateText = prop.initializer.text;
              templateStart = prop.initializer.getStart(sf) + 1;
            }
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return { templateText, templateStart, hasTemplateUrl };
}

/**
 * Angular plugin declaring explicit capability boundaries, static AST-based
 * `angular-router` route extraction, and `.component.html` / inline template extraction.
 */
export const angularPlugin: FrameworkPlugin = {
  id: 'angular',
  extensions: ANGULAR_EXTENSIONS,
  routers: ['angular-router'] as const,
  capabilities: {
    routes: 'partial',
    component: 'partial',
    httpFlows: 'partial',
  },

  matchesFile(filePath: string): boolean {
    const lower = filePath.toLowerCase();
    return ANGULAR_EXTENSIONS.some((ext) => lower.endsWith(ext));
  },

  projectToVirtualTs(filePath: string, content: string, sourceHash: string): VirtualDocument {
    return createIdentityVirtualDocument(filePath, content, sourceHash, 'angular');
  },

  extractTier1Facts(doc: VirtualDocument, rawContent: string): Tier1FileFacts {
    const lower = doc.originalPath.toLowerCase();
    if (lower.endsWith('.component.html')) {
      const { componentUsages, slots } = extractAngularTemplateFacts(rawContent, 0);
      return {
        framework: 'angular',
        renderBoundary: 'client',
        componentUsages,
        slots,
        omissions: [],
      };
    }

    const { templateText, templateStart, hasTemplateUrl } = extractInlineAngularTemplate(
      doc.originalPath,
      rawContent,
    );
    if (templateText !== undefined) {
      const { componentUsages, slots } = extractAngularTemplateFacts(templateText, templateStart ?? 0);
      return {
        framework: 'angular',
        renderBoundary: 'client',
        componentUsages,
        slots,
        omissions: [],
      };
    }

    const omissions: ProjectionOmission[] = hasTemplateUrl
      ? []
      : [
          {
            code: 'UNPROJECTED_EXPRESSION',
            originalStart: 0,
            originalEnd: rawContent.length,
            reason: 'Angular @Component decorator without inline template or templateUrl.',
          },
        ];

    return {
      framework: 'angular',
      renderBoundary: 'client',
      componentUsages: [],
      slots: [],
      omissions,
    };
  },

  enrichContractWithTypes(
    _doc: VirtualDocument,
    checker: ts.TypeChecker,
    sf: ts.SourceFile,
    baseFacts: Tier1FileFacts,
  ): EnrichedComponentContract {
    const props: EnrichedPropInfo[] = [];
    const emits: Array<{ name: string; payloadType?: string }> = [];
    const models = new Set<string>();
    const seenProps = new Set<string>();
    const seenEmits = new Set<string>();

    const getDecoratorCall = (node: ts.HasDecorators, name: string): ts.CallExpression | undefined => {
      const decorators = ts.canHaveDecorators(node) ? ts.getDecorators(node) : undefined;
      if (!decorators) return undefined;
      for (const dec of decorators) {
        if (ts.isCallExpression(dec.expression) && ts.isIdentifier(dec.expression.expression) && dec.expression.expression.text === name) {
          return dec.expression;
        }
      }
      return undefined;
    };

    const getMemberName = (member: ts.ClassElement): string | undefined => {
      if (!member.name) return undefined;
      if (ts.isIdentifier(member.name) || ts.isStringLiteral(member.name)) return member.name.text;
      return undefined;
    };

    const getSignalCallInfo = (expr: ts.Expression): { kind: 'input' | 'output' | 'model'; required: boolean; call: ts.CallExpression } | undefined => {
      if (!ts.isCallExpression(expr)) return undefined;
      const callee = expr.expression;
      if (ts.isIdentifier(callee) && (callee.text === 'input' || callee.text === 'output' || callee.text === 'model')) {
        return { kind: callee.text, required: false, call: expr };
      }
      if (
        ts.isPropertyAccessExpression(callee) &&
        ts.isIdentifier(callee.expression) &&
        callee.name.text === 'required' &&
        (callee.expression.text === 'input' || callee.expression.text === 'model')
      ) {
        return { kind: callee.expression.text, required: true, call: expr };
      }
      return undefined;
    };

    const resolveTypeText = (node: ts.Node, fallbackTypeNode?: ts.TypeNode): string => {
      if (fallbackTypeNode) {
        const t = checker.getTypeFromTypeNode(fallbackTypeNode);
        return formatReadableType(checker, sf, t);
      }
      return formatReadableType(checker, sf, checker.getTypeAtLocation(node));
    };

    const resolveEmitterPayload = (member: ts.PropertyDeclaration): string | undefined => {
      if (member.type && ts.isTypeReferenceNode(member.type) && member.type.typeArguments?.[0]) {
        return formatReadableType(checker, sf, checker.getTypeFromTypeNode(member.type.typeArguments[0]));
      }
      if (member.initializer && ts.isNewExpression(member.initializer) && member.initializer.typeArguments?.[0]) {
        return formatReadableType(checker, sf, checker.getTypeFromTypeNode(member.initializer.typeArguments[0]));
      }
      return undefined;
    };

    const addProp = (prop: EnrichedPropInfo): void => {
      if (seenProps.has(prop.name)) return;
      seenProps.add(prop.name);
      props.push(prop);
    };

    const addEmit = (name: string, payloadType?: string): void => {
      if (seenEmits.has(name)) return;
      seenEmits.add(name);
      emits.push(payloadType ? { name, payloadType } : { name });
    };

    const inspectClass = (cls: ts.ClassDeclaration): void => {
      for (const member of cls.members) {
        if (!ts.isPropertyDeclaration(member) && !ts.isSetAccessorDeclaration(member)) continue;
        const memberName = getMemberName(member);
        if (!memberName) continue;

        const inputDec = getDecoratorCall(member, 'Input');
        if (inputDec) {
          let alias = memberName;
          let required = false;
          const firstArg = inputDec.arguments[0];
          if (firstArg && ts.isStringLiteral(firstArg)) {
            alias = firstArg.text;
          } else if (firstArg && ts.isObjectLiteralExpression(firstArg)) {
            for (const prop of firstArg.properties) {
              if (!ts.isPropertyAssignment(prop)) continue;
              const key = getPropertyName(prop.name);
              if (key === 'alias' && ts.isStringLiteral(prop.initializer)) alias = prop.initializer.text;
              if (key === 'required' && prop.initializer.kind === ts.SyntaxKind.TrueKeyword) required = true;
            }
          }
          const defaultValue = ts.isPropertyDeclaration(member) && member.initializer ? member.initializer.getText(sf) : undefined;
          addProp({
            name: alias,
            type: resolveTypeText(member, ts.isPropertyDeclaration(member) ? member.type : member.parameters[0]?.type),
            required: required || (ts.isPropertyDeclaration(member) && !member.questionToken && !member.initializer && Boolean(member.exclamationToken)),
            ...(defaultValue !== undefined ? { defaultValue } : {}),
          });
          continue;
        }

        const outputDec = getDecoratorCall(member, 'Output');
        if (outputDec && ts.isPropertyDeclaration(member)) {
          const firstArg = outputDec.arguments[0];
          const alias = firstArg && ts.isStringLiteral(firstArg) ? firstArg.text : memberName;
          addEmit(alias, resolveEmitterPayload(member));
          continue;
        }

        if (ts.isPropertyDeclaration(member) && member.initializer) {
          const signalInfo = getSignalCallInfo(member.initializer);
          if (!signalInfo) continue;
          const typeArg = signalInfo.call.typeArguments?.[0];
          const firstArg = signalInfo.call.arguments[0];
          if (signalInfo.kind === 'input') {
            const typeText = typeArg
              ? formatReadableType(checker, sf, checker.getTypeFromTypeNode(typeArg))
              : firstArg
                ? formatReadableType(checker, sf, checker.getTypeAtLocation(firstArg))
                : 'unknown';
            addProp({
              name: memberName,
              type: typeText,
              required: signalInfo.required,
              ...(!signalInfo.required && firstArg ? { defaultValue: firstArg.getText(sf) } : {}),
            });
          } else if (signalInfo.kind === 'output') {
            const payloadType = typeArg
              ? formatReadableType(checker, sf, checker.getTypeFromTypeNode(typeArg))
              : undefined;
            addEmit(memberName, payloadType);
          } else if (signalInfo.kind === 'model') {
            const typeText = typeArg
              ? formatReadableType(checker, sf, checker.getTypeFromTypeNode(typeArg))
              : firstArg
                ? formatReadableType(checker, sf, checker.getTypeAtLocation(firstArg))
                : 'unknown';
            addProp({
              name: memberName,
              type: typeText,
              required: signalInfo.required,
              ...(!signalInfo.required && firstArg ? { defaultValue: firstArg.getText(sf) } : {}),
            });
            models.add(memberName);
            addEmit(`${memberName}Change`, typeText);
          }
        }
      }
    };

    const componentClasses: ts.ClassDeclaration[] = [];
    const otherClasses: ts.ClassDeclaration[] = [];
    for (const stmt of sf.statements) {
      if (!ts.isClassDeclaration(stmt)) continue;
      if (getDecoratorCall(stmt, 'Component')) componentClasses.push(stmt);
      else otherClasses.push(stmt);
    }
    const targetClasses = componentClasses.length > 0 ? componentClasses : otherClasses;
    for (const cls of targetClasses) inspectClass(cls);

    return {
      props,
      emits,
      slots: [...baseFacts.slots],
      models: [...models],
    };
  },

  async scanPackageRoutes(packageRoot: string, files: string[]): Promise<RouteEntry[]> {
    const candidateAbsPaths =
      files.length > 0
        ? files
            .filter(
              (f) =>
                ANGULAR_ROUTE_FILE_RE.test(f) &&
                !/\.(?:spec|test)\.ts$/i.test(f) &&
                !/(?:^|\/)(?:node_modules|dist|build)\//.test(f.replace(/\\/g, '/')),
            )
            .map((f) => resolve(packageRoot, f))
        : discoverAngularRouteFiles(packageRoot);

    const routes: RouteEntry[] = [];
    const seen = new Set<string>();

    for (const absPath of candidateAbsPaths) {
      if (!existsSync(absPath)) continue;
      let content: string;
      try {
        content = readFileSync(absPath, 'utf-8');
      } catch {
        continue;
      }
      const sourceFile = ts.createSourceFile(absPath, content, ts.ScriptTarget.Latest, true);
      const visit = (node: ts.Node): void => {
        if (ts.isArrayLiteralExpression(node) && isRouteArrayContext(node)) {
          extractRoutesFromArray(node, absPath, '', routes, seen);
          return;
        }
        ts.forEachChild(node, visit);
      };
      visit(sourceFile);
    }

    return routes;
  },
};
