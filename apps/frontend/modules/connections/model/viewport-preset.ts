export type ViewportPreset = 'mobile' | 'desktop';

export interface ViewportConfig {
  preset: ViewportPreset;
  width: number;
  height: number;
}

export const VIEWPORT_PRESETS: Record<ViewportPreset, ViewportConfig> = {
  mobile: { preset: 'mobile', width: 430, height: 780 },
  desktop: { preset: 'desktop', width: 1366, height: 850 },
};

/**
 * Automatically selects a phone-proportioned viewport below 768px and a desktop
 * viewport at or above 768px, unless the user explicitly overrides the preset.
 */
export function resolveViewportPreset(
  windowWidth: number,
  override?: ViewportPreset | null,
): ViewportConfig {
  if (override === 'mobile' || override === 'desktop') {
    return VIEWPORT_PRESETS[override];
  }
  return windowWidth < 768 ? VIEWPORT_PRESETS.mobile : VIEWPORT_PRESETS.desktop;
}
