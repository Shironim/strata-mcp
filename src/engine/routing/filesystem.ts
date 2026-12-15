import { existsSync } from 'node:fs';
import { readSourceFile } from '../source-file';
import { basename, dirname, extname, join, normalize, relative, resolve } from 'node:path';
import { collectFiles } from '../collector';
import { contains } from '../project-ownership';
import type { RouteInfo, RouteType } from '../../types';
import { extractRouteParams, extractApiHandlers } from './shared';

/**
 * Scans an Astro src/pages directory and builds its route manifest.
 */
export async function scanAstroPages(baseDir: string): Promise<RouteInfo[]> {
  const files = await collectFiles(baseDir);
  const routes: RouteInfo[] = [];

  for (const file of files) {
    const ext = extname(file);
    if (!['.astro', '.md', '.mdx', '.ts', '.js'].includes(ext)) continue;

    const rel = relative(baseDir, file).replace(/\\/g, '/');
    let routePath = '/' + rel.replace(new RegExp(`${ext}$`), '');

    if (routePath.endsWith('/index')) {
      routePath = routePath.slice(0, -6) || '/';
    }

    const isApi = ext === '.ts' || ext === '.js';
    const handlers = isApi ? await extractApiHandlers(file) : undefined;

    routes.push({
      path: routePath,
      filePath: normalize(file),
      type: isApi ? 'api' : 'page',
      framework: 'astro',
      params: extractRouteParams(routePath),
      handlers,
    });
  }

  return routes;
}

/**
 * Scans a SvelteKit routes directory (+page.svelte, +layout.svelte, +server.ts) and builds its route manifest.
 */
export async function scanSvelteKitRoutes(baseDir: string): Promise<RouteInfo[]> {
  const files = await collectFiles(baseDir);
  const routes: RouteInfo[] = [];

  // Index all layout files
  const layoutFiles = files.filter((f) => {
    const b = basename(f);
    return b.startsWith('+layout.') && (b.endsWith('.svelte') || b.endsWith('.ts') || b.endsWith('.js'));
  });

  function getLayoutChain(fileDir: string): string[] {
    const chain: string[] = [];
    let cur = fileDir;
    while (contains(baseDir, cur)) {
      const match = layoutFiles.find((l) => dirname(l) === cur && basename(l).endsWith('.svelte'));
      if (match) {
        chain.unshift(normalize(match));
      }
      if (cur === baseDir) break;
      cur = dirname(cur);
    }
    return chain;
  }

  for (const file of files) {
    const b = basename(file);
    if (!b.startsWith('+page.') && !b.startsWith('+layout.') && !b.startsWith('+server.')) {
      continue;
    }

    const fileDir = dirname(file);
    const relDir = relative(baseDir, fileDir).replace(/\\/g, '/');

    const rawSegments = relDir ? relDir.split('/').filter(Boolean) : [];
    const routeGroups: string[] = [];
    const urlSegments: string[] = [];

    for (const seg of rawSegments) {
      if (seg.startsWith('(') && seg.endsWith(')')) {
        routeGroups.push(seg);
      } else {
        urlSegments.push(seg);
      }
    }

    const routePath = '/' + urlSegments.join('/');
    const normalizedPath = routePath === '//' ? '/' : routePath || '/';

    let routeType: RouteType = 'page';
    let handlers: string[] | undefined;

    if (b.startsWith('+page.')) {
      routeType = 'page';
    } else if (b.startsWith('+layout.')) {
      routeType = 'layout';
    } else if (b.startsWith('+server.')) {
      routeType = 'api';
      handlers = await extractApiHandlers(file);
    }

    const layouts = routeType === 'page' ? getLayoutChain(fileDir) : undefined;

    routes.push({
      path: normalizedPath,
      filePath: normalize(file),
      type: routeType,
      framework: 'sveltekit',
      params: extractRouteParams(normalizedPath),
      ...(handlers ? { handlers } : {}),
      ...(layouts && layouts.length > 0 ? { layouts } : {}),
      ...(routeGroups.length > 0 ? { routeGroups } : {}),
    });
  }

  return routes;
}

/**
 * Scans an Inertia.js Pages directory and builds its route manifest.
 */
function resolveInertiaLayoutSpecifier(specifier: string, pageFile: string, baseDir: string): string {
  const tryWithExtensions = (basePath: string): string | null => {
    const exts = ['', '.vue', '.tsx', '.jsx', '.svelte', '.ts', '.js'];
    for (const ext of exts) {
      const candidate = basePath + ext;
      if (existsSync(candidate)) {
        return normalize(candidate);
      }
    }
    return null;
  };

  if (specifier.startsWith('.')) {
    const hit = tryWithExtensions(resolve(dirname(pageFile), specifier));
    if (hit) return hit;
  } else if (specifier.startsWith('@/') || specifier.startsWith('~/')) {
    const rest = specifier.slice(2);
    const scriptRoot = dirname(baseDir);
    const hit = tryWithExtensions(resolve(scriptRoot, rest));
    if (hit) return hit;
  }

  return specifier;
}

function extractInertiaPageLayouts(content: string, pageFile: string, baseDir: string): string[] | undefined {
  const importMap = new Map<string, string>();
  const importRegex = /import\s+([^'"]+?)\s+from\s+['"]([^'"]+)['"]/g;
  let match: RegExpExecArray | null;
  while ((match = importRegex.exec(content)) !== null) {
    const clause = (match[1] ?? '').trim();
    const spec = (match[2] ?? '').trim();
    const braceIdx = clause.indexOf('{');
    if (braceIdx === -1) {
      const defaultIdent = clause.replace(/^type\s+/, '').trim();
      if (/^[A-Za-z0-9_$]+$/.test(defaultIdent)) {
        importMap.set(defaultIdent, spec);
      }
    } else {
      const beforeBrace = clause.slice(0, braceIdx).replace(/,$/, '').trim();
      if (beforeBrace && /^[A-Za-z0-9_$]+$/.test(beforeBrace)) {
        importMap.set(beforeBrace, spec);
      }
      const insideBrace = clause.slice(braceIdx + 1, clause.indexOf('}', braceIdx));
      for (const part of insideBrace.split(',')) {
        const cleaned = part.replace(/^type\s+/, '').trim();
        const aliasParts = cleaned.split(/\s+as\s+/);
        const localName = (aliasParts[1] ?? aliasParts[0])?.trim();
        if (localName && /^[A-Za-z0-9_$]+$/.test(localName)) {
          importMap.set(localName, spec);
        }
      }
    }
  }

  const rawSpecs: string[] = [];
  const addLayoutIdent = (ident: string | undefined) => {
    if (!ident) return;
    const spec = importMap.get(ident.trim());
    if (spec && !rawSpecs.includes(spec)) {
      rawSpecs.push(spec);
    }
  };
  const addLayoutExpr = (expr: string | undefined) => {
    if (!expr) return;
    const trimmed = expr.trim();
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      for (const item of trimmed.slice(1, -1).split(',')) {
        addLayoutIdent(item);
      }
    } else {
      addLayoutIdent(trimmed);
    }
  };

  // Persistent layout patterns:
  // 1) Vue 3.3+ defineOptions({ layout: AppLayout | [Outer, Inner] })
  const defineOptionsMatch = content.match(/defineOptions\s*\(\s*\{[\s\S]*?\blayout\s*:\s*(\[[^\]]+\]|[A-Za-z0-9_$]+)/);
  if (defineOptionsMatch) addLayoutExpr(defineOptionsMatch[1]);

  // 2) Vue Options API export default { layout: AppLayout | [Outer, Inner] }
  const exportDefaultMatch = content.match(/export\s+default\s*\{[\s\S]*?\blayout\s*:\s*(\[[^\]]+\]|[A-Za-z0-9_$]+)/);
  if (exportDefaultMatch) addLayoutExpr(exportDefaultMatch[1]);

  // 3) Svelte <script context="module"> export const layout = AppLayout
  const svelteModuleLayout = content.match(/export\s+(?:const|let)\s+layout\s*=\s*(\[[^\]]+\]|[A-Za-z0-9_$]+)/);
  if (svelteModuleLayout) addLayoutExpr(svelteModuleLayout[1]);

  // 4) React persistent layout: Page.layout = AppLayout or Page.layout = page => <AppLayout>...</AppLayout>
  const reactLayoutRegex = /\b[A-Za-z0-9_$]+\.layout\s*=\s*(?:(\[[^\]]+\]|[A-Za-z0-9_$]+)|[A-Za-z0-9_$()\s]*=>\s*\(?\s*<\s*([A-Za-z0-9_$]+))/g;
  while ((match = reactLayoutRegex.exec(content)) !== null) {
    addLayoutExpr(match[1] ?? match[2]);
  }

  // Fallback heuristic: imported layout specifiers (e.g. import AuthenticatedLayout from '@/Layouts/AuthenticatedLayout.vue')
  if (rawSpecs.length === 0) {
    const layoutImportMatch = content.match(/import\s+([A-Za-z0-9_$]+)\s+from\s+['"]([^'"]*Layout[^'"]*)['"]/);
    if (layoutImportMatch?.[2]) {
      rawSpecs.push(layoutImportMatch[2]);
    }
  }

  if (rawSpecs.length === 0) return undefined;
  return rawSpecs.map((spec) => resolveInertiaLayoutSpecifier(spec, pageFile, baseDir));
}

export async function scanInertiaPages(baseDir: string): Promise<RouteInfo[]> {
  const files = await collectFiles(baseDir);
  const routes: RouteInfo[] = [];

  for (const file of files) {
    if (!file.endsWith('.vue') && !file.endsWith('.tsx') && !file.endsWith('.jsx') && !file.endsWith('.svelte')) continue;

    const rel = relative(baseDir, file).replace(/\\/g, '/');
    const cleanRel = rel.replace(/\.[a-z0-9]+$/, '');

    // Ignore sub-components, private partials, and files starting with _
    // E.g. "Penjualan/Partials/CustomerSection.vue", "Partials/...", "Components/...", "_Modal.vue"
    const segments = cleanRel.split('/');
    const isPrivateOrPartial = segments.some((seg) => {
      const lower = seg.toLowerCase();
      return (
        lower === 'partials' ||
        lower === 'components' ||
        lower === 'private' ||
        seg.startsWith('_')
      );
    });
    if (isPrivateOrPartial) continue;

    // Standard Inertia page naming: e.g. "Dashboard" -> "/dashboard", "Penjualan/Index" -> "/penjualan"
    // Applies Laravel RESTful resource conventions:
    // - "Services/Show" or "Services/Detail" -> "/services/[id]"
    // - "Services/Edit" -> "/services/[id]/edit"
    // - Retains custom brackets if present: "Services/[slug]" -> "/services/[slug]"
    const mappedSegments: string[] = [];
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      if (seg === undefined) continue;
      const isLast = i === segments.length - 1;

      if (seg === 'Index') {
        continue;
      } else if (isLast && (seg === 'Show' || seg === 'Detail')) {
        mappedSegments.push('[id]');
      } else if (isLast && seg === 'Edit') {
        mappedSegments.push('[id]', 'edit');
      } else if (seg.startsWith('[') && seg.endsWith(']')) {
        mappedSegments.push(seg);
      } else {
        mappedSegments.push(seg.toLowerCase());
      }
    }

    let routePath = '/' + mappedSegments.filter(Boolean).join('/');
    if (!routePath) routePath = '/';

    // Extract layout imported or declared persistently inside the Inertia page
    let layouts: string[] | undefined;
    try {
      const content = await readSourceFile(file);
      layouts = extractInertiaPageLayouts(content, file, baseDir);
    } catch {
      // ignore
    }

    routes.push({
      path: routePath,
      filePath: normalize(file),
      type: 'page',
      framework: 'inertia',
      params: extractRouteParams(routePath),
      layouts,
    });
  }

  return routes;
}
