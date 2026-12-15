const COMPOUND_SUBPART_SUFFIXES = [
  'ScrollDownButton',
  'ScrollUpButton',
  'Description',
  'Separator',
  'Viewport',
  'Content',
  'Trigger',
  'Overlay',
  'Caption',
  'Header',
  'Footer',
  'Portal',
  'Action',
  'Cancel',
  'Title',
  'Close',
  'Label',
  'Group',
  'Body',
  'Item',
  'List',
  'Head',
  'Cell',
  'Row',
] as const;

/**
 * Returns true when a rendered component name is a compound UI primitive sub-part
 * (e.g. `DialogContent`, `DialogHeader`, `SheetTrigger`, `TableRow`, `CardFooter`).
 */
export function isCompoundSubPart(name: string): boolean {
  for (const suffix of COMPOUND_SUBPART_SUFFIXES) {
    if (name.length > suffix.length && name.endsWith(suffix)) {
      const prefix = name.slice(0, -suffix.length);
      if (/^[A-Z][A-Za-z0-9]*$/.test(prefix)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Collapses compound UI sub-parts to their root family name (e.g. `DialogContent` -> `Dialog`,
 * `TableCell` -> `Table`) so UI fan-out metrics are not inflated by Radix/shadcn/Headless UI parts.
 */
export function collapseCompoundFamily(name: string): string {
  for (const suffix of COMPOUND_SUBPART_SUFFIXES) {
    if (name.length > suffix.length && name.endsWith(suffix)) {
      const prefix = name.slice(0, -suffix.length);
      if (/^[A-Z][A-Za-z0-9]*$/.test(prefix)) {
        return prefix;
      }
    }
  }
  return name;
}

const OVERLAY_ROOT_RE = /(?:Dialog|Modal|Sheet|Drawer)$/;

/**
 * Returns true when a rendered component represents an overlay/dialog root
 * rather than a compound sub-part like `DialogContent` or `SheetHeader`.
 */
export function isOverlayRootComponent(name: string): boolean {
  if (isCompoundSubPart(name)) return false;
  return OVERLAY_ROOT_RE.test(name);
}
