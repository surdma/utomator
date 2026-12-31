import { describe, expect, test } from 'vitest';
import {
  type ConnectedSocialAccount,
  connectSocialPlatform,
  disconnectSocialPlatform,
  resolveOnboardingStage,
} from '../../src/domain/social-accounts.js';

describe('social-accounts domain rules', () => {
  test('resolveOnboardingStage progresses strictly through Google auth -> Google browser -> social -> ready', () => {
    expect(
      resolveOnboardingStage({
        authenticated: false,
        googleBrowserSignedIn: false,
        connectedPlatforms: [],
      }),
    ).toBe('google-auth');

    expect(
      resolveOnboardingStage({
        authenticated: true,
        googleBrowserSignedIn: false,
        connectedPlatforms: [],
      }),
    ).toBe('google-browser-signin');

    expect(
      resolveOnboardingStage({
        authenticated: true,
        googleBrowserSignedIn: true,
        connectedPlatforms: [],
      }),
    ).toBe('social-connect');

    expect(
      resolveOnboardingStage({
        authenticated: true,
        googleBrowserSignedIn: true,
        connectedPlatforms: ['linkedin'],
      }),
    ).toBe('ready');
  });

  test('resolveOnboardingStage skips Stage 2 when googleBrowserDeferred is true', () => {
    expect(
      resolveOnboardingStage({
        authenticated: true,
        googleBrowserSignedIn: false,
        googleBrowserDeferred: true,
        connectedPlatforms: [],
      }),
    ).toBe('social-connect');

    expect(
      resolveOnboardingStage({
        authenticated: true,
        googleBrowserSignedIn: false,
        googleBrowserDeferred: true,
        connectedPlatforms: ['linkedin'],
      }),
    ).toBe('ready');
  });

  test('connectSocialPlatform allows 1 account per platform and rejects a second without logout', () => {
    const li: ConnectedSocialAccount = {
      platform: 'linkedin',
      connectedAt: '2026-12-30T09:00:00.000Z',
      verifiedByCookie: true,
    };
    const x: ConnectedSocialAccount = {
      platform: 'x',
      connectedAt: '2026-12-30T09:01:00.000Z',
      verifiedByCookie: true,
    };
    const ig: ConnectedSocialAccount = {
      platform: 'instagram',
      connectedAt: '2026-12-30T09:02:00.000Z',
      verifiedByCookie: true,
    };

    const withLi = connectSocialPlatform([], li);
    const withLiX = connectSocialPlatform(withLi, x);
    const withAll = connectSocialPlatform(withLiX, ig);
    expect(withAll.map((a) => a.platform)).toEqual(['linkedin', 'x', 'instagram']);

    expect(() =>
      connectSocialPlatform(withAll, {
        platform: 'linkedin',
        connectedAt: '2026-12-30T09:05:00.000Z',
        verifiedByCookie: true,
      }),
    ).toThrow(/PLATFORM_ALREADY_CONNECTED/);

    // Same-account idempotent re-confirm allowed only when explicitly requested
    const reconfirmed = connectSocialPlatform(
      withAll,
      { platform: 'linkedin', connectedAt: '2026-12-30T09:06:00.000Z', verifiedByCookie: true },
      { allowIdempotentReconfirm: true },
    );
    expect(reconfirmed).toHaveLength(3);
  });

  test('disconnectSocialPlatform removes only that platform so a new account can connect', () => {
    const initial: ConnectedSocialAccount[] = [
      { platform: 'linkedin', connectedAt: '2026-12-30T09:00:00.000Z', verifiedByCookie: true },
      { platform: 'x', connectedAt: '2026-12-30T09:01:00.000Z', verifiedByCookie: true },
    ];
    const afterLogout = disconnectSocialPlatform(initial, 'linkedin');
    expect(afterLogout.map((a) => a.platform)).toEqual(['x']);

    const reconnected = connectSocialPlatform(afterLogout, {
      platform: 'linkedin',
      connectedAt: '2026-12-30T09:10:00.000Z',
      verifiedByCookie: true,
    });
    expect(reconnected.map((a) => a.platform)).toEqual(['x', 'linkedin']);
  });
});
