import { describe, expect, it, beforeEach } from 'bun:test';
import { homedir } from 'node:os';
import { join, parse } from 'node:path';
import {
  findProjectRoot,
  resolveWorkspacePath,
  resolveProjectRoot,
  setLastKnownProjectRoot,
  getLastKnownProjectRoot,
  clearLastKnownProjectRoot,
  isBroadOrHomeDirectory,
  PROJECT_ROOT_MARKERS,
} from '../../src/engine/path-resolver';

describe('Sprint 1 — Path Resolver & Project Root Auto-Discovery', () => {
  beforeEach(() => {
    clearLastKnownProjectRoot();
  });

  it('contains critical fullstack and frontend root markers including composer.json', () => {
    expect(PROJECT_ROOT_MARKERS).toContain('package.json');
    expect(PROJECT_ROOT_MARKERS).toContain('composer.json');
    expect(PROJECT_ROOT_MARKERS).toContain('.git');
    expect(PROJECT_ROOT_MARKERS).toContain('vite.config.ts');
  });

  it('detects project root walking up from a nested directory', () => {
    const nestedDir = join(import.meta.dir, '../fixtures/vue');
    const root = findProjectRoot(nestedDir);
    expect(root).not.toBeNull();
    // Should resolve to the repo root where package.json lives
    expect(root).toContain('strata-mcp');
  });

  it('stores and retrieves last known project root in session memory', () => {
    expect(getLastKnownProjectRoot()).toBeUndefined();
    setLastKnownProjectRoot('/mock/projects/frontend-app');
    expect(getLastKnownProjectRoot()).toContain('frontend-app');
  });

  it('resolves relative file path using session project root', () => {
    const mockRoot = join(import.meta.dir, '../fixtures');
    setLastKnownProjectRoot(mockRoot);

    // Relative path without target_path
    const resolved = resolveWorkspacePath('vue/OptionsApi.vue');
    expect(resolved).toContain('OptionsApi.vue');
    expect(resolved).toContain('fixtures');
  });

  it('resolves project root respecting explicit target directory', () => {
    const fixtureDir = join(import.meta.dir, '../fixtures');
    const root = resolveProjectRoot(fixtureDir);
    expect(root).toBe(fixtureDir);
    expect(getLastKnownProjectRoot()).toBe(fixtureDir);
  });

  it('returns canonical absolute path without path duplication when file does not exist on disk', () => {
    const fakeAbs = '/home/shironim/Project/toko-km/resources/js/Components/NonExistent.vue';
    const rootHint = '/home/shironim/Project/toko-km';

    // With rootHint matching prefix
    const resolvedWithHint = resolveWorkspacePath(fakeAbs, rootHint);
    expect(resolvedWithHint).toBe(fakeAbs);
    expect(resolvedWithHint).not.toContain('toko-km/home/shironim');

    // Without rootHint
    const resolvedWithoutHint = resolveWorkspacePath(fakeAbs);
    expect(resolvedWithoutHint).toBe(fakeAbs);
    expect(resolvedWithoutHint).not.toContain(process.cwd() + fakeAbs);
  });

  it('strips redundant leading root-folder prefix when relative path includes workspace folder name', () => {
    const mockRoot = join(import.meta.dir, '../fixtures');
    setLastKnownProjectRoot(mockRoot);

    const resolvedFromSession = resolveWorkspacePath('fixtures/VueCounter.vue');
    expect(resolvedFromSession).toBe(join(mockRoot, 'VueCounter.vue'));

    clearLastKnownProjectRoot();
    const resolvedFromHint = resolveWorkspacePath('./fixtures/VueCounter.vue', mockRoot);
    expect(resolvedFromHint).toBe(join(mockRoot, 'VueCounter.vue'));
  });

  it('resolves relative paths against rootHint with or without a leading slash', () => {
    const rootHint = '/mock-workspace/vue-app';
    expect(resolveWorkspacePath('/src/components/ProductCard.vue', rootHint).replace(/\\/g, '/')).toContain(
      '/mock-workspace/vue-app/src/components/ProductCard.vue'
    );
    expect(resolveWorkspacePath('src/components/ProductCard.vue', rootHint).replace(/\\/g, '/')).toContain(
      '/mock-workspace/vue-app/src/components/ProductCard.vue'
    );
  });

  it('identifies home and filesystem root directories as broad fallback directories', () => {
    expect(isBroadOrHomeDirectory(homedir())).toBe(true);
    expect(isBroadOrHomeDirectory(parse(process.cwd()).root)).toBe(true);
    expect(isBroadOrHomeDirectory('')).toBe(true);
    expect(isBroadOrHomeDirectory(join(import.meta.dir, '../fixtures'))).toBe(false);
  });

  it('resolveRealOrExistingAncestor handles missing targets safely without throwing', async () => {
    const { resolveRealOrExistingAncestor } = await import('../../src/engine/path-resolver');
    const missing = join(import.meta.dir, '../fixtures/does-not-exist-12345/nested/file.ts');
    expect(() => resolveRealOrExistingAncestor(missing)).not.toThrow();
    expect(resolveRealOrExistingAncestor(missing)).toContain('file.ts');
  });
});
