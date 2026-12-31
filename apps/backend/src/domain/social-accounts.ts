/**
 * Pure domain rules for onboarding stages and strict 1-account-per-platform
 * social account connections (LinkedIn, X, Instagram).
 *
 * Strictly framework-free: no Fastify, Drizzle, Playwright, or filesystem imports.
 */

export const SOCIAL_PLATFORMS = ['linkedin', 'x', 'instagram'] as const;
export type SocialPlatform = (typeof SOCIAL_PLATFORMS)[number];

export type OnboardingStage =
  | 'google-auth'
  | 'google-browser-signin'
  | 'social-connect'
  | 'ready';

export interface ConnectedSocialAccount {
  platform: SocialPlatform;
  connectedAt: string;
  verifiedByCookie: boolean;
}

export function isSocialPlatform(raw: string): raw is SocialPlatform {
  return (SOCIAL_PLATFORMS as readonly string[]).includes(raw);
}

export function resolveOnboardingStage(input: {
  authenticated: boolean;
  googleBrowserSignedIn: boolean;
  googleBrowserDeferred?: boolean;
  connectedPlatforms: ReadonlyArray<string>;
}): OnboardingStage {
  if (!input.authenticated) return 'google-auth';
  if (!input.googleBrowserSignedIn && !input.googleBrowserDeferred) return 'google-browser-signin';
  if (input.connectedPlatforms.length === 0) return 'social-connect';
  return 'ready';
}

/**
 * Enforce at most one connected account per platform unless explicitly logged out first.
 */
export function connectSocialPlatform(
  existing: ReadonlyArray<ConnectedSocialAccount>,
  next: ConnectedSocialAccount,
  options: { allowIdempotentReconfirm?: boolean } = {},
): ConnectedSocialAccount[] {
  const already = existing.find((item) => item.platform === next.platform);
  if (already) {
    if (options.allowIdempotentReconfirm) {
      return existing.map((item) => (item.platform === next.platform ? next : item));
    }
    throw new Error(
      `PLATFORM_ALREADY_CONNECTED: Log out of ${next.platform} before connecting a different account.`,
    );
  }
  return [...existing, next];
}

export function disconnectSocialPlatform(
  existing: ReadonlyArray<ConnectedSocialAccount>,
  platform: SocialPlatform,
): ConnectedSocialAccount[] {
  return existing.filter((item) => item.platform !== platform);
}
