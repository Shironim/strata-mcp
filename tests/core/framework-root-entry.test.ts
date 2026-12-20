import { describe, expect, test } from 'bun:test';
import { isFrameworkRootEntry } from '../../src/engine/v2/health/shared';

describe('isFrameworkRootEntry Nuxt conventions', () => {
  test('exempts Nuxt OG Image, Content MDC, and global components', () => {
    expect(isFrameworkRootEntry('app/components/OgImage/Docs.takumi.vue')).toBe(true);
    expect(isFrameworkRootEntry('app/components/content/Sandbox.vue')).toBe(true);
    expect(isFrameworkRootEntry('app/components/global/Vercel.vue')).toBe(true);
    expect(isFrameworkRootEntry('app/components/DocsL10nEditor.vue')).toBe(false);
  });
});
