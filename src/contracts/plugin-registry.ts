import { createHash } from 'node:crypto';
import type { FrameworkPlugin, FrontendFrameworkId, VirtualDocument } from './plugin-types';

export function hashSourceContent(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

export interface PluginRegistryPort {
  register(plugin: FrameworkPlugin): this;
  getById(id: FrontendFrameworkId): FrameworkPlugin | undefined;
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
