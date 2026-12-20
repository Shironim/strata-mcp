import { collapseCompoundFamily, isCompoundSubPart, isOverlayRootComponent } from '../../compound-family';
export { collapseCompoundFamily, isCompoundSubPart, isOverlayRootComponent };

/**
 * Normalizes a symbol source slice by stripping comments and collapsing whitespace
 * so structurally identical declarations can be verified across files.
 */
export function normalizeCodeForSimilarity(raw: string): string {
  return raw
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/\/\/[^\n]*/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokenizeNormalized(norm: string): Set<string> {
  const tokens = norm.match(/[A-Za-z_$][A-Za-z0-9_$]*|\d+|'[^']*'|"[^"]*"/g) ?? [];
  return new Set(tokens);
}

/**
 * Computes token-level Jaccard similarity between two normalized symbol bodies.
 * Returns 1 for exact normalized matches and 0 when either slice is trivially short.
 */
export function computeCodeSimilarity(rawA: string, rawB: string): number {
  const normA = normalizeCodeForSimilarity(rawA);
  const normB = normalizeCodeForSimilarity(rawB);
  if (normA.length < 24 || normB.length < 24) return 0;
  if (normA === normB) return 1;

  const setA = tokenizeNormalized(normA);
  const setB = tokenizeNormalized(normB);
  if (setA.size < 4 || setB.size < 4) return 0;

  let intersection = 0;
  for (const tok of setA) {
    if (setB.has(tok)) intersection++;
  }
  const union = setA.size + setB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

/**
 * Shared framework root/convention entry check used across unusedComponents and orphanFiles.
 */
export function isFrameworkRootEntry(relPath: string): boolean {
  const norm = relPath.replace(/\\/g, '/').toLowerCase();
  if (/^(?:layers\/[^/]+\/)?(?:src\/)?(?:app\/)?(?:app|error)\.(?:vue|tsx|jsx|svelte|astro)$/.test(norm)) {
    return true;
  }
  // Next.js App Router convention files & API route handlers
  if (/(?:^|\/)(?:src\/)?app\/(?:.+\/)?(?:route|loading|error|global-error|not-found|template|default|opengraph-image|twitter-image)\.(?:ts|tsx|js|jsx)$/.test(norm)) {
    return true;
  }
  // Nuxt convention components loaded dynamically (OG Image, Nuxt Content MDC, global components)
  if (/(?:^|\/)components\/(?:ogimage|content|global)\/.+\.(?:vue|tsx|jsx)$/.test(norm)) {
    return true;
  }
  if (/\.takumi\.vue$/.test(norm)) {
    return true;
  }
  return false;
}
