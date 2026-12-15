import { isOverlayRootComponent } from '../engine/compound-family';
import type { TemplateOutlineKind } from './types';

export function classifyTagLandmark(
  tag: string,
  lineCount: number,
  depth: number,
  hasStructuralDirective: boolean
): TemplateOutlineKind | null {
  if (isOverlayRootComponent(tag)) {
    return 'overlay';
  }
  if (tag === 'Tabs' || tag === 'TabsContent' || tag === 'TabPanel') {
    return 'tabs';
  }
  if (hasStructuralDirective && (lineCount >= 15 || (depth <= 3 && lineCount >= 8))) {
    return 'conditional';
  }
  if (tag === 'form' && lineCount >= 20) {
    return 'form';
  }
  if ((tag === 'Table' || tag === 'table') && lineCount >= 25) {
    return 'table';
  }
  if (
    (tag === 'section' || tag === 'Card' || tag === 'aside' || tag === 'header' || tag === 'footer') &&
    depth <= 3 &&
    lineCount >= 25
  ) {
    return 'section';
  }
  return null;
}
