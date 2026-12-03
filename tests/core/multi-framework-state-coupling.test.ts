import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  defaultWarmDbPool,
  mapWorkspace,
  queryGraph,
} from '../../src/engine/v2';

const tempDirs: string[] = [];

function createTempWorkspace(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFile(root: string, relPath: string, content: string): string {
  const full = join(root, relPath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, 'utf8');
  return full;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    defaultWarmDbPool.close(dir);
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Multi-Framework Authoritative State Coupling & StateFlow', () => {
  test('Vue/Nuxt Pinia: distinguishes mutating actions, storeToRefs, $patch, v-model from pure getters and demotes on incremental edit', async () => {
    const root = createTempWorkspace('strata-state-pinia-');
    writeFile(
      root,
      'package.json',
      JSON.stringify({
        name: 'pinia-app',
        dependencies: { nuxt: '^3.14.0', vue: '^3.5.0', pinia: '^2.2.0' },
      })
    );

    writeFile(
      root,
      'stores/cart.ts',
      `import { defineStore } from 'pinia';

export const useCartStore = defineStore('cart', {
  state: () => ({
    items: [] as string[],
    discount: 0,
    note: '',
  }),
  getters: {
    itemCount: (state) => state.items.length,
  },
  actions: {
    addItem(item: string) {
      this.items.push(item);
    },
    hasItem(item: string) {
      return this.items.includes(item);
    },
  },
});
`
    );

    // 3 genuine writers via different Pinia mutation patterns
    writeFile(
      root,
      'components/CartWriterAction.vue',
      `<script setup lang="ts">
import { useCartStore } from '../stores/cart';
const cart = useCartStore();
function onAdd() {
  cart.addItem('sku-1');
}
</script>
<template><button @click="onAdd">Add</button></template>
`
    );
    writeFile(
      root,
      'components/CartWriterRefs.vue',
      `<script setup lang="ts">
import { storeToRefs } from 'pinia';
import { useCartStore } from '../stores/cart';
const { items } = storeToRefs(useCartStore());
function clearItems() {
  items.value = [];
}
</script>
<template><button @click="clearItems">Clear</button></template>
`
    );
    writeFile(
      root,
      'components/CartWriterPatchModel.vue',
      `<script setup lang="ts">
const cart = useCartStore();
function applyPromo() {
  cart.$patch({ discount: 15 });
}
</script>
<template>
  <button @click="applyPromo">Promo</button>
</template>
`
    );
    writeFile(
      root,
      'components/CartWriterVModelOnly.vue',
      `<script setup lang="ts">
import { useCartStore } from '../stores/cart';
const cart = useCartStore();
</script>
<template>
  <input v-model="cart.note" />
</template>
`
    );

    // 4 pure readers calling hasItem() (pure action without mutation) or reading getters
    for (let i = 1; i <= 4; i++) {
      writeFile(
        root,
        `components/CartReader${i}.vue`,
        `<script setup lang="ts">
import { useCartStore } from '../stores/cart';
const cart = useCartStore();
const hasFirst = cart.hasItem('sku-1');
</script>
<template><div>{{ hasFirst }} - {{ cart.itemCount }}</div></template>
`
      );
    }

    const health1 = await mapWorkspace({ workspaceRoot: root, view: 'health' });
    const hotspots1 = health1.data.health?.stateCouplingHotspots ?? [];
    const cartHotspot = hotspots1.find((h) => h.stateName === 'useCartStore');
    expect(cartHotspot).toBeDefined();
    expect(cartHotspot!.severity).toBe('medium');
    expect(cartHotspot!.writerFileCount).toBe(4);
    expect(cartHotspot!.sampleWriters.sort()).toEqual([
      'components/CartWriterAction.vue',
      'components/CartWriterPatchModel.vue',
      'components/CartWriterRefs.vue',
      'components/CartWriterVModelOnly.vue',
    ]);

    // stateFlow resolves both 'useCartStore' and storeId alias 'cart'
    const flowById = await queryGraph({
      workspaceRoot: root,
      query: 'stateFlow',
      target: { symbol: 'cart' },
    });
    expect(flowById.data.targetSummary).toBe('state:cart -> key:useCartStore');
    const writeFiles = new Set(
      (flowById.data.items ?? []).filter((i) => i.isWriteAccess).map((i) => i.relPath)
    );
    expect([...writeFiles].sort()).toEqual([
      'components/CartWriterAction.vue',
      'components/CartWriterPatchModel.vue',
      'components/CartWriterRefs.vue',
      'components/CartWriterVModelOnly.vue',
    ]);
    // Pure reader calling hasItem() must NOT be marked as write
    expect(
      (flowById.data.items ?? []).some(
        (i) => i.relPath === 'components/CartReader1.vue' && i.isWriteAccess
      )
    ).toBe(false);

    // Incremental store edit: make addItem pure read-only -> CartWriterAction.vue must demote to reads_state
    writeFile(
      root,
      'stores/cart.ts',
      `import { defineStore } from 'pinia';

export const useCartStore = defineStore('cart', {
  state: () => ({
    items: [] as string[],
    discount: 0,
    note: '',
  }),
  getters: {
    itemCount: (state) => state.items.length,
  },
  actions: {
    addItem(item: string) {
      return [...this.items, item];
    },
    hasItem(item: string) {
      return this.items.includes(item);
    },
  },
});
`
    );

    const health2 = await mapWorkspace({ workspaceRoot: root, view: 'health' });
    const cartHotspot2 = (health2.data.health?.stateCouplingHotspots ?? []).find(
      (h) => h.stateName === 'useCartStore'
    );
    // Now 3 writers remain (Refs + PatchModel + VModelOnly)
    expect(cartHotspot2).toBeDefined();
    expect(cartHotspot2!.writerFileCount).toBe(3);
    expect(cartHotspot2!.sampleWriters).not.toContain('components/CartWriterAction.vue');
  });

  test('Vue module-level exported ref()/reactive() singletons flag multi-file mutations while ignoring plain config objects', async () => {
    const root = createTempWorkspace('strata-state-vue-singleton-');
    writeFile(
      root,
      'package.json',
      JSON.stringify({ name: 'vue-singleton-app', dependencies: { vue: '^3.5.0' } })
    );
    writeFile(
      root,
      'src/state/globals.ts',
      `import { ref, reactive } from 'vue';
export const globalCounter = ref(0);
export const globalUi = reactive({ sidebarOpen: false });
export const plainConfig = { retries: 3 };
`
    );

    for (let i = 1; i <= 3; i++) {
      writeFile(
        root,
        `src/components/Panel${i}.vue`,
        `<script setup lang="ts">
import { globalCounter, globalUi, plainConfig } from '../state/globals';
function bump() {
  globalCounter.value++;
  globalUi.sidebarOpen = true;
  plainConfig.retries = ${i};
}
</script>
<template><button @click="bump">{{ globalCounter }}</button></template>
`
      );
    }

    const health = await mapWorkspace({ workspaceRoot: root, view: 'health' });
    const hotspots = health.data.health?.stateCouplingHotspots ?? [];
    expect(hotspots.find((h) => h.stateName === 'globalCounter')?.writerFileCount).toBe(3);
    expect(hotspots.find((h) => h.stateName === 'globalUi')?.writerFileCount).toBe(3);
    // Non-reactive exported object candidate must be pruned by graph-linker
    expect(hotspots.some((h) => h.stateName === 'plainConfig')).toBe(false);
  });

  test('React/Next.js: tracks Zustand mutating actions & setState, React Context setters, and excludes <Provider> from write counts', async () => {
    const root = createTempWorkspace('strata-state-react-');
    writeFile(
      root,
      'package.json',
      JSON.stringify({
        name: 'react-state-app',
        dependencies: { next: '^15.0.0', react: '^19.0.0', zustand: '^5.0.0' },
      })
    );

    // 1. Zustand curried TS store
    writeFile(
      root,
      'src/stores/useBoardStore.ts',
      `import { create } from 'zustand';

interface BoardState {
  cards: string[];
  addCard: (title: string) => void;
  getCardCount: () => number;
}

export const useBoardStore = create<BoardState>()((set, get) => ({
  cards: [],
  addCard: (title) => set((state) => ({ cards: [...state.cards, title] })),
  getCardCount: () => get().cards.length,
}));
`
    );

    writeFile(
      root,
      'src/components/BoardSelectorWriter.tsx',
      `import { useBoardStore } from '../stores/useBoardStore';
export function BoardSelectorWriter() {
  const addCard = useBoardStore((s) => s.addCard);
  return <button onClick={() => addCard('task-1')}>Add</button>;
}
`
    );
    writeFile(
      root,
      'src/components/BoardInstanceWriter.tsx',
      `import { useBoardStore } from '../stores/useBoardStore';
export function BoardInstanceWriter() {
  const board = useBoardStore();
  return <button onClick={() => board.addCard('task-2')}>Add</button>;
}
`
    );
    writeFile(
      root,
      'src/components/BoardSetStateWriter.tsx',
      `import { useBoardStore } from '../stores/useBoardStore';
export function BoardSetStateWriter() {
  return <button onClick={() => useBoardStore.setState({ cards: [] })}>Reset</button>;
}
`
    );
    writeFile(
      root,
      'src/components/BoardGetterReader.tsx',
      `import { useBoardStore } from '../stores/useBoardStore';
export function BoardGetterReader() {
  const board = useBoardStore();
  return <span>{board.getCardCount()}</span>;
}
`
    );

    // 2. React Context: 3 separate <Provider> wrappers must NOT trigger hotspot,
    //    while 3 components calling setTheme/dispatch from useContext MUST trigger hotspot.
    writeFile(
      root,
      'src/context/ThemeContext.tsx',
      `import { createContext } from 'react';
export const ThemeContext = createContext<{ theme: string; setTheme: (t: string) => void }>({
  theme: 'light',
  setTheme: () => {},
});
export const LocaleContext = createContext('en');
`
    );
    for (let i = 1; i <= 3; i++) {
      writeFile(
        root,
        `src/pages/LocalePage${i}.tsx`,
        `import { LocaleContext } from '../context/ThemeContext';
export function LocalePage${i}() {
  return <LocaleContext.Provider value="id"><div>Page {${i}}</div></LocaleContext.Provider>;
}
`
      );
      writeFile(
        root,
        `src/components/ThemeButton${i}.tsx`,
        `import { useContext } from 'react';
import { ThemeContext } from '../context/ThemeContext';
export function ThemeButton${i}() {
  const { setTheme } = useContext(ThemeContext);
  return <button onClick={() => setTheme('dark')}>Dark</button>;
}
`
      );
    }

    const health = await mapWorkspace({ workspaceRoot: root, view: 'health' });
    const hotspots = health.data.health?.stateCouplingHotspots ?? [];

    const boardHotspot = hotspots.find((h) => h.stateName === 'useBoardStore');
    expect(boardHotspot).toBeDefined();
    expect(boardHotspot!.writerFileCount).toBe(3);
    expect(boardHotspot!.sampleWriters).not.toContain('src/components/BoardGetterReader.tsx');

    const themeHotspot = hotspots.find((h) => h.stateName === 'ThemeContext');
    expect(themeHotspot).toBeDefined();
    expect(themeHotspot!.writerFileCount).toBe(3);

    // LocaleContext only has <Provider> DI wrappers and 0 writes_state -> must NOT be flagged
    expect(hotspots.some((h) => h.stateName === 'LocaleContext')).toBe(false);
  });

  test('Svelte, Astro & External Store Conservative Guard: handles writable/$store/nanostores and keeps unindexed external store methods as reads_state', async () => {
    const root = createTempWorkspace('strata-state-svelte-astro-');
    writeFile(
      root,
      'package.json',
      JSON.stringify({
        name: 'multi-svelte-astro',
        dependencies: { svelte: '^5.0.0', astro: '^5.0.0', nanostores: '^0.11.0' },
      })
    );

    // 1. Svelte writable & readable stores
    writeFile(
      root,
      'src/stores/notifications.ts',
      `import { writable, readable } from 'svelte/store';
export const notifications = writable<string[]>([]);
export const readOnlyTheme = readable('light');
`
    );
    writeFile(
      root,
      'src/components/SvelteAssign.svelte',
      `<script lang="ts">
import { notifications, readOnlyTheme } from '../stores/notifications';
function clearAll() {
  $notifications = [];
}
</script>
<button on:click={clearAll}>{$readOnlyTheme}</button>
`
    );
    writeFile(
      root,
      'src/components/SvelteUpdate.svelte',
      `<script lang="ts">
import { notifications } from '../stores/notifications';
function pushOne() {
  notifications.update((list) => [...list, 'msg']);
}
</script>
<button on:click={pushOne}>Add</button>
`
    );
    writeFile(
      root,
      'src/components/SvelteBind.svelte',
      `<script lang="ts">
import { notifications } from '../stores/notifications';
</script>
<input bind:value={$notifications} />
`
    );

    // 2. Astro + Nanostores
    writeFile(
      root,
      'src/stores/astroCart.ts',
      `import { atom } from 'nanostores';
export const astroCart = atom<string[]>([]);
`
    );
    for (let i = 1; i <= 3; i++) {
      writeFile(
        root,
        `src/pages/shop-${i}.astro`,
        `---
import { astroCart } from '../stores/astroCart';
---
<div>Shop ${i}</div>
<script>
  import { astroCart } from '../stores/astroCart';
  astroCart.set(['item-${i}']);
</script>
`
      );
    }

    // 3. Conservative guard: external/unindexed store methods like ext.setFoo() must remain reads_state
    for (let i = 1; i <= 3; i++) {
      writeFile(
        root,
        `src/components/ExtConsumer${i}.ts`,
        `import { useExternalStore } from 'third-party-store';
export function runExt${i}() {
  const ext = useExternalStore();
  ext.setSomething('value');
  ext.updateSomething('value');
}
`
      );
    }

    const health = await mapWorkspace({ workspaceRoot: root, view: 'health' });
    const hotspots = health.data.health?.stateCouplingHotspots ?? [];

    expect(hotspots.find((h) => h.stateName === 'notifications')?.writerFileCount).toBe(3);
    expect(hotspots.some((h) => h.stateName === 'readOnlyTheme')).toBe(false);
    expect(hotspots.find((h) => h.stateName === 'astroCart')?.writerFileCount).toBe(3);
    expect(hotspots.some((h) => h.stateName === 'useExternalStore')).toBe(false);

    const extFlow = await queryGraph({
      workspaceRoot: root,
      query: 'stateFlow',
      target: { symbol: 'useExternalStore' },
    });
    expect((extFlow.data.items ?? []).length).toBeGreaterThanOrEqual(3);
    expect((extFlow.data.items ?? []).some((i) => i.isWriteAccess)).toBe(false);
  });
});
