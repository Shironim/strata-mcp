import { defaultPluginRegistry } from '../../plugins';
import type { SfcTemplateAnalysis } from '../../plugins/types';
import { computeJsxBlockMetrics } from '../sfc-metrics';

export { computeJsxBlockMetrics };
export type { SfcTemplateAnalysis, TemplateOutlineItem, TemplateOutlineKind } from '../../plugins/types';

/**
 * Multi-framework block metrics (`script`, `scriptSetup`, `template`, `style`)
 * and structural template/JSX outline across Vue, Nuxt, React, Next.js, Svelte, and Astro.
 */
export function extractSfcTemplateAnalysis(
  rawContent: string,
  filePath: string
): SfcTemplateAnalysis {
  const plugin = defaultPluginRegistry.resolveForFile(filePath);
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
