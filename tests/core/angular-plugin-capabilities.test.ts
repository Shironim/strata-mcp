import { describe, expect, it } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaultPluginRegistry } from '../../src/plugins/registry';
import { matchesSupportedExtension } from '../../src/contracts/plugin-registry';
import { scanPackageRouteManifest } from '../../src/engine/v2/sync/package-routes';
import { discoverWorkspacePackages } from '../../src/engine/workspace-packages';

describe('Angular plugin capabilities and route extraction', () => {
  it('registers angularPlugin before reactPlugin with explicit capabilities', () => {
    const plugin = defaultPluginRegistry.getById('angular');
    expect(plugin).toBeDefined();
    expect(plugin?.capabilities).toEqual({
      routes: 'partial',
      component: 'partial',
      httpFlows: 'partial',
    });

    const resolved = defaultPluginRegistry.resolveForFile('frontend/src/app/navbar/navbar.component.ts');
    expect(resolved?.id).toBe('angular');

    const resolvedHtml = defaultPluginRegistry.resolveForFile('frontend/src/app/navbar/navbar.component.html');
    expect(resolvedHtml?.id).toBe('angular');

    const doc = plugin!.projectToVirtualTs('navbar.component.ts', '@Component({}) class Nav {}', 'h1');
    const facts = plugin!.extractTier1Facts(doc, '@Component({}) class Nav {}');
    expect(facts.framework).toBe('angular');
    expect(facts.componentUsages).toEqual([]);
    expect(facts.omissions[0]?.code).toBe('UNPROJECTED_EXPRESSION');
  });

  it('resolves plugins by router identifier via registry SSOT', () => {
    expect(defaultPluginRegistry.getByRouter('nuxt')?.id).toBe('vue');
    expect(defaultPluginRegistry.getByRouter('vue-router')?.id).toBe('vue');
    expect(defaultPluginRegistry.getByRouter('next-app')?.id).toBe('react');
    expect(defaultPluginRegistry.getByRouter('next-pages')?.id).toBe('react');
    expect(defaultPluginRegistry.getByRouter('react-router')?.id).toBe('react');
    expect(defaultPluginRegistry.getByRouter('sveltekit')?.id).toBe('svelte');
    expect(defaultPluginRegistry.getByRouter('astro')?.id).toBe('astro');
    expect(defaultPluginRegistry.getByRouter('angular-router')?.id).toBe('angular');
  });

  it('extracts static and nested angular-router routes via scanPackageRouteManifest', async () => {
    const root = mkdtempSync(join(tmpdir(), 'strata-angular-routes-'));
    try {
      mkdirSync(join(root, 'src', 'app'), { recursive: true });
      writeFileSync(
        join(root, 'src', 'app', 'app.routes.ts'),
        `
        export const routes: Routes = [
          { path: '', redirectTo: 'home', pathMatch: 'full' },
          { path: 'home', component: HomeComponent },
          {
            path: 'users/:id',
            loadComponent: () => import('./user.component').then((m) => m.UserComponent),
            children: [
              { path: 'settings', component: UserSettingsComponent },
            ],
          },
        ];
        `,
      );
      writeFileSync(
        join(root, 'src', 'app', 'app.routes.spec.ts'),
        `export const routes: Routes = [{ path: 'ignored', component: IgnoredComponent }];`,
      );

      const manifest = await scanPackageRouteManifest(
        {
          packageKey: '.',
          rootPath: root,
          relativePath: '.',
          name: 'angular-test',
          framework: 'angular',
          router: 'angular-router',
          sourceDir: 'src',
        },
        ['src/app/app.routes.ts', 'src/app/app.routes.spec.ts'],
      );

      expect(manifest.framework).toBe('angular-router');
      expect(manifest.routes.map((r) => r.path)).toEqual([
        '/home',
        '/users/:id',
        '/users/:id/settings',
      ]);
      expect(manifest.routes[1]?.params.map((p) => p.name)).toEqual(['id']);
      expect(manifest.routes[0]?.filePath).toBe(join(root, 'src', 'app', 'app.routes.ts'));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('discovers nested frontend/ Angular subproject from monolith root', () => {
    const root = mkdtempSync(join(tmpdir(), 'strata-angular-monolith-'));
    try {
      writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'monolith-root' }));
      mkdirSync(join(root, 'frontend', 'src', 'app'), { recursive: true });
      writeFileSync(join(root, 'frontend', 'angular.json'), JSON.stringify({ version: 1 }));
      writeFileSync(
        join(root, 'frontend', 'package.json'),
        JSON.stringify({
          name: 'frontend',
          dependencies: { '@angular/core': '^20.0.0', '@angular/router': '^20.0.0' },
        }),
      );

      const pkgs = discoverWorkspacePackages(root);
      expect(pkgs.map((p) => ({ key: p.packageKey, fw: p.framework, router: p.router }))).toEqual([
        { key: 'frontend', fw: 'angular', router: 'angular-router' },
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('extracts custom element usages, bindings, events, and ng-content slots from Angular templates', () => {
    const plugin = defaultPluginRegistry.getById('angular')!;
    const html = `
      <!-- <ignored-comment></ignored-comment> -->
      <app-mat-search-bar [value]="query" (onEnter)="search(query)"></app-mat-search-bar>
      <ng-content select="[header]"></ng-content>
      <ng-content></ng-content>
    `;
    const htmlDoc = plugin.projectToVirtualTs('navbar.component.html', html, 'h2');
    const htmlFacts = plugin.extractTier1Facts(htmlDoc, html);
    expect(htmlFacts.componentUsages.map((u) => u.tagName)).toEqual(['app-mat-search-bar']);
    expect(htmlFacts.componentUsages[0]?.normalizedName).toBe('AppMatSearchBar');
    expect(htmlFacts.componentUsages[0]?.props.map((p) => p.name)).toEqual(['value']);
    expect(htmlFacts.componentUsages[0]?.events.map((e) => e.name)).toEqual(['onEnter']);
    expect(htmlFacts.slots).toEqual(['[header]', 'default']);

    const inlineTs = `
      @Component({
        selector: 'app-inline',
        template: '<app-badge [label]="title"></app-badge>',
      })
      export class InlineComponent {}
    `;
    const tsDoc = plugin.projectToVirtualTs('inline.component.ts', inlineTs, 'h3');
    const tsFacts = plugin.extractTier1Facts(tsDoc, inlineTs);
    expect(tsFacts.componentUsages.map((u) => u.normalizedName)).toEqual(['AppBadge']);
    expect(tsFacts.omissions).toEqual([]);
  });

  it('matches multi-suffix .component.html without matching plain .html', () => {
    const exts = defaultPluginRegistry.supportedExtensions();
    expect(matchesSupportedExtension('frontend/src/app/navbar/navbar.component.html', exts)).toBe(true);
    expect(matchesSupportedExtension('frontend/src/app/navbar/navbar.component.ts', exts)).toBe(true);
    expect(matchesSupportedExtension('frontend/src/index.html', exts)).toBe(false);
    expect(matchesSupportedExtension('src/App.vue', exts)).toBe(true);
  });
});
