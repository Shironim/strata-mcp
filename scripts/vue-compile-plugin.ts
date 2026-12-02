import type { BunPlugin } from 'bun';

const ALLOWED_VUE_DEPS = new Set([
  '@babel/parser',
  'estree-walker',
  'magic-string',
  'postcss',
  'source-map-js',
  '@vue/compiler-core',
  '@vue/shared',
  '@vue/compiler-dom',
]);

/**
 * Stubs out optional `consolidate.js` template engine requires inside `@vue/compiler-sfc`
 * so bundled library outputs and `bun build --compile` binaries never fail on missing optional engines.
 */
export function createMockConsolidatePlugin(): BunPlugin {
  return {
    name: 'mock-consolidate-engines',
    setup(build) {
      build.onResolve({ filter: /.*/ }, (args) => {
        if (args.importer?.includes('@vue/compiler-sfc')) {
          const isAllowed =
            ALLOWED_VUE_DEPS.has(args.path) ||
            args.path.startsWith('.') ||
            args.path.startsWith('/');
          if (!isAllowed) {
            return { path: args.path, namespace: 'mock-engine' };
          }
        }
      });
      build.onLoad({ filter: /.*/, namespace: 'mock-engine' }, () => ({
        contents: 'export default {};',
        loader: 'js',
      }));
    },
  };
}
