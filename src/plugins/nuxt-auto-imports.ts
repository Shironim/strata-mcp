import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

export interface NuxtAutoImportEntry {
  /** Normalized absolute path to the target file on disk (may omit extension for imports.d.ts). */
  absPath: string;
  /** Optional named export (e.g. 'useAuth' or 'default'). */
  exportedName?: string;
}

export interface PackageAutoImportDiagnostic {
  code: string;
  message: string;
  filePath?: string;
}

export interface PackageAutoImportResult {
  components: Map<string, string>;
  imports: Map<string, NuxtAutoImportEntry>;
  diagnostics: PackageAutoImportDiagnostic[];
}

function normalizeAbsPath(p: string): string {
  return p.replace(/\\/g, '/').replace(/\/+$/, '');
}

/**
 * Parses `.nuxt/components.d.ts` into a map of component name -> normalized absolute file path.
 */
export function parseNuxtComponentsDts(content: string, nuxtDir: string): Map<string, string> {
  const result = new Map<string, string>();
  const pattern =
    /(?:export\s+const\s+|['"]?)([A-Za-z_$][A-Za-z0-9_$-]*)['"]?\s*:\s*typeof\s+import\(\s*['"]([^'"]+)['"]\s*\)/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(content)) !== null) {
    const compName = match[1]!;
    const rawImport = match[2]!;
    if (!rawImport.startsWith('.')) continue;
    const absPath = normalizeAbsPath(resolve(nuxtDir, rawImport));
    result.set(compName, absPath);
  }
  return result;
}

/**
 * Parses `.nuxt/imports.d.ts` into a map of auto-imported identifier -> target path & export name.
 */
export function parseNuxtImportsDts(content: string, nuxtDir: string): Map<string, NuxtAutoImportEntry> {
  const result = new Map<string, NuxtAutoImportEntry>();
  const pattern =
    /\bconst\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*:\s*typeof\s+import\(\s*['"]([^'"]+)['"]\s*\)(?:\s*\[\s*['"]([^'"]+)['"]\s*\])?/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(content)) !== null) {
    const localName = match[1]!;
    const rawImport = match[2]!;
    const exportedName = match[3];
    if (!rawImport.startsWith('.')) continue;
    const absPath = normalizeAbsPath(resolve(nuxtDir, rawImport));
    result.set(localName, {
      absPath,
      ...(exportedName ? { exportedName } : {}),
    });
  }
  return result;
}

export function loadPackageNuxtAutoImports(packageRoot: string): PackageAutoImportResult {
  const nuxtDir = join(packageRoot, '.nuxt');
  const components = new Map<string, string>();
  const imports = new Map<string, NuxtAutoImportEntry>();
  const diagnostics: PackageAutoImportDiagnostic[] = [];

  const compDtsPath = join(nuxtDir, 'components.d.ts');
  if (existsSync(compDtsPath)) {
    try {
      const parsed = parseNuxtComponentsDts(readFileSync(compDtsPath, 'utf8'), nuxtDir);
      for (const [k, v] of parsed) components.set(k, v);
    } catch (err) {
      diagnostics.push({
        code: 'NUXT_AUTOIMPORT_READ_FAILED',
        message: `Failed to read ${compDtsPath}: ${err instanceof Error ? err.message : String(err)}`,
        filePath: compDtsPath,
      });
    }
  }

  const importsDtsPath = join(nuxtDir, 'imports.d.ts');
  if (existsSync(importsDtsPath)) {
    try {
      const parsed = parseNuxtImportsDts(readFileSync(importsDtsPath, 'utf8'), nuxtDir);
      for (const [k, v] of parsed) imports.set(k, v);
    } catch (err) {
      diagnostics.push({
        code: 'NUXT_AUTOIMPORT_READ_FAILED',
        message: `Failed to read ${importsDtsPath}: ${err instanceof Error ? err.message : String(err)}`,
        filePath: importsDtsPath,
      });
    }
  }

  return { components, imports, diagnostics };
}
