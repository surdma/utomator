import { randomBytes } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import {
  checkMemoryPressure,
  nextModeAfterHitlResolve,
  nextModeAfterViewerDetach,
  selectEvictionCandidate,
  validateProfileKey,
} from '../../src/domain/browser-profile.js';
import { CredentialVault } from '../../src/infrastructure/browser/credential-vault.js';
import { detectHitlRequirement } from '../../src/infrastructure/browser/hitl-detector.js';
import {
  BrowserProfilePool,
  type ManagedBrowserHandle,
} from '../../src/infrastructure/browser/profile-pool.js';
import {
  choosePlatformInitialUrl,
  shouldRedirectLoginTab,
} from '../../src/infrastructure/browser/session.js';

function createFakeHandle(profileKey: string): ManagedBrowserHandle & {
  screencastStarts: number;
  screencastStops: number;
  closed: boolean;
  injected: Array<Record<string, string>>;
  inputs: unknown[];
} {
  let viewing = false;
  let currentUrl = 'https://example.com/app';
  const handle = {
    screencastStarts: 0,
    screencastStops: 0,
    closed: false,
    injected: [] as Array<Record<string, string>>,
    inputs: [] as unknown[],
    isViewing: () => viewing,
    async beginView() {
      if (!viewing) {
        viewing = true;
        handle.screencastStarts += 1;
      }
    },
    async endView() {
      if (viewing) {
        viewing = false;
        handle.screencastStops += 1;
      }
    },
    frame: () => (viewing ? `frame-${profileKey}-${handle.screencastStarts}` : undefined),
    currentUrl: () => currentUrl,
    async navigate(url: string) {
      currentUrl = url;
    },
    async relay(input: unknown) {
      handle.inputs.push(input);
    },
    async inspectPage() {
      return {
        url: currentUrl,
        title: 'App',
        bodyText: 'Dashboard ready',
        inputs: [],
      };
    },
    async fillForm(values: Record<string, string>) {
      handle.injected.push(values);
    },
    async close() {
      viewing = false;
      handle.closed = true;
    },
  };
  return handle;
}

describe('browser-profile domain policy', () => {
  test('validates safe profile keys and rejects traversal', () => {
    expect(validateProfileKey('user-001_linkedin')).toBe('user-001_linkedin');
    expect(() => validateProfileKey('../etc/passwd')).toThrow();
    expect(() => validateProfileKey('')).toThrow();
    expect(() => validateProfileKey('a'.repeat(120))).toThrow();
  });

  test('selectEvictionCandidate picks LRU idle headless profile and protects watching/hitl/pinned', () => {
    const candidate = selectEvictionCandidate([
      {
        profileKey: 'watching-user',
        mode: 'watching',
        pinnedByRun: false,
        lastActivityAt: 100,
      },
      {
        profileKey: 'hitl-user',
        mode: 'interactive-hitl',
        pinnedByRun: false,
        lastActivityAt: 50,
      },
      {
        profileKey: 'pinned-user',
        mode: 'headless',
        pinnedByRun: true,
        lastActivityAt: 10,
      },
      {
        profileKey: 'idle-newer',
        mode: 'headless',
        pinnedByRun: false,
        lastActivityAt: 500,
      },
      {
        profileKey: 'idle-oldest',
        mode: 'headless',
        pinnedByRun: false,
        lastActivityAt: 200,
      },
    ]);
    expect(candidate).toBe('idle-oldest');
  });

  test('selectEvictionCandidate returns null when every active profile is protected', () => {
    expect(
      selectEvictionCandidate([
        { profileKey: 'a', mode: 'watching', pinnedByRun: false, lastActivityAt: 10 },
        { profileKey: 'b', mode: 'interactive-hitl', pinnedByRun: true, lastActivityAt: 20 },
      ]),
    ).toBeNull();
  });

  test('checkMemoryPressure detects RSS and system free memory limits', () => {
    expect(
      checkMemoryPressure(
        { rssMb: 900, freeMemRatio: 0.4 },
        { maxRssMb: 800, minFreeMemRatio: 0.1 },
      ),
    ).toEqual({ underPressure: true, reason: 'rss-limit' });
    expect(
      checkMemoryPressure(
        { rssMb: 300, freeMemRatio: 0.05 },
        { maxRssMb: 800, minFreeMemRatio: 0.1 },
      ),
    ).toEqual({ underPressure: true, reason: 'system-memory-low' });
    expect(
      checkMemoryPressure(
        { rssMb: 300, freeMemRatio: 0.4 },
        { maxRssMb: 800, minFreeMemRatio: 0.1 },
      ),
    ).toEqual({ underPressure: false });
  });

  test('mode transitions preserve HITL and active viewers cleanly', () => {
    expect(nextModeAfterViewerDetach(0, false)).toBe('headless');
    expect(nextModeAfterViewerDetach(1, false)).toBe('watching');
    expect(nextModeAfterViewerDetach(0, true)).toBe('interactive-hitl');
    expect(nextModeAfterHitlResolve(0)).toBe('headless');
    expect(nextModeAfterHitlResolve(2)).toBe('watching');
  });
});

describe('HITL page detector', () => {
  test('detects auth wall with email and password fields', () => {
    const result = detectHitlRequirement({
      url: 'https://www.linkedin.com/login',
      title: 'LinkedIn Login, Sign in',
      bodyText: 'Sign in to stay updated on your professional world',
      inputs: [
        { name: 'session_key', type: 'email', label: 'Email or phone' },
        { name: 'session_password', type: 'password', label: 'Password' },
      ],
    });
    expect(result.needed).toBe(true);
    expect(result.reason).toBe('auth-wall');
    expect(result.suggestedFields.map((f) => f.kind)).toEqual(['email', 'password']);
  });

  test('detects 2FA / OTP challenge', () => {
    const result = detectHitlRequirement({
      url: 'https://www.linkedin.com/checkpoint/challenge/verify',
      title: 'Two-step verification',
      bodyText: 'Enter the 6-digit verification code from your authenticator app',
      inputs: [{ name: 'pin', type: 'text', label: 'Verification code' }],
    });
    expect(result.needed).toBe(true);
    expect(result.reason).toBe('two-factor');
    expect(result.suggestedFields[0]?.kind).toBe('otp');
  });

  test('detects CAPTCHA gate without bypassing it', () => {
    const result = detectHitlRequirement({
      url: 'https://example.com/security-check',
      title: 'Security verification',
      bodyText: 'Please verify you are human by completing the CAPTCHA',
      inputs: [],
    });
    expect(result.needed).toBe(true);
    expect(result.reason).toBe('captcha');
  });

  test('returns needed=false for normal authenticated page', () => {
    const result = detectHitlRequirement({
      url: 'https://www.linkedin.com/feed/',
      title: 'Feed | LinkedIn',
      bodyText: 'Start a post',
      inputs: [],
    });
    expect(result.needed).toBe(false);
  });
});

describe('CredentialVault', () => {
  test('encrypts per-owner, masks list output, and isolates across owners', async () => {
    const master = randomBytes(32);
    const vaultA = new CredentialVault({ ownerId: 'owner-a', masterKey: master });
    const vaultB = new CredentialVault({ ownerId: 'owner-b', masterKey: master });

    await vaultA.save({
      handle: 'linkedin-primary',
      profileKey: 'user-1-linkedin',
      label: 'LinkedIn Account',
      fields: { email: 'alice@example.com', password: 'super-secret-password' },
    });

    const list = await vaultA.list('user-1-linkedin');
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      handle: 'linkedin-primary',
      profileKey: 'user-1-linkedin',
      label: 'LinkedIn Account',
      fieldNames: ['email', 'password'],
    });
    expect(JSON.stringify(list)).not.toContain('super-secret-password');

    const decrypted = await vaultA.getDecrypted('linkedin-primary');
    expect(decrypted?.fields.password).toBe('super-secret-password');
    expect(await vaultB.getDecrypted('linkedin-primary')).toBeNull();

    await vaultA.remove('linkedin-primary');
    expect(await vaultA.list('user-1-linkedin')).toHaveLength(0);
  });
});

describe('BrowserProfilePool', () => {
  test('starts cold with 0 active contexts, launches headless with screencast OFF, and toggles screencast on demand', async () => {
    const handles = new Map<string, ReturnType<typeof createFakeHandle>>();
    const pool = new BrowserProfilePool({
      maxActiveProfiles: 3,
      idleTtlMs: 60_000,
      launchProfile: async (profileKey) => {
        const h = createFakeHandle(profileKey);
        handles.set(profileKey, h);
        return h;
      },
    });

    expect(pool.snapshot().activeCount).toBe(0);

    await pool.acquire('user-1');
    const h1 = handles.get('user-1')!;
    expect(pool.snapshot().activeCount).toBe(1);
    expect(h1.isViewing()).toBe(false);
    expect(h1.screencastStarts).toBe(0);

    // User activates view -> starts screencast
    await pool.attachViewer('user-1');
    expect(h1.isViewing()).toBe(true);
    expect(h1.screencastStarts).toBe(1);
    expect(pool.getFrame('user-1').mode).toBe('watching');
    expect(pool.getFrame('user-1').frame).toContain('frame-user-1');

    // User returns to headless -> stops screencast immediately
    await pool.detachViewer('user-1');
    expect(h1.isViewing()).toBe(false);
    expect(h1.screencastStops).toBe(1);
    expect(pool.getFrame('user-1').mode).toBe('headless');
    expect(pool.getFrame('user-1').frame).toBeUndefined();

    await pool.closeAll();
  });

  test('evicts LRU idle headless profiles when hitting maxActiveProfiles while protecting watching/HITL profiles', async () => {
    let now = 1000;
    const handles = new Map<string, ReturnType<typeof createFakeHandle>>();
    const pool = new BrowserProfilePool({
      maxActiveProfiles: 2,
      idleTtlMs: 60_000,
      now: () => now,
      launchProfile: async (profileKey) => {
        const h = createFakeHandle(profileKey);
        handles.set(profileKey, h);
        return h;
      },
    });

    await pool.acquire('user-1');
    now += 100;
    await pool.acquire('user-2');
    await pool.attachViewer('user-1'); // user-1 is watching (protected)
    now += 100;

    // Launching user-3 should evict user-2 (idle headless), NOT user-1 (watching)
    await pool.acquire('user-3');
    expect(handles.get('user-2')?.closed).toBe(true);
    expect(handles.get('user-1')?.closed).toBe(false);
    expect(pool.snapshot().evictions).toBe(1);

    // Now make user-3 HITL (both slots protected) -> user-4 must get capacity backpressure
    await pool.escalateHitl('user-3', {
      reason: 'two-factor',
      message: 'Enter OTP',
      fields: [{ name: 'otp', label: 'OTP Code', kind: 'otp', required: true }],
    });
    await expect(pool.acquire('user-4')).rejects.toThrow(/POOL_CAPACITY_REACHED/);

    await pool.closeAll();
  });

  test('HITL form submission injects into page, optionally saves to vault, and resumes headless', async () => {
    const handles = new Map<string, ReturnType<typeof createFakeHandle>>();
    const vault = new CredentialVault({ ownerId: 'local-owner', masterKey: randomBytes(32) });
    const pool = new BrowserProfilePool({
      maxActiveProfiles: 4,
      vault,
      launchProfile: async (profileKey) => {
        const h = createFakeHandle(profileKey);
        handles.set(profileKey, h);
        return h;
      },
    });

    await pool.acquire('user-auth');
    await pool.escalateHitl('user-auth', {
      reason: 'auth-wall',
      message: 'Sign in required',
      fields: [
        { name: 'email', label: 'Email', kind: 'email', required: true },
        { name: 'password', label: 'Password', kind: 'password', required: true },
      ],
    });
    expect(handles.get('user-auth')?.isViewing()).toBe(true);
    expect(pool.getFrame('user-auth').pendingForm?.fields).toHaveLength(2);

    const result = await pool.submitForm('user-auth', {
      values: { email: 'ops@example.com', password: 'pw-123' },
      saveToVault: { handle: 'ops-login', label: 'Ops Login' },
    });

    expect(result.mode).toBe('headless');
    expect(handles.get('user-auth')?.injected).toEqual([
      { email: 'ops@example.com', password: 'pw-123' },
    ]);
    expect(handles.get('user-auth')?.isViewing()).toBe(false);
    expect(await vault.list('user-auth')).toHaveLength(1);

    await pool.closeAll();
  });

  test('idle TTL reaper reclaims idle headless profiles automatically', async () => {
    let now = 10_000;
    const handles = new Map<string, ReturnType<typeof createFakeHandle>>();
    const pool = new BrowserProfilePool({
      maxActiveProfiles: 4,
      idleTtlMs: 5_000,
      now: () => now,
      launchProfile: async (profileKey) => {
        const h = createFakeHandle(profileKey);
        handles.set(profileKey, h);
        return h;
      },
    });

    await pool.acquire('idle-user');
    await pool.acquire('active-viewer');
    await pool.attachViewer('active-viewer');

    now += 6_000;
    const evicted = await pool.reapIdle();
    expect(evicted).toEqual(['idle-user']);
    expect(handles.get('idle-user')?.closed).toBe(true);
    expect(handles.get('active-viewer')?.closed).toBe(false);

    await pool.closeAll();
  });

  test('openPlatform opens persistent social tab, subscribes live frames, and tracks activity', async () => {
    const listeners = new Set<(frame: string) => void>();
    let activePlatform = 'general';
    const activity: Array<{ platform: string; url: string; title: string; at: string }> = [];
    const pool = new BrowserProfilePool({
      maxActiveProfiles: 4,
      launchProfile: async (profileKey) => {
        const base = createFakeHandle(profileKey);
        return {
          ...base,
          async openPlatformTab(platform: 'linkedin' | 'x' | 'instagram') {
            activePlatform = platform;
            activity.push({
              platform,
              url: `https://${platform}.com/login`,
              title: `${platform} Login`,
              at: '2026-12-30T09:00:00.000Z',
            });
            for (const fn of listeners) fn(`live-${platform}-frame`);
          },
          getActivePlatform: () => activePlatform,
          subscribeFrames: (fn: (frame: string) => void) => {
            listeners.add(fn);
            return () => listeners.delete(fn);
          },
          detectAuthenticatedPlatforms: async () => ['linkedin'],
          getRecentActivity: () => activity,
        };
      },
    });

    const received: string[] = [];
    await pool.openPlatform('user-social', 'instagram', { interactive: true });
    const unsub = pool.subscribeFrames('user-social', (f) => received.push(f));
    await pool.openPlatform('user-social', 'linkedin', { interactive: true });
    unsub();

    expect(received).toEqual(['live-linkedin-frame']);
    const act = await pool.getActivity('user-social');
    expect(act.activePlatform).toBe('linkedin');
    expect(act.detectedPlatforms).toEqual(['linkedin']);
    expect(act.activity).toHaveLength(2);

    const confirm = await pool.confirmPlatformLogin('user-social', 'linkedin');
    expect(confirm.ok).toBe(true);
    expect(confirm.detectedAuthenticated).toContain('linkedin');

    // Unauthenticated platform confirmation MUST be rejected
    await expect(pool.confirmPlatformLogin('user-social', 'instagram')).rejects.toThrow(
      /finish signing in to Instagram/i,
    );

    await pool.closeAll();
  });

  test('confirmGoogleBrowserLogin requires real Google cookies and logoutPlatform isolates cleanup', async () => {
    let googleSignedIn = false;
    const loggedOut: string[] = [];
    const pool = new BrowserProfilePool({
      maxActiveProfiles: 4,
      launchProfile: async (profileKey) => {
        const base = createFakeHandle(profileKey);
        return {
          ...base,
          openGoogleTab: async () => {},
          detectGoogleBrowserSignedIn: async () => googleSignedIn,
          detectAuthenticatedPlatforms: async () =>
            loggedOut.includes('linkedin') ? ['x'] : ['linkedin', 'x'],
          logoutPlatform: async (p) => {
            loggedOut.push(p);
          },
        };
      },
    });

    await pool.openGoogleLogin('user-google', { emailHint: 'alex@gmail.com' });
    await expect(pool.confirmGoogleBrowserLogin('user-google')).rejects.toThrow(
      /finish signing in to your Google account/i,
    );

    googleSignedIn = true;
    const ok = await pool.confirmGoogleBrowserLogin('user-google');
    expect(ok).toEqual({ ok: true, googleBrowserSignedIn: true });

    await pool.logoutPlatform('user-google', 'linkedin');
    expect(loggedOut).toEqual(['linkedin']);
    const act = await pool.getActivity('user-google');
    expect(act.detectedPlatforms).toEqual(['x']);
    expect(act.googleBrowserSignedIn).toBe(true);

    await pool.closeAll();
  });

  test('subscribeFrames registered before acquire still receives frames once launched', async () => {
    const listeners = new Set<(frame: string) => void>();
    const pool = new BrowserProfilePool({
      maxActiveProfiles: 4,
      launchProfile: async (profileKey) => {
        const base = createFakeHandle(profileKey);
        return {
          ...base,
          subscribeFrames: (fn: (frame: string) => void) => {
            listeners.add(fn);
            return () => listeners.delete(fn);
          },
          async beginView() {
            await base.beginView();
            for (const fn of listeners) fn('early-frame-1');
          },
        };
      },
    });

    const received: string[] = [];
    const unsub = pool.subscribeFrames('cold-early-sub', (f) => received.push(f));
    await pool.acquire('cold-early-sub');
    await pool.attachViewer('cold-early-sub');
    for (const fn of listeners) fn('early-frame-2');
    unsub();
    for (const fn of listeners) fn('after-unsub');

    expect(received).toEqual(['early-frame-1', 'early-frame-2']);
    await pool.closeAll();
  });

  test('skipGoogleBrowserLogin records deferred=true without falsely marking signedIn=true', async () => {
    const store = new Map<string, { value: Record<string, unknown>; version: number }>();
    const fakeDocs = {
      async get(collection: string, key: string) {
        return store.get(`${collection}:${key}`) ?? null;
      },
      async put(collection: string, key: string, value: Record<string, unknown>, version: number) {
        store.set(`${collection}:${key}`, { value, version: version + 1 });
        return { collection, key, value, version: version + 1 };
      },
    };
    const pool = new BrowserProfilePool({
      maxActiveProfiles: 4,
      getDocuments: () => fakeDocs as never,
      launchProfile: async (profileKey) => createFakeHandle(profileKey),
    });

    const result = await pool.skipGoogleBrowserLogin('user-defer', 'u-123');
    expect(result).toEqual({ ok: true, deferred: true });
    expect(store.get('google-browser-profiles:u-123')?.value).toMatchObject({
      signedIn: false,
      deferred: true,
      profileKey: 'user-defer',
    });

    await pool.closeAll();
  });

  test('confirmPlatformLogin discovers identity and triggers connector sync hooks', async () => {
    const connected: Array<{ platform: string; profileKey: string; identity: unknown }> = [];
    const disconnected: Array<{ platform: string; profileKey: string }> = [];
    const pool = new BrowserProfilePool({
      maxActiveProfiles: 4,
      onPlatformConnected: async (info) => {
        connected.push(info);
      },
      onPlatformDisconnected: async (info) => {
        disconnected.push(info);
      },
      launchProfile: async (profileKey) => {
        const base = createFakeHandle(profileKey);
        return {
          ...base,
          openPlatformTab: async () => {},
          detectAuthenticatedPlatforms: async () => ['instagram'],
          discoverPlatformIdentity: async (platform) => ({
            handle: `${platform}_creator`,
            label: 'Creator Name',
            profileUrl: `https://www.instagram.com/${platform}_creator/`,
          }),
          logoutPlatform: async () => {},
        };
      },
    });

    await pool.openPlatform('acct-creator', 'instagram', { interactive: true });
    const confirmed = await pool.confirmPlatformLogin('acct-creator', 'instagram', 'user-1');
    expect(confirmed.ok).toBe(true);
    expect(confirmed.identity).toMatchObject({
      handle: 'instagram_creator',
      label: 'Creator Name',
      profileUrl: 'https://www.instagram.com/instagram_creator/',
    });
    expect(connected).toEqual([
      {
        platform: 'instagram',
        profileKey: 'acct-creator',
        identity: {
          handle: 'instagram_creator',
          label: 'Creator Name',
          profileUrl: 'https://www.instagram.com/instagram_creator/',
        },
      },
    ]);

    await pool.logoutPlatform('acct-creator', 'instagram', 'user-1');
    expect(disconnected).toEqual([{ platform: 'instagram', profileKey: 'acct-creator' }]);

    await pool.closeAll();
  });

  test('choosePlatformInitialUrl and shouldRedirectLoginTab route authenticated tabs to home pages', () => {
    expect(choosePlatformInitialUrl('linkedin', true)).toBe('https://www.linkedin.com/feed/');
    expect(choosePlatformInitialUrl('x', true)).toBe('https://x.com/home');
    expect(choosePlatformInitialUrl('instagram', true)).toBe('https://www.instagram.com/');

    expect(choosePlatformInitialUrl('linkedin', false)).toBe('https://www.linkedin.com/login');
    expect(choosePlatformInitialUrl('x', false)).toBe('https://x.com/i/flow/login');
    expect(choosePlatformInitialUrl('instagram', false)).toBe('https://www.instagram.com/accounts/login/');

    expect(shouldRedirectLoginTab('about:blank', true)).toBe(true);
    expect(shouldRedirectLoginTab('https://www.linkedin.com/login/', true)).toBe(true);
    expect(shouldRedirectLoginTab('https://x.com/i/flow/login', true)).toBe(true);
    expect(shouldRedirectLoginTab('https://www.instagram.com/accounts/login/', true)).toBe(true);
    expect(shouldRedirectLoginTab('https://www.linkedin.com/feed/', true)).toBe(false);
    expect(shouldRedirectLoginTab('https://www.linkedin.com/login/', false)).toBe(false);
  });
});
