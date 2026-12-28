/**
 * Shared Lucide icon sizing and stroke defaults (Directive 2A Amendment 1).
 * Define size and stroke in one shared place instead of repeating per call site.
 */
export const UI_ICON_STROKE = 1.6 as const;

export const UI_ICON_SIZES = {
  menu: 17,
  small: 15,
  tile: 18,
} as const;

export type UiIconVariant = keyof typeof UI_ICON_SIZES;

export function uiIconProps(variant: UiIconVariant = 'small'): {
  size: number;
  strokeWidth: number;
} {
  return {
    size: UI_ICON_SIZES[variant],
    strokeWidth: UI_ICON_STROKE,
  };
}
