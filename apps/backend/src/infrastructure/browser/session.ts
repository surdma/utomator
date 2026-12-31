import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import type { Browser, BrowserContext, Page } from 'playwright';
import type { VaultPayload } from '../connect/session-vault.js';
import { runtimePath } from '../runtime/paths.js';
import {
  assertLoopbackCdp,
  attachChrome,
  type BrowserConnection,
  detachCdp,
  discoverRunningChrome,
  launchPersistent,
  scratchDirectory,
  startScreencast,
} from './provider.js';
import { type BrokerInput, mapBrokerInput } from './streaming-signin.js';
import { seedOriginStorage } from './vault-probe.js';

export type SocialTabKey = 'google' | 'linkedin' | 'x' | 'instagram' | 'general';
export type ViewportPreset = 'mobile' | 'desktop';

export const VIEWPORT_PRESETS: Record<
  ViewportPreset,
  { preset: ViewportPreset; width: number; height: number }
> = {
  mobile: { preset: 'mobile', width: 430, height: 780 },
  desktop: { preset: 'desktop', width: 1366, height: 850 },
};

export const GOOGLE_LOGIN_URL = 'https://accounts.google.com/ServiceLogin';
export const GOOGLE_ADD_ACCOUNT_URL = 'https://accounts.google.com/AddSession';

export const PLATFORM_LOGIN_URLS: Record<'linkedin' | 'x' | 'instagram', string> = {
  linkedin: 'https://www.linkedin.com/login',
  x: 'https://x.com/i/flow/login',
  instagram: 'https://www.instagram.com/accounts/login/',
};

export type NavigationActivity = {
  platform: SocialTabKey;
  url: string;
  title: string;
  at: string;
};

export type DiscoveredPlatformIdentity = {
  handle: string;
  label: string;
  profileUrl: string;
  avatarUrl?: string;
};

export const PLATFORM_HOME_URLS: Record<'linkedin' | 'x' | 'instagram', string> = {
  linkedin: 'https://www.linkedin.com/feed/',
  x: 'https://x.com/home',
  instagram: 'https://www.instagram.com/',
};

export function choosePlatformInitialUrl(
  platform: 'linkedin' | 'x' | 'instagram',
  authenticated: boolean,
): string {
  return authenticated ? PLATFORM_HOME_URLS[platform] : PLATFORM_LOGIN_URLS[platform];
}

export function shouldRedirectLoginTab(currentUrl: string, authenticated: boolean): boolean {
  if (!authenticated) return false;
  const lower = (currentUrl || '').toLowerCase();
  return (
    !lower ||
    lower === 'about:blank' ||
    lower.includes('/login') ||
    lower.includes('/i/flow/login') ||
    lower.includes('/accounts/login')
  );
}

export class BrowserSession {
  private browser?: Browser;
  private context?: BrowserContext;
  private page?: Page;
  private connection?: BrowserConnection;
  private scratchDir?: string;
  private cdp?: import('playwright').CDPSession;
  private latestFrame?: string;
  private settleTimer?: ReturnType<typeof setTimeout>;
  private tabs = new Map<SocialTabKey, Page>();
  private activeTab: SocialTabKey = 'general';
  private frameListeners = new Set<(frame: string) => void>();
  private activity: NavigationActivity[] = [];
  private viewportPreset: ViewportPreset = 'desktop';

  get currentPage(): Page | undefined {
    return this.page;
  }

  get kind(): BrowserConnection {
    return this.connection;
  }

  async open(platform: string, accountId?: string, profileDir?: string): Promise<Page> {
    if (accountId && !/^[0-9a-fA-F-]{36}$/.test(accountId))
      throw new Error('Invalid connector account ID');
    if (this.page) throw new Error('Browser session is already in use');
    // If the caller resolved a unified Chrome profile directory, always open it directly.
    if (profileDir) {
      this.context = await launchPersistent(profileDir);
      this.page = this.context.pages()[0] ?? (await this.context.newPage());
      this.connection = 'persistent-profile';
      this.page.setDefaultTimeout(12000);
      return this.page;
    }
    // A local desktop uses Chrome when loopback debugging is already open.
    // Otherwise Playwright launches its own headless browser. Hosted workers never attach.
    const localDesktop = !process.env.UTOMATOR_INTERNAL_OWNER_ID;
    const attach =
      localDesktop &&
      process.env.UTOMATOR_DISABLE_CDP !== 'true' &&
      process.env.UTOMATOR_BROWSER_MODE !== 'isolated';
    const cdpUrl =
      attach && process.env.UTOMATOR_DISABLE_CDP !== 'true'
        ? process.env.CHROME_CDP_URL?.trim() || (await discoverRunningChrome())
        : undefined;
    if (cdpUrl) {
      assertLoopbackCdp(cdpUrl);
      try {
        this.browser = await attachChrome(cdpUrl);
      } catch {
        throw new Error(
          'Cannot attach to Chrome debugging session. Verify Chrome is running with a loopback CDP port, or disable CHROME_CDP_URL to use the persistent profile.',
        );
      }
      this.context = this.browser.contexts()[0];
      if (!this.context) throw new Error('CDP browser has no context');
      // Use our own tab. Never overwrite an unrelated Chrome tab.
      this.page = await this.context.newPage();
      this.connection = 'existing-chrome';
    } else {
      const dir = accountId
        ? runtimePath('chrome', 'accounts', accountId)
        : runtimePath('chrome', platform);
      this.context = await launchPersistent(dir);
      this.page = this.context.pages()[0] ?? (await this.context.newPage());
      this.connection = 'persistent-profile';
    }
    this.page.setDefaultTimeout(12000);
    // Headless by default: do NOT start CDP screencast until a human activates view or HITL triggers.
    return this.page;
  }

  /** Open an isolated persistent profile directory strictly headless with zero screencast overhead. */
  async openProfileDirectory(dir: string): Promise<Page> {
    if (this.page) throw new Error('Browser session is already in use');
    this.context = await launchPersistent(dir);
    this.context.on('page', (popup) => {
      // Ignore tabs we opened intentionally through switchPlatformTab
      if ([...this.tabs.values()].includes(popup)) return;
      if (!this.isViewing()) return;
      const returnTo = this.page;
      const returnTab = this.activeTab;
      this.page = popup;
      void this.endView()
        .then(() => this.beginView())
        .catch(() => undefined);
      popup.once('close', () => {
        if (this.page !== popup) return;
        const fallback =
          (returnTo && !returnTo.isClosed() ? returnTo : undefined) ??
          this.tabs.get(returnTab) ??
          [...this.tabs.values()].find((t) => !t.isClosed());
        this.page = fallback;
        if (this.page && this.isViewing()) {
          void this.endView()
            .then(() => this.beginView())
            .catch(() => undefined);
        }
      });
    });
    this.page = this.context.pages()[0] ?? (await this.context.newPage());
    this.connection = 'persistent-profile';
    this.page.setDefaultTimeout(12000);
    this.activeTab = 'general';
    this.tabs.set('general', this.page);
    this.attachNavigationTracker('general', this.page);
    return this.page;
  }

  private attachNavigationTracker(platform: SocialTabKey, page: Page): void {
    const record = () => {
      const url = page.url();
      if (!url || url === 'about:blank') return;
      void page
        .title()
        .catch(() => '')
        .then((title) => {
          const entry: NavigationActivity = {
            platform,
            url,
            title: title || '',
            at: new Date().toISOString(),
          };
          const prev = this.activity[this.activity.length - 1];
          if (prev && prev.platform === entry.platform && prev.url === entry.url) return;
          this.activity.push(entry);
          if (this.activity.length > 25) this.activity.shift();
        });
    };
    page.on('framenavigated', (frame) => {
      if (frame === page.mainFrame()) record();
    });
    page.on('load', record);
  }

  /** Switch to (or open) a dedicated persistent tab for a social platform without losing other sessions. */
  async switchPlatformTab(platform: SocialTabKey, targetUrl?: string): Promise<Page> {
    if (!this.context) throw new Error('Browser session is not open');
    const wasViewing = this.isViewing();
    let tab = this.tabs.get(platform);
    if (!tab || tab.isClosed()) {
      tab = await this.context.newPage();
      tab.setDefaultTimeout(12000);
      this.attachNavigationTracker(platform, tab);
      this.tabs.set(platform, tab);
    }
    const isSocial = platform === 'linkedin' || platform === 'x' || platform === 'instagram';
    const authed = isSocial
      ? (
          await this.detectAuthenticatedPlatforms().catch(
            () => [] as Array<'linkedin' | 'x' | 'instagram'>,
          )
        ).includes(platform)
      : false;
    const desired =
      targetUrl ??
      (platform === 'general'
        ? undefined
        : platform === 'google'
          ? GOOGLE_LOGIN_URL
          : choosePlatformInitialUrl(platform, authed));
    if (
      desired &&
      (tab.url() === 'about:blank' ||
        !tab.url() ||
        (isSocial && shouldRedirectLoginTab(tab.url(), authed)))
    ) {
      await tab.goto(desired, { waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => undefined);
    }
    this.activeTab = platform;
    this.page = tab;
    await tab.bringToFront().catch(() => undefined);
    if (wasViewing) {
      await this.endView();
      await this.beginView().catch(() => undefined);
    }
    this.scheduleSettleFrame();
    return tab;
  }

  getActivePlatform(): SocialTabKey {
    return this.activeTab;
  }

  getRecentActivity(): NavigationActivity[] {
    return [...this.activity];
  }

  subscribeFrames(listener: (frame: string) => void): () => void {
    this.frameListeners.add(listener);
    return () => {
      this.frameListeners.delete(listener);
    };
  }

  /** Open the persistent Google account tab so the user can sign in or add another Gmail account. */
  async openGoogleAccountTab(options?: { emailHint?: string; addAnother?: boolean }): Promise<Page> {
    if (!this.context) throw new Error('Browser session is not open');
    const url = options?.addAnother
      ? GOOGLE_ADD_ACCOUNT_URL
      : options?.emailHint?.trim()
        ? `${GOOGLE_LOGIN_URL}?Email=${encodeURIComponent(options.emailHint.trim())}`
        : GOOGLE_LOGIN_URL;
    const tab = await this.switchPlatformTab('google', url);
    if (options?.addAnother) {
      await tab.goto(url, { waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => undefined);
    }
    return tab;
  }

  /** Verify real Google account auth cookies inside the persistent Chrome profile. */
  async detectGoogleBrowserSignedIn(): Promise<boolean> {
    if (!this.context) return false;
    const cookies = await this.context.cookies().catch(() => []);
    for (const cookie of cookies) {
      const domain = (cookie.domain || '').toLowerCase();
      if (
        domain.includes('google.com') &&
        ['SID', 'SAPISID', '__Secure-1PSID', '__Secure-3PSID'].includes(cookie.name) &&
        cookie.value
      ) {
        return true;
      }
    }
    return false;
  }

  /** Log out a single social platform by clearing only its cookies and closing its tab. */
  async logoutPlatform(platform: 'linkedin' | 'x' | 'instagram'): Promise<void> {
    if (!this.context) return;
    const domains =
      platform === 'linkedin'
        ? ['linkedin.com']
        : platform === 'x'
          ? ['x.com', 'twitter.com']
          : ['instagram.com'];
    const allCookies = await this.context.cookies().catch(() => []);
    const matchedDomains = new Set<string>(domains);
    for (const cookie of allCookies) {
      const d = (cookie.domain || '').toLowerCase();
      if (domains.some((target) => d === target || d.endsWith(`.${target}`))) {
        matchedDomains.add(cookie.domain);
      }
    }
    for (const domain of matchedDomains) {
      await this.context.clearCookies({ domain }).catch(() => undefined);
    }
    const tab = this.tabs.get(platform);
    if (tab) {
      this.tabs.delete(platform);
      if (!tab.isClosed()) {
        await tab.close().catch(() => undefined);
      }
    }
    if (this.activeTab === platform) {
      const fallback = this.tabs.get('general') ?? [...this.tabs.values()].find((t) => !t.isClosed());
      this.activeTab = fallback ? (fallback === this.tabs.get('general') ? 'general' : 'google') : 'general';
      this.page = fallback;
      if (this.isViewing()) {
        await this.endView();
        if (this.page) await this.beginView().catch(() => undefined);
      }
    }
  }

  /** Discover real profile identity from an already-authenticated platform tab. */
  async discoverPlatformIdentity(
    platform: 'linkedin' | 'x' | 'instagram',
  ): Promise<DiscoveredPlatformIdentity> {
    const fallback: DiscoveredPlatformIdentity =
      platform === 'linkedin'
        ? {
            handle: 'linkedin-member',
            label: 'LinkedIn',
            profileUrl: 'https://www.linkedin.com/in/linkedin-member/',
          }
        : platform === 'x'
          ? { handle: 'x-member', label: 'X', profileUrl: 'https://x.com/x-member' }
          : {
              handle: 'instagram-member',
              label: 'Instagram',
              profileUrl: 'https://www.instagram.com/instagram-member/',
            };
    if (!this.context) return fallback;
    let tab = this.tabs.get(platform);
    if (!tab || tab.isClosed()) {
      tab = await this.context.newPage();
      tab.setDefaultTimeout(12000);
      this.tabs.set(platform, tab);
    }
    const currentUrl = (tab.url() || '').toLowerCase();
    const onLoginPage =
      !currentUrl ||
      currentUrl === 'about:blank' ||
      currentUrl.includes('/login') ||
      currentUrl.includes('/i/flow/login') ||
      currentUrl.includes('/accounts/login');
    if (onLoginPage) {
      await tab
        .goto(PLATFORM_HOME_URLS[platform], { waitUntil: 'domcontentloaded', timeout: 15000 })
        .catch(() => undefined);
    }
    const waitSelector =
      platform === 'linkedin'
        ? 'a[href*="/in/"]'
        : platform === 'x'
          ? 'a[data-testid="AppTabBar_Profile_Link"], a[aria-label="Profile"]'
          : 'nav a[href^="/"], a[href^="/"] img';
    await tab.waitForSelector(waitSelector, { timeout: 5000 }).catch(() => undefined);
    const safeAvatar = (raw: string | undefined | null) => {
      if (!raw || !raw.startsWith('https://')) return undefined;
      const lower = raw.toLowerCase();
      if (lower.includes('displaybackground') || lower.includes('backgroundimage')) return undefined;
      return raw.slice(0, 2000);
    };
    const found = await tab
      .evaluate((network) => {
        const cleanAvatar = (img: HTMLImageElement | null) => {
          const src = img?.getAttribute('src') || '';
          if (!src.startsWith('https://')) return '';
          const lower = src.toLowerCase();
          if (lower.includes('displaybackground') || lower.includes('backgroundimage')) return '';
          return src;
        };
        if (network === 'linkedin') {
          const selectors = [
            'a[data-control-name="identity_profile_photo"][href*="/in/"]',
            '.feed-identity-module a[href*="/in/"]',
            'a.global-nav__secondary-item[href*="/in/"]',
            'header a[href*="/in/"]',
            'nav a[href*="/in/"]',
            'a[href*="/in/"]',
          ];
          for (const sel of selectors) {
            const link = document.querySelector<HTMLAnchorElement>(sel);
            if (!link) continue;
            const rawHref = link.getAttribute('href') || '';
            const match = rawHref.split('?')[0]?.match(/\/in\/([A-Za-z0-9_-]{3,100})\/?$/);
            if (!match?.[1]) continue;
            const img = link.querySelector('img');
            const label =
              (img?.getAttribute('alt') || link.textContent || '')
                .replace(/^photo of\s+/i, '')
                .trim() || match[1];
            return { handle: match[1], label: label.slice(0, 100), avatarUrl: cleanAvatar(img) };
          }
          return null;
        }
        if (network === 'x') {
          const link =
            document.querySelector<HTMLAnchorElement>('a[data-testid="AppTabBar_Profile_Link"]') ||
            document.querySelector<HTMLAnchorElement>('a[aria-label="Profile"]');
          if (!link) return null;
          const rawHref = link.getAttribute('href') || '';
          const match = rawHref.split('?')[0]?.match(/^\/([A-Za-z0-9_]{1,15})\/?$/);
          if (!match?.[1]) return null;
          const img = document.querySelector<HTMLImageElement>(
            '[data-testid="SideNav_AccountSwitcher_Button"] img',
          );
          const label =
            (img?.getAttribute('alt') || link.getAttribute('aria-label') || '').trim() || match[1];
          return { handle: match[1], label: label.slice(0, 100), avatarUrl: cleanAvatar(img) };
        }
        // Instagram
        const reserved = new Set([
          'explore',
          'reels',
          'direct',
          'accounts',
          'stories',
          'notifications',
          'about',
          'developer',
          'legal',
          'directory',
          'p',
          'reel',
        ]);
        const anchors = Array.from(document.querySelectorAll<HTMLAnchorElement>('a[href^="/"]'));
        for (const link of anchors) {
          const rawPath = (link.getAttribute('href') || '').split('?')[0] || '';
          const match = rawPath.match(/^\/([A-Za-z0-9._]{1,30})\/?$/);
          if (!match?.[1] || reserved.has(match[1].toLowerCase())) continue;
          const img = link.querySelector('img');
          const text = (link.textContent || '').trim().toLowerCase();
          if (img || text === 'profile') {
            const label =
              (img?.getAttribute('alt') || '')
                .replace(/'s profile picture$/i, '')
                .trim() || match[1];
            return { handle: match[1], label: label.slice(0, 100), avatarUrl: cleanAvatar(img) };
          }
        }
        return null;
      }, platform)
      .catch(() => null);

    if (!found?.handle || !/^[a-zA-Z0-9._-]{1,100}$/.test(found.handle)) {
      return fallback;
    }
    const avatarUrl = safeAvatar(found.avatarUrl);
    const profileUrl =
      platform === 'linkedin'
        ? `https://www.linkedin.com/in/${found.handle}/`
        : platform === 'x'
          ? `https://x.com/${found.handle}`
          : `https://www.instagram.com/${found.handle}/`;
    return {
      handle: found.handle,
      label: found.label || found.handle,
      profileUrl,
      ...(avatarUrl ? { avatarUrl } : {}),
    };
  }

  /** Detect real persistent login cookies or authenticated URLs across LinkedIn, X, and Instagram. */
  async detectAuthenticatedPlatforms(): Promise<Array<'linkedin' | 'x' | 'instagram'>> {
    if (!this.context) return [];
    const found = new Set<'linkedin' | 'x' | 'instagram'>();
    const cookies = await this.context.cookies().catch(() => []);
    for (const cookie of cookies) {
      const domain = (cookie.domain || '').toLowerCase();
      if (domain.includes('linkedin.com') && cookie.name === 'li_at' && cookie.value) {
        found.add('linkedin');
      }
      if ((domain.includes('x.com') || domain.includes('twitter.com')) && cookie.name === 'auth_token' && cookie.value) {
        found.add('x');
      }
      if (domain.includes('instagram.com') && cookie.name === 'sessionid' && cookie.value) {
        found.add('instagram');
      }
    }
    for (const [key, tab] of this.tabs.entries()) {
      if (tab.isClosed()) continue;
      const url = tab.url().toLowerCase();
      if (key === 'linkedin' && url.includes('linkedin.com/feed')) found.add('linkedin');
      if (key === 'x' && (url.includes('x.com/home') || url.includes('twitter.com/home'))) found.add('x');
      if (
        key === 'instagram' &&
        url.includes('instagram.com/') &&
        !url.includes('/accounts/login') &&
        !url.includes('/challenge')
      ) {
        found.add('instagram');
      }
    }
    return Array.from(found);
  }

  isViewing(): boolean {
    return Boolean(this.cdp);
  }

  /** Stream the browser page into the Utomator window on demand. No second browser is opened. */
  async beginView(): Promise<void> {
    if (!this.page || !this.context || this.cdp) return;
    const size = VIEWPORT_PRESETS[this.viewportPreset];
    this.cdp = await this.context.newCDPSession(this.page);
    await startScreencast(
      this.cdp,
      { quality: 55, maxWidth: size.width, maxHeight: size.height },
      (frame) => {
        this.latestFrame = frame.data;
        for (const listener of this.frameListeners) {
          try {
            listener(frame.data);
          } catch {
            /* slow or closed consumer must not stall screencast */
          }
        }
      },
    );
    // Capture an initial frame immediately so static pages render without waiting for a repaint.
    await this.captureFrame(65);
  }

  getViewportPreset(): ViewportPreset {
    return this.viewportPreset;
  }

  async setViewportPreset(preset: ViewportPreset): Promise<{
    preset: ViewportPreset;
    width: number;
    height: number;
  }> {
    this.viewportPreset = preset;
    const size = VIEWPORT_PRESETS[preset];
    for (const tab of this.tabs.values()) {
      if (!tab.isClosed()) {
        await tab.setViewportSize({ width: size.width, height: size.height }).catch(() => undefined);
      }
    }
    if (this.page && !this.page.isClosed()) {
      await this.page
        .setViewportSize({ width: size.width, height: size.height })
        .catch(() => undefined);
    }
    if (this.isViewing()) {
      await this.endView();
      await this.beginView().catch(() => undefined);
    }
    return size;
  }

  private async captureFrame(quality: number): Promise<void> {
    if (!this.cdp) return;
    const shot = (await this.cdp
      .send('Page.captureScreenshot', { format: 'jpeg', quality } as never)
      .catch(() => null)) as { data?: unknown } | null;
    if (shot && typeof shot.data === 'string' && shot.data.length > 0) {
      this.latestFrame = shot.data;
      for (const listener of this.frameListeners) {
        try {
          listener(shot.data);
        } catch {
          /* slow or closed consumer must not stall screencast */
        }
      }
    }
  }

  private scheduleSettleFrame(): void {
    if (this.settleTimer) clearTimeout(this.settleTimer);
    this.settleTimer = setTimeout(() => {
      this.settleTimer = undefined;
      if (this.cdp) {
        void this.captureFrame(75).catch(() => undefined);
      }
    }, 400);
    this.settleTimer.unref?.();
  }

  /** Detect HTTP 403 / access-denied interstitials on the active tab (read-only informational flag). */
  async detectAccessBlocked(): Promise<boolean> {
    if (!this.page || this.page.isClosed()) return false;
    return this.page
      .evaluate(() => {
        const title = (document.title || '').toLowerCase();
        const text = (document.body?.innerText || '').slice(0, 600).toLowerCase();
        return (
          /http error 403/.test(text) ||
          /access to .+ was denied/.test(text) ||
          /403 forbidden/.test(title) ||
          /403 forbidden/.test(text)
        );
      })
      .catch(() => false);
  }

  /** Stop streaming frames and detach CDP so the same page returns to silent headless mode. */
  async endView(): Promise<void> {
    if (this.settleTimer) {
      clearTimeout(this.settleTimer);
      this.settleTimer = undefined;
    }
    const activeCdp = this.cdp;
    this.cdp = undefined;
    this.latestFrame = undefined;
    if (activeCdp) {
      await detachCdp(activeCdp);
    }
  }

  frame(): string | undefined {
    return this.latestFrame;
  }

  async relay(event: BrokerInput): Promise<void> {
    if (!this.cdp) await this.beginView();
    if (!this.cdp) return;
    for (const command of mapBrokerInput(event)) {
      await this.cdp.send(command.method as never, command.params as never).catch(() => undefined);
    }
    this.scheduleSettleFrame();
  }

  /** Dispatch a batch of input events sequentially in one round-trip (e.g., atomic click). */
  async relayBatch(events: BrokerInput[]): Promise<void> {
    if (!this.cdp) await this.beginView();
    if (!this.cdp) return;
    for (const event of events) {
      for (const command of mapBrokerInput(event)) {
        await this.cdp.send(command.method as never, command.params as never).catch(() => undefined);
      }
    }
    this.scheduleSettleFrame();
  }

  /**
   * Hosted vault restore: rebuild the saved connector session inside a
   * throwaway scratch context. The vault record (snowflake DB namespace)
   * stays the only durable credential surface; this directory is deleted on close.
   * Browser hints replay LinkedIn's observed client fingerprint so a restored
   * session never presents a second tracked profile shape.
   */
  async openRestored(payload: VaultPayload): Promise<Page> {
    if (this.page) throw new Error('Browser session is already in use');
    const hints = payload.browserHints;
    const dir = scratchDirectory(randomUUID());
    this.scratchDir = dir;
    this.context = await launchPersistent(dir, {
      userAgent: hints.userAgent,
      viewport: { width: hints.viewport.width, height: hints.viewport.height },
      ...(hints.locale ? { locale: hints.locale } : {}),
      ...(hints.timezone ? { timezoneId: hints.timezone } : {}),
      ...(typeof hints.deviceScaleFactor === 'number'
        ? { deviceScaleFactor: hints.deviceScaleFactor }
        : {}),
    });
    if (payload.cookies.length) await this.context.addCookies(payload.cookies);
    if (payload.originState.length) {
      const page = this.context.pages()[0] ?? (await this.context.newPage());
      try {
        await seedOriginStorage(page, payload.originState);
      } finally {
        await page.close().catch(() => {});
      }
    }
    this.page = this.context.pages()[0] ?? (await this.context.newPage());
    this.connection = 'vault-restored';
    this.page.setDefaultTimeout(12000);
    return this.page;
  }

  async close(): Promise<void> {
    try {
      await this.endView().catch(() => undefined);
      if (this.browser) await this.page?.close();
      else await this.context?.close();
    } finally {
      // The engine owns its tab, NEVER the attached Chrome process. The shared
      // connection intentionally persists until Chrome or this engine exits.
      // Reusing it prevents one workflow from disconnecting other active runs.
      this.page = undefined;
      this.context = undefined;
      this.browser = undefined;
      this.connection = undefined;
      this.tabs.clear();
      this.frameListeners.clear();
      // A vault scratch context is disposable: the DB record is the credential surface.
      if (this.scratchDir) {
        const scratch = this.scratchDir;
        this.scratchDir = undefined;
        await rm(scratch, { recursive: true, force: true }).catch(() => {});
      }
    }
  }
}
