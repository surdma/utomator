import { describe, expect, test } from 'vitest';
import {
  DEFAULT_MOBILE_STUDIO_SURFACE,
  type MobileStudioSurface,
  resolveMobileStudioVisibility,
} from '../../modules/shell/model/mobile-studio-surface';

describe('mobile studio single-surface navigation', () => {
  test('defaults to chat-first on mobile screens', () => {
    expect(DEFAULT_MOBILE_STUDIO_SURFACE).toBe('chat');
  });

  test('shows strictly one component at a time for every surface', () => {
    expect(resolveMobileStudioVisibility('chat')).toEqual({
      showChat: true,
      showArtboard: false,
      showLive: false,
    });
    expect(resolveMobileStudioVisibility('artboard')).toEqual({
      showChat: false,
      showArtboard: true,
      showLive: false,
    });
    expect(resolveMobileStudioVisibility('live')).toEqual({
      showChat: false,
      showArtboard: false,
      showLive: true,
    });

    const surfaces: MobileStudioSurface[] = ['chat', 'artboard', 'live'];
    for (const surface of surfaces) {
      const vis = resolveMobileStudioVisibility(surface);
      const visibleCount = [vis.showChat, vis.showArtboard, vis.showLive].filter(Boolean).length;
      expect(visibleCount).toBe(1);
    }
  });
});
