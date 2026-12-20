import { createHash } from 'node:crypto';
import { extname } from 'node:path';
import type { FrameworkPlugin, FrontendFrameworkId, VirtualDocument } from './plugin-types';

/** Checks single-suffix extensions in O(1) and falls back to multi-suffix (e.g. `.component.html`). */
export function matchesSupportedExtension(
  filePath: string,
  supportedExts: ReadonlySet<string>
): boolean {
  const lower = filePath.toLowerCase();
  if (supportedExts.has(extname(lower))) return true;
  for (const ext of supportedExts) {
    if (ext.indexOf('.', 1) !== -1 && lower.endsWith(ext)) return true;
  }
  return false;
}

export function hashSourceContent(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

export interface PluginRegistryPort {
  register(plugin: FrameworkPlugin): this;
  getById(id: FrontendFrameworkId): FrameworkPlugin | undefined;
  getByRouter(router: string): FrameworkPlugin | undefined;
  resolveForFile(filePath: string): FrameworkPlugin | undefined;
  list(): readonly FrameworkPlugin[];
  supportedExtensions(): Set<string>;
  projectFile(filePath: string, content: string, sourceHash?: string): VirtualDocument | null;
}

let activeRegistry: PluginRegistryPort | null = null;

export function registerDefaultPluginRegistry(registry: PluginRegistryPort): void {
  activeRegistry = registry;
}

export function getDefaultPluginRegistry(): PluginRegistryPort {
  if (!activeRegistry) {
    throw new Error(
      'Default plugin registry has not been registered. Import src/plugins (or a composition root) before invoking engine services.'
    );
  }
  return activeRegistry;
}
