export type MobileStudioSurface = 'chat' | 'artboard' | 'live';

export const DEFAULT_MOBILE_STUDIO_SURFACE: MobileStudioSurface = 'chat';

export interface MobileStudioVisibility {
  showChat: boolean;
  showArtboard: boolean;
  showLive: boolean;
}

/**
 * Enforces a single focused surface at a time on mobile screens so users are
 * never overwhelmed by stacked panels or overlapping drawers.
 */
export function resolveMobileStudioVisibility(
  surface: MobileStudioSurface,
): MobileStudioVisibility {
  return {
    showChat: surface === 'chat',
    showArtboard: surface === 'artboard',
    showLive: surface === 'live',
  };
}
