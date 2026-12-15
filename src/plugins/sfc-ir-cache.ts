import { hashSourceContent } from './virtual-doc';

const MAX_SFC_IR_ENTRIES = 256;

interface CacheEntry<T> {
  value: T;
}

const sfcIrCache = new Map<string, CacheEntry<unknown>>();
let cacheHits = 0;
let cacheMisses = 0;

/**
 * Returns a cached parsed SFC IR for `(kind, filePath, contentHash)` or computes and stores it once.
 * Eliminates repeated SFC parsing across Tier-1 extraction, block slicing, and template outline analysis.
 */
export function getOrParseSfcIr<T>(
  kind: 'vue' | 'svelte-loose' | 'svelte-desc' | 'astro',
  filePath: string,
  rawContent: string,
  parse: () => T,
  precomputedHash?: string
): T {
  const hash = precomputedHash ?? hashSourceContent(rawContent);
  const key = `${kind}\0${filePath}\0${hash}`;
  const existing = sfcIrCache.get(key);
  if (existing !== undefined) {
    cacheHits++;
    // Refresh recency (LRU)
    sfcIrCache.delete(key);
    sfcIrCache.set(key, existing);
    return existing.value as T;
  }

  cacheMisses++;
  const value = parse();
  if (sfcIrCache.size >= MAX_SFC_IR_ENTRIES) {
    const oldestKey = sfcIrCache.keys().next().value;
    if (oldestKey !== undefined) sfcIrCache.delete(oldestKey);
  }
  sfcIrCache.set(key, { value });
  return value;
}

export function clearSfcIrCache(): void {
  sfcIrCache.clear();
  cacheHits = 0;
  cacheMisses = 0;
}

export function getSfcIrCacheStats(): { size: number; hits: number; misses: number } {
  return { size: sfcIrCache.size, hits: cacheHits, misses: cacheMisses };
}
