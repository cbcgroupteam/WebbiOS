// Tracks open floating menus/listboxes so Esc inside a dialog only closes the menu, never the dialog.
let openPopoverCount = 0;

export function registerOpenPopover(): () => void {
  openPopoverCount += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    openPopoverCount = Math.max(0, openPopoverCount - 1);
  };
}

export function hasOpenPopover(): boolean {
  return openPopoverCount > 0;
}

export function normalizeTypeahead(value: string): string {
  return value
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .trim();
}
