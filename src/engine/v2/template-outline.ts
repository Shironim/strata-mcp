import { getDefaultPluginRegistry } from '../../contracts/plugin-registry';
import type { SfcTemplateAnalysis } from '../../contracts/plugin-types';
import { computeJsxBlockMetrics } from '../sfc-metrics';

export { computeJsxBlockMetrics };
export type { SfcTemplateAnalysis, TemplateOutlineItem, TemplateOutlineKind } from '../../contracts/plugin-types';

/**
 * Multi-framework block metrics (`script`, `scriptSetup`, `template`, `style`)
 * and structural template/JSX outline across Vue, Nuxt, React, Next.js, Svelte, and Astro.
 */
export function extractSfcTemplateAnalysis(
  rawContent: string,
  filePath: string
): SfcTemplateAnalysis {
  const plugin = getDefaultPluginRegistry().resolveForFile(filePath);
  const extracted = plugin?.extractTemplateOutline?.(rawContent, filePath);
  if (extracted) {
    return extracted;
  }

  const totalLines = rawContent.length === 0 ? 0 : rawContent.split('\n').length;
  return {
    blockMetrics: {
      totalLines,
      scriptLines: totalLines,
      scriptSetupLines: 0,
      templateLines: 0,
      styleLines: 0,
    },
    templateOutline: [],
  };
}
