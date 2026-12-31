import { randomUUID } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { freemem, totalmem } from 'node:os';
import {
  checkMemoryPressure,
  type FormFieldDescriptor,
  type HitlReason,
  type MemoryLimits,
  type MemorySample,
  nextModeAfterHitlResolve,
  nextModeAfterViewerDetach,
  type PendingFormRequest,
  type PoolSnapshot,
  type ProfileMode,
  type ProfileSnapshot,
  selectEvictionCandidate,
  validateProfileKey,
} from '../../domain/browser-profile.js';
import {
  type ConnectedSocialAccount,
  connectSocialPlatform,
  disconnectSocialPlatform,
  type SocialPlatform,
} from '../../domain/social-accounts.js';
import type { DocumentStore } from '../db/documents.js';
import { runtimePath } from '../runtime/paths.js';
import type { CredentialVault } from './credential-vault.js';
import { detectHitlRequirement, type PageInspection } from './hitl-detector.js';
import {
  createRemoteWorkerHandle,
  RemoteBrowserWorkerClient,
} from './remote-worker-client.js';
import {
  BrowserSession,
  type DiscoveredPlatformIdentity,
  type NavigationActivity,
  VIEWPORT_PRESETS,
  type ViewportPreset,
} from './session.js';
import type { StorageStateVault } from './storage-state-vault.js';
import type { BrokerInput } from './streaming-signin.js';

export type SocialPlatformTab = SocialPlatform;

export interface ManagedBrowserHandle {
  isViewing(): boolean;
  beginView(): Promise<void>;
  endView(): Promise<void>;
  frame(): string | undefined;
  currentUrl(): string | undefined;
  navigate(url: string): Promise<void>;
  relay(input: BrokerInput): Promise<void>;
  relayBatch?(events: BrokerInput[]): Promise<void>;
  detectAccessBlocked?(): Promise<boolean>;
  inspectPage(): Promise<PageInspection>;
  fillForm(values: Record<string, string>, submit?: boolean): Promise<void>;
  openPlatformTab?(platform: SocialPlatformTab): Promise<void>;
  openGoogleTab?(options?: { emailHint?: string; addAnother?: boolean }): Promise<void>;
  getActivePlatform?(): string;
  getViewportPreset?(): ViewportPreset;
  setViewportPreset?(
    preset: ViewportPreset,
  ): Promise<{ preset: ViewportPreset; width: number; height: number }>;
  subscribeFrames?(listener: (base64: string) => void): () => void;
  detectAuthenticatedPlatforms?(): Promise<SocialPlatformTab[]>;
  discoverPlatformIdentity?(platform: SocialPlatformTab): Promise<DiscoveredPlatformIdentity>;
  detectGoogleBrowserSignedIn?(): Promise<boolean>;
  logoutPlatform?(platform: SocialPlatformTab): Promise<void>;
  getRecentActivity?(): NavigationActivity[];
  close(): Promise<void>;
}

export interface BrowserProfilePoolOptions {
  ownerId?: string;
  maxActiveProfiles?: number;
  idleTtlMs?: number;
  memoryLimits?: MemoryLimits;
  vault?: CredentialVault;
  storageStateVault?: StorageStateVault;
  getDocuments?: () => DocumentStore | undefined;
  now?: () => number;
  sampleMemory?: () => MemorySample;
  launchProfile?: (profileKey: string) => Promise<ManagedBrowserHandle>;
  onPlatformConnected?: (info: {
    platform: SocialPlatformTab;
    profileKey: string;
    identity: DiscoveredPlatformIdentity;
  }) => Promise<void>;
  onPlatformDisconnected?: (info: {
    platform: SocialPlatformTab;
    profileKey: string;
  }) => Promise<void>;
}

interface ActiveProfileEntry {
  profileKey: string;
  handle: ManagedBrowserHandle;
  mode: ProfileMode;
  viewerCount: number;
  pinnedByRun: boolean;
  hitlReason?: HitlReason;
  hitlMessage?: string;
  pendingForm?: PendingFormRequest;
  launchedAt: number;
  lastActivityAt: number;
}

function defaultSampleMemory(): MemorySample {
  const mem = process.memoryUsage();
  const total = totalmem();
  return {
    rssMb: Math.round(mem.rss / (1024 * 1024)),
    freeMemRatio: total > 0 ? freemem() / total : 1,
  };
}

function createRealBrowserHandle(ownerId: string, profileKey: string): Promise<ManagedBrowserHandle> {
  const session = new BrowserSession();
  const dir = runtimePath('chrome', 'profiles', ownerId, profileKey);
  return session.openProfileDirectory(dir).then((page) => ({
    isViewing: () => session.isViewing(),
    beginView: () => session.beginView(),
    endView: () => session.endView(),
    frame: () => session.frame(),
    currentUrl: () => session.currentPage?.url(),
    navigate: async (url: string) => {
      const target = new URL(url);
      if (!['http:', 'https:'].includes(target.protocol)) {
        throw new Error('Only HTTP(S) URLs are supported');
      }
      await page.goto(target.toString(), { waitUntil: 'domcontentloaded', timeout: 15000 });
    },
    relay: (input: BrokerInput) => session.relay(input),
    relayBatch: (events: BrokerInput[]) => session.relayBatch(events),
    detectAccessBlocked: () => session.detectAccessBlocked(),
    inspectPage: async (): Promise<PageInspection> => {
      const current = session.currentPage;
      if (!current) return { url: '', title: '', bodyText: '', inputs: [] };
      const url = current.url();
      const title = await current.title().catch(() => '');
      const snapshot = await current
        .evaluate(() => {
          const bodyText = (document.body?.innerText || '').slice(0, 4000);
          const inputs = Array.from(document.querySelectorAll('input')).map((el) => {
            const label = el.id
              ? document.querySelector(`label[for="${CSS.escape(el.id)}"]`)?.textContent?.trim()
              : el.closest('label')?.textContent?.trim();
            return {
              name: el.name || undefined,
              id: el.id || undefined,
              type: el.type || 'text',
              label: label || el.getAttribute('aria-label') || undefined,
              placeholder: el.placeholder || undefined,
              selector: el.id
                ? `#${el.id}`
                : el.name
                  ? `input[name="${el.name}"]`
                  : undefined,
            };
          });
          return { bodyText, inputs };
        })
        .catch(() => ({ bodyText: '', inputs: [] }));
      return { url, title, bodyText: snapshot.bodyText, inputs: snapshot.inputs };
    },
    fillForm: async (values: Record<string, string>, submit = true) => {
      const current = session.currentPage;
      if (!current) throw new Error('Browser page is not active');
      for (const [fieldName, fieldValue] of Object.entries(values)) {
        if (!fieldValue) continue;
        const selectors = [
          `input[name="${fieldName.replace(/"/g, '\\"')}"]`,
          `#${fieldName.replace(/[^\w-]/g, '')}`,
          fieldName.toLowerCase().includes('pass') ? 'input[type="password"]' : '',
          fieldName.toLowerCase().includes('email') ? 'input[type="email"]' : '',
          'input:not([type="hidden"]):not([type="submit"])',
        ].filter(Boolean);
        let filled = false;
        for (const selector of selectors) {
          const loc = current.locator(selector).first();
          if ((await loc.count().catch(() => 0)) > 0) {
            await loc.fill(fieldValue).catch(() => undefined);
            filled = true;
            break;
          }
        }
        if (!filled) {
          await current.keyboard.insertText(fieldValue).catch(() => undefined);
        }
      }
      if (submit) {
        const submitBtn = current
          .locator('button[type="submit"], input[type="submit"]')
          .first();
        if ((await submitBtn.count().catch(() => 0)) > 0) {
          await submitBtn.click({ timeout: 5000 }).catch(() => undefined);
        } else {
          await current.keyboard.press('Enter').catch(() => undefined);
        }
      }
    },
    openPlatformTab: async (platform: SocialPlatformTab) => {
      await session.switchPlatformTab(platform);
    },
    openGoogleTab: async (options?: { emailHint?: string; addAnother?: boolean }) => {
      await session.openGoogleAccountTab(options);
    },
    getActivePlatform: () => session.getActivePlatform(),
    getViewportPreset: () => session.getViewportPreset(),
    setViewportPreset: (preset: ViewportPreset) => session.setViewportPreset(preset),
    subscribeFrames: (listener: (base64: string) => void) => session.subscribeFrames(listener),
    detectAuthenticatedPlatforms: () => session.detectAuthenticatedPlatforms(),
    discoverPlatformIdentity: (platform: SocialPlatformTab) =>
      session.discoverPlatformIdentity(platform),
    detectGoogleBrowserSignedIn: () => session.detectGoogleBrowserSignedIn(),
    logoutPlatform: (platform: SocialPlatformTab) => session.logoutPlatform(platform),
    getRecentActivity: () => session.getRecentActivity(),
    close: () => session.close(),
  }));
}

export class BrowserProfilePool {
  private readonly ownerId: string;
  private readonly maxActiveProfiles: number;
  private readonly idleTtlMs: number;
  private readonly memoryLimits: MemoryLimits;
  private readonly now: () => number;
  private readonly sampleMemory: () => MemorySample;
  private readonly launchProfile: (profileKey: string) => Promise<ManagedBrowserHandle>;
  private readonly hasCustomLauncher: boolean;
  private readonly getDocuments?: () => DocumentStore | undefined;
  private readonly onPlatformConnected?: BrowserProfilePoolOptions['onPlatformConnected'];
  private readonly onPlatformDisconnected?: BrowserProfilePoolOptions['onPlatformDisconnected'];
  readonly vault?: CredentialVault;
  readonly storageStateVault?: StorageStateVault;

  private readonly active = new Map<string, ActiveProfileEntry>();
  private readonly launching = new Map<string, Promise<ActiveProfileEntry>>();
  private readonly knownCold = new Set<string>();
  private readonly frameSubscribers = new Map<string, Set<(frame: string) => void>>();
  private evictions = 0;
  private reaper?: ReturnType<typeof setInterval>;

  constructor(options: BrowserProfilePoolOptions = {}) {
    this.ownerId = options.ownerId || 'local-owner';
    const envMax = Number(process.env.UTOMATOR_MAX_BROWSER_PROFILES || 6);
    this.maxActiveProfiles =
      options.maxActiveProfiles ?? (Number.isInteger(envMax) && envMax > 0 ? envMax : 6);
    const envTtl = Number(process.env.UTOMATOR_BROWSER_IDLE_TTL_MS || 60_000);
    this.idleTtlMs = options.idleTtlMs ?? (Number.isFinite(envTtl) && envTtl > 0 ? envTtl : 60_000);
    const envFreeRatio = Number(process.env.UTOMATOR_BROWSER_MIN_FREE_MEM_RATIO || 0);
    this.memoryLimits = options.memoryLimits ?? {
      maxRssMb: Number(process.env.UTOMATOR_BROWSER_MAX_RSS_MB || 2048),
      minFreeMemRatio: Number.isFinite(envFreeRatio) && envFreeRatio > 0 ? envFreeRatio : 0,
    };
    this.now = options.now ?? (() => Date.now());
    this.sampleMemory = options.sampleMemory ?? defaultSampleMemory;
    this.vault = options.vault;
    this.storageStateVault = options.storageStateVault;
    this.getDocuments = options.getDocuments;
    this.onPlatformConnected = options.onPlatformConnected;
    this.onPlatformDisconnected = options.onPlatformDisconnected;
    this.hasCustomLauncher = Boolean(options.launchProfile);
    const workerUrl = process.env.UTOMATOR_BROWSER_WORKER_URL?.trim();
    const workerToken = process.env.UTOMATOR_BROWSER_WORKER_TOKEN?.trim() || '';
    const workerClient = workerUrl
      ? new RemoteBrowserWorkerClient({ baseUrl: workerUrl, token: workerToken })
      : null;
    this.launchProfile =
      options.launchProfile ??
      (workerClient
        ? (key) =>
            createRemoteWorkerHandle(workerClient, key, {
              storageStateVault: this.storageStateVault,
            })
        : (key) => createRealBrowserHandle(this.ownerId, key));
  }

  startReaper(intervalMs = 15_000): void {
    if (this.reaper) return;
    this.reaper = setInterval(() => {
      void this.reapIdle().catch(() => undefined);
    }, intervalMs);
    this.reaper.unref?.();
  }

  stopReaper(): void {
    if (this.reaper) clearInterval(this.reaper);
    this.reaper = undefined;
  }

  registerColdProfile(rawKey: string): void {
    const key = validateProfileKey(rawKey);
    if (!this.active.has(key)) this.knownCold.add(key);
  }

  async discoverDiskProfiles(): Promise<string[]> {
    const base = runtimePath('chrome', 'profiles', this.ownerId);
    const entries = await readdir(base, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.isDirectory()) {
        try {
          this.registerColdProfile(entry.name);
        } catch {
          /* ignore non-conforming directory names */
        }
      }
    }
    return [...this.knownCold];
  }

  async acquire(rawKey: string, options: { pinForRun?: boolean } = {}): Promise<ProfileSnapshot> {
    const key = validateProfileKey(rawKey);
    const existing = this.active.get(key);
    if (existing) {
      existing.lastActivityAt = this.now();
      if (options.pinForRun) existing.pinnedByRun = true;
      return this.toSnapshot(existing);
    }

    const inFlight = this.launching.get(key);
    if (inFlight) {
      const entry = await inFlight;
      if (options.pinForRun) entry.pinnedByRun = true;
      return this.toSnapshot(entry);
    }

    await this.ensureCapacity();

    const launchPromise = this.launchProfile(key)
      .then((handle) => {
        const ts = this.now();
        const entry: ActiveProfileEntry = {
          profileKey: key,
          handle,
          mode: 'headless',
          viewerCount: 0,
          pinnedByRun: Boolean(options.pinForRun),
          launchedAt: ts,
          lastActivityAt: ts,
        };
        this.knownCold.delete(key);
        this.active.set(key, entry);
        handle.subscribeFrames?.((frame) => this.broadcastFrame(key, frame));
        return entry;
      })
      .finally(() => {
        this.launching.delete(key);
      });

    this.launching.set(key, launchPromise);
    const entry = await launchPromise;
    return this.toSnapshot(entry);
  }

  releaseRunPin(rawKey: string): void {
    const key = validateProfileKey(rawKey);
    const entry = this.active.get(key);
    if (!entry) return;
    entry.pinnedByRun = false;
    entry.lastActivityAt = this.now();
  }

  private async ensureCapacity(): Promise<void> {
    let pressure = checkMemoryPressure(this.sampleMemory(), this.memoryLimits);
    while (
      this.active.size + this.launching.size >= this.maxActiveProfiles ||
      (pressure.underPressure && this.active.size > 0)
    ) {
      const candidateKey = selectEvictionCandidate(
        [...this.active.values()].map((e) => ({
          profileKey: e.profileKey,
          mode: e.mode,
          pinnedByRun: e.pinnedByRun,
          lastActivityAt: e.lastActivityAt,
        })),
      );
      if (!candidateKey) {
        const detail = pressure.underPressure
          ? `POOL_CAPACITY_REACHED: memory pressure (${pressure.reason}) and all active profiles are protected`
          : `POOL_CAPACITY_REACHED: all ${this.maxActiveProfiles} active browser slots are busy or protected`;
        throw new Error(detail);
      }
      await this.evict(candidateKey);
      pressure = checkMemoryPressure(this.sampleMemory(), this.memoryLimits);
      if (!pressure.underPressure && this.active.size + this.launching.size < this.maxActiveProfiles) {
        break;
      }
    }
  }

  async attachViewer(rawKey: string): Promise<ProfileSnapshot> {
    const key = validateProfileKey(rawKey);
    if (!this.active.has(key)) await this.acquire(key);
    const entry = this.active.get(key)!;
    entry.viewerCount = Math.max(1, entry.viewerCount + 1);
    entry.lastActivityAt = this.now();
    if (entry.mode === 'headless') entry.mode = 'watching';
    await entry.handle.beginView();
    return this.toSnapshot(entry);
  }

  async detachViewer(rawKey: string): Promise<ProfileSnapshot> {
    const key = validateProfileKey(rawKey);
    const entry = this.active.get(key);
    if (!entry) throw new Error('Browser profile is not active');
    entry.viewerCount = Math.max(0, entry.viewerCount - 1);
    entry.lastActivityAt = this.now();
    entry.mode = nextModeAfterViewerDetach(entry.viewerCount, Boolean(entry.hitlReason));
    if (entry.mode === 'headless') {
      await entry.handle.endView();
    }
    return this.toSnapshot(entry);
  }

  async returnToHeadless(rawKey: string): Promise<ProfileSnapshot> {
    const key = validateProfileKey(rawKey);
    const entry = this.active.get(key);
    if (!entry) throw new Error('Browser profile is not active');
    entry.viewerCount = 0;
    entry.hitlReason = undefined;
    entry.hitlMessage = undefined;
    entry.pendingForm = undefined;
    entry.mode = 'headless';
    entry.lastActivityAt = this.now();
    await entry.handle.endView();
    return this.toSnapshot(entry);
  }

  async takeControl(rawKey: string, message = 'Human took interactive browser control.'): Promise<ProfileSnapshot> {
    const key = validateProfileKey(rawKey);
    if (!this.active.has(key)) await this.acquire(key);
    const entry = this.active.get(key)!;
    entry.viewerCount = Math.max(1, entry.viewerCount);
    entry.mode = 'interactive-hitl';
    entry.hitlReason = entry.hitlReason ?? 'user-control';
    entry.hitlMessage = entry.hitlMessage ?? message;
    entry.lastActivityAt = this.now();
    await entry.handle.beginView();
    return this.toSnapshot(entry);
  }

  async escalateHitl(
    rawKey: string,
    input: { reason: HitlReason; message: string; fields?: FormFieldDescriptor[] },
  ): Promise<ProfileSnapshot> {
    const key = validateProfileKey(rawKey);
    if (!this.active.has(key)) await this.acquire(key);
    const entry = this.active.get(key)!;
    entry.mode = 'interactive-hitl';
    entry.hitlReason = input.reason;
    entry.hitlMessage = input.message;
    entry.lastActivityAt = this.now();
    if (input.fields && input.fields.length > 0) {
      entry.pendingForm = {
        id: randomUUID(),
        profileKey: key,
        reason: input.reason,
        message: input.message,
        fields: input.fields,
        createdAt: new Date(this.now()).toISOString(),
      };
    }
    await entry.handle.beginView();
    return this.toSnapshot(entry);
  }

  async resolveHitl(rawKey: string): Promise<ProfileSnapshot> {
    const key = validateProfileKey(rawKey);
    const entry = this.active.get(key);
    if (!entry) throw new Error('Browser profile is not active');
    entry.hitlReason = undefined;
    entry.hitlMessage = undefined;
    entry.pendingForm = undefined;
    entry.lastActivityAt = this.now();
    entry.mode = nextModeAfterHitlResolve(entry.viewerCount);
    if (entry.mode === 'headless') {
      await entry.handle.endView();
    }
    return this.toSnapshot(entry);
  }

  async navigateAndInspect(rawKey: string, url: string): Promise<ProfileSnapshot> {
    const key = validateProfileKey(rawKey);
    if (!this.active.has(key)) await this.acquire(key);
    const entry = this.active.get(key)!;
    entry.lastActivityAt = this.now();
    await entry.handle.navigate(url);
    const inspection = await entry.handle.inspectPage();
    const detected = detectHitlRequirement(inspection);
    if (detected.needed && detected.reason && detected.message) {
      return this.escalateHitl(key, {
        reason: detected.reason,
        message: detected.message,
        fields: detected.suggestedFields,
      });
    }
    return this.toSnapshot(entry);
  }

  async submitForm(
    rawKey: string,
    payload: {
      values?: Record<string, string>;
      vaultHandle?: string;
      saveToVault?: { handle: string; label?: string };
      submit?: boolean;
    },
  ): Promise<ProfileSnapshot> {
    const key = validateProfileKey(rawKey);
    const entry = this.active.get(key);
    if (!entry) throw new Error('Browser profile is not active');

    let values: Record<string, string> = { ...(payload.values || {}) };
    if (payload.vaultHandle) {
      if (!this.vault) throw new Error('Credential vault is not configured');
      const cred = await this.vault.getDecrypted(payload.vaultHandle);
      if (!cred) throw new Error('Credential not found in vault');
      values = { ...cred.fields, ...values };
    }

    if (Object.keys(values).length === 0) {
      throw new Error('At least one form field value or vaultHandle is required');
    }

    if (payload.saveToVault && this.vault) {
      await this.vault.save({
        handle: payload.saveToVault.handle,
        profileKey: key,
        label: payload.saveToVault.label || payload.saveToVault.handle,
        fields: values,
      });
    }

    await entry.handle.fillForm(values, payload.submit !== false);
    entry.pendingForm = undefined;
    entry.hitlReason = undefined;
    entry.hitlMessage = undefined;
    entry.lastActivityAt = this.now();
    entry.mode = nextModeAfterHitlResolve(entry.viewerCount);
    if (entry.mode === 'headless') {
      await entry.handle.endView();
    }
    return this.toSnapshot(entry);
  }

  async sendInput(rawKey: string, input: BrokerInput): Promise<void> {
    const key = validateProfileKey(rawKey);
    const entry = this.active.get(key);
    if (!entry) throw new Error('Browser profile is not active');
    if (entry.mode !== 'interactive-hitl') {
      throw new Error('Interactive control must be enabled before sending input');
    }
    entry.lastActivityAt = this.now();
    await entry.handle.relay(input);
  }

  async sendInputBatch(rawKey: string, events: BrokerInput[]): Promise<void> {
    const key = validateProfileKey(rawKey);
    const entry = this.active.get(key);
    if (!entry) throw new Error('Browser profile is not active');
    if (entry.mode !== 'interactive-hitl') {
      throw new Error('Interactive control must be enabled before sending input');
    }
    entry.lastActivityAt = this.now();
    if (entry.handle.relayBatch) {
      await entry.handle.relayBatch(events);
      return;
    }
    for (const event of events) {
      await entry.handle.relay(event);
    }
  }

  async setViewportPreset(
    rawKey: string,
    preset: ViewportPreset,
  ): Promise<{ ok: true; preset: ViewportPreset; width: number; height: number }> {
    const key = validateProfileKey(rawKey);
    const entry = this.active.get(key);
    const fallback = VIEWPORT_PRESETS[preset];
    if (!entry) {
      throw new Error('Browser profile is not active');
    }
    entry.lastActivityAt = this.now();
    if (entry.handle.setViewportPreset) {
      const size = await entry.handle.setViewportPreset(preset);
      return { ok: true, ...size };
    }
    return { ok: true, ...fallback };
  }

  async openPlatform(
    rawKey: string,
    platform: SocialPlatformTab,
    options: { interactive?: boolean; userId?: string; viewportPreset?: ViewportPreset } = {},
  ): Promise<ProfileSnapshot & { activePlatform: string }> {
    const key = validateProfileKey(rawKey);
    if (!this.active.has(key)) await this.acquire(key);
    const entry = this.active.get(key)!;
    entry.viewerCount = Math.max(1, entry.viewerCount);
    entry.lastActivityAt = this.now();
    if (options.viewportPreset && entry.handle.setViewportPreset) {
      await entry.handle.setViewportPreset(options.viewportPreset).catch(() => undefined);
    }
    if (options.interactive) {
      entry.mode = 'interactive-hitl';
      entry.hitlReason = 'user-control';
      entry.hitlMessage = undefined;
    } else if (entry.mode === 'headless') {
      entry.mode = 'watching';
    }
    await entry.handle.beginView();
    if (entry.handle.openPlatformTab) {
      await entry.handle.openPlatformTab(platform);
    }
    const activePlatform = entry.handle.getActivePlatform?.() ?? platform;
    return { ...this.toSnapshot(entry), activePlatform };
  }

  private broadcastFrame(key: string, frame: string): void {
    const subs = this.frameSubscribers.get(key);
    if (!subs) return;
    for (const listener of subs) {
      try {
        listener(frame);
      } catch {
        /* slow or closed consumer must not stall screencast */
      }
    }
  }

  async openGoogleLogin(
    rawKey: string,
    options: {
      emailHint?: string;
      addAnother?: boolean;
      interactive?: boolean;
      userId?: string;
      viewportPreset?: ViewportPreset;
    } = {},
  ): Promise<ProfileSnapshot & { activePlatform: string }> {
    const key = validateProfileKey(rawKey);
    if (!this.active.has(key)) await this.acquire(key);
    const entry = this.active.get(key)!;
    entry.viewerCount = Math.max(1, entry.viewerCount);
    entry.lastActivityAt = this.now();
    if (options.viewportPreset && entry.handle.setViewportPreset) {
      await entry.handle.setViewportPreset(options.viewportPreset).catch(() => undefined);
    }
    if (options.interactive !== false) {
      entry.mode = 'interactive-hitl';
      entry.hitlReason = 'user-control';
      entry.hitlMessage = undefined;
    } else if (entry.mode === 'headless') {
      entry.mode = 'watching';
    }
    await entry.handle.beginView();
    if (entry.handle.openGoogleTab) {
      await entry.handle.openGoogleTab({
        emailHint: options.emailHint,
        addAnother: options.addAnother,
      });
    }
    const activePlatform = entry.handle.getActivePlatform?.() ?? 'google';
    return { ...this.toSnapshot(entry), activePlatform };
  }

  async confirmGoogleBrowserLogin(
    rawKey: string,
    userId?: string,
  ): Promise<{ ok: true; googleBrowserSignedIn: true }> {
    const key = validateProfileKey(rawKey);
    if (!this.active.has(key)) {
      await this.acquire(key);
    }
    const entry = this.active.get(key);
    const signedIn = entry?.handle.detectGoogleBrowserSignedIn
      ? await entry.handle.detectGoogleBrowserSignedIn()
      : false;
    if (!signedIn) {
      throw new Error('Please finish signing in to your Google account first.');
    }
    const docs = this.getDocuments?.();
    if (docs && userId) {
      const existing = await docs
        .get<{ signedIn?: boolean; deferred?: boolean }>('google-browser-profiles', userId)
        .catch(() => null);
      await docs
        .put(
          'google-browser-profiles',
          userId,
          {
            signedIn: true,
            deferred: false,
            profileKey: key,
            updatedAt: new Date(this.now()).toISOString(),
          },
          existing?.version ?? 0,
        )
        .catch(() => undefined);
    }
    return { ok: true, googleBrowserSignedIn: true };
  }

  async skipGoogleBrowserLogin(
    rawKey: string,
    userId?: string,
  ): Promise<{ ok: true; deferred: true }> {
    const key = validateProfileKey(rawKey);
    const docs = this.getDocuments?.();
    if (docs && userId) {
      const existing = await docs
        .get<{ signedIn?: boolean; deferred?: boolean }>('google-browser-profiles', userId)
        .catch(() => null);
      const alreadySignedIn = Boolean(existing?.value?.signedIn);
      await docs
        .put(
          'google-browser-profiles',
          userId,
          {
            signedIn: alreadySignedIn,
            deferred: true,
            profileKey: key,
            updatedAt: new Date(this.now()).toISOString(),
          },
          existing?.version ?? 0,
        )
        .catch(() => undefined);
    }
    return { ok: true, deferred: true };
  }

  async confirmPlatformLogin(
    rawKey: string,
    platform: SocialPlatformTab,
    userId?: string,
  ): Promise<{
    ok: true;
    platform: SocialPlatformTab;
    detectedAuthenticated: SocialPlatformTab[];
    connectedPlatforms: SocialPlatformTab[];
    identity?: DiscoveredPlatformIdentity;
  }> {
    const key = validateProfileKey(rawKey);
    const label = platform === 'linkedin' ? 'LinkedIn' : platform === 'x' ? 'X' : 'Instagram';
    if (!this.active.has(key)) {
      await this.acquire(key);
    }
    const entry = this.active.get(key);
    const detectedAuthenticated = entry?.handle.detectAuthenticatedPlatforms
      ? await entry.handle.detectAuthenticatedPlatforms()
      : [];
    if (!detectedAuthenticated.includes(platform)) {
      throw new Error(`Please finish signing in to ${label} in the browser view above first.`);
    }

    const fallbackIdentity: DiscoveredPlatformIdentity =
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
    const identity = entry?.handle.discoverPlatformIdentity
      ? await entry.handle.discoverPlatformIdentity(platform).catch(() => fallbackIdentity)
      : fallbackIdentity;

    const docs = this.getDocuments?.();
    let existingAccounts: ConnectedSocialAccount[] = [];
    let existingVersion = 0;
    if (docs && userId) {
      const record = await docs
        .get<{ accounts?: ConnectedSocialAccount[]; platforms?: SocialPlatformTab[] }>(
          'connected-social-platforms',
          userId,
        )
        .catch(() => null);
      existingVersion = record?.version ?? 0;
      if (Array.isArray(record?.value?.accounts)) {
        existingAccounts = record.value.accounts;
      } else if (Array.isArray(record?.value?.platforms)) {
        existingAccounts = record.value.platforms.map((p) => ({
          platform: p,
          connectedAt: new Date(this.now()).toISOString(),
          verifiedByCookie: true,
        }));
      }
    }

    const updatedAccounts = connectSocialPlatform(
      existingAccounts,
      {
        platform,
        connectedAt: new Date(this.now()).toISOString(),
        verifiedByCookie: true,
      },
      { allowIdempotentReconfirm: true },
    );
    const connectedPlatforms = updatedAccounts.map((a) => a.platform);

    if (docs && userId) {
      await docs
        .put(
          'connected-social-platforms',
          userId,
          {
            accounts: updatedAccounts,
            platforms: connectedPlatforms,
            updatedAt: new Date(this.now()).toISOString(),
          },
          existingVersion,
        )
        .catch(() => undefined);
    }

    await this.onPlatformConnected?.({
      platform,
      profileKey: key,
      identity,
    });

    return {
      ok: true,
      platform,
      detectedAuthenticated,
      connectedPlatforms,
      identity,
    };
  }

  async logoutPlatform(
    rawKey: string,
    platform: SocialPlatformTab,
    userId?: string,
  ): Promise<{ ok: true; platform: SocialPlatformTab; connectedPlatforms: SocialPlatformTab[] }> {
    const key = validateProfileKey(rawKey);
    const wasActive = this.active.has(key);
    if (!wasActive) await this.acquire(key);
    const entry = this.active.get(key);
    if (entry?.handle.logoutPlatform) {
      await entry.handle.logoutPlatform(platform);
    }
    if (!wasActive) {
      await this.evict(key);
    }

    const docs = this.getDocuments?.();
    let existingAccounts: ConnectedSocialAccount[] = [];
    let existingVersion = 0;
    if (docs && userId) {
      const record = await docs
        .get<{ accounts?: ConnectedSocialAccount[]; platforms?: SocialPlatformTab[] }>(
          'connected-social-platforms',
          userId,
        )
        .catch(() => null);
      existingVersion = record?.version ?? 0;
      if (Array.isArray(record?.value?.accounts)) {
        existingAccounts = record.value.accounts;
      } else if (Array.isArray(record?.value?.platforms)) {
        existingAccounts = record.value.platforms.map((p) => ({
          platform: p,
          connectedAt: new Date(this.now()).toISOString(),
          verifiedByCookie: true,
        }));
      }
      const nextAccounts = disconnectSocialPlatform(existingAccounts, platform);
      const connectedPlatforms = nextAccounts.map((a) => a.platform);
      await docs
        .put(
          'connected-social-platforms',
          userId,
          {
            accounts: nextAccounts,
            platforms: connectedPlatforms,
            updatedAt: new Date(this.now()).toISOString(),
          },
          existingVersion,
        )
        .catch(() => undefined);
      await this.onPlatformDisconnected?.({ platform, profileKey: key });
      return { ok: true, platform, connectedPlatforms };
    }
    await this.onPlatformDisconnected?.({ platform, profileKey: key });
    return { ok: true, platform, connectedPlatforms: [] };
  }

  subscribeFrames(rawKey: string, listener: (base64: string) => void): () => void {
    const key = validateProfileKey(rawKey);
    let subs = this.frameSubscribers.get(key);
    if (!subs) {
      subs = new Set();
      this.frameSubscribers.set(key, subs);
    }
    subs.add(listener);
    return () => {
      const current = this.frameSubscribers.get(key);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) this.frameSubscribers.delete(key);
    };
  }

  async getActivity(rawKey: string): Promise<{
    profileKey: string;
    mode: ProfileMode;
    activePlatform: string;
    googleBrowserSignedIn: boolean;
    accessBlocked: boolean;
    detectedPlatforms: SocialPlatformTab[];
    activity: NavigationActivity[];
  }> {
    const key = validateProfileKey(rawKey);
    const entry = this.active.get(key);
    if (!entry) {
      return {
        profileKey: key,
        mode: 'cold',
        activePlatform: 'general',
        googleBrowserSignedIn: false,
        accessBlocked: false,
        detectedPlatforms: [],
        activity: [],
      };
    }
    const [detectedPlatforms, googleBrowserSignedIn, accessBlocked] = await Promise.all([
      entry.handle.detectAuthenticatedPlatforms
        ? entry.handle.detectAuthenticatedPlatforms()
        : Promise.resolve([]),
      entry.handle.detectGoogleBrowserSignedIn
        ? entry.handle.detectGoogleBrowserSignedIn()
        : Promise.resolve(false),
      entry.handle.detectAccessBlocked
        ? entry.handle.detectAccessBlocked().catch(() => false)
        : Promise.resolve(false),
    ]);
    return {
      profileKey: key,
      mode: entry.mode,
      activePlatform: entry.handle.getActivePlatform?.() ?? 'general',
      googleBrowserSignedIn,
      accessBlocked,
      detectedPlatforms,
      activity: entry.handle.getRecentActivity?.() ?? [],
    };
  }

  getFrame(rawKey: string): {
    profileKey: string;
    mode: ProfileMode;
    frame?: string;
    currentUrl?: string;
    hitlReason?: HitlReason;
    hitlMessage?: string;
    pendingForm?: PendingFormRequest;
  } {
    const key = validateProfileKey(rawKey);
    const entry = this.active.get(key);
    if (!entry) {
      return { profileKey: key, mode: 'cold' };
    }
    return {
      profileKey: key,
      mode: entry.mode,
      frame: entry.handle.frame(),
      currentUrl: entry.handle.currentUrl(),
      hitlReason: entry.hitlReason,
      hitlMessage: entry.hitlMessage,
      pendingForm: entry.pendingForm,
    };
  }

  async hibernate(rawKey: string): Promise<void> {
    const key = validateProfileKey(rawKey);
    await this.evict(key);
  }

  private async evict(key: string): Promise<void> {
    const entry = this.active.get(key);
    if (!entry) return;
    entry.mode = 'evicting';
    this.active.delete(key);
    this.knownCold.add(key);
    this.evictions += 1;
    await entry.handle.close().catch(() => undefined);
  }

  async reapIdle(): Promise<string[]> {
    const cutoff = this.now() - this.idleTtlMs;
    const stale: string[] = [];
    for (const entry of this.active.values()) {
      if (entry.mode === 'headless' && !entry.pinnedByRun && entry.lastActivityAt <= cutoff) {
        stale.push(entry.profileKey);
      }
    }
    for (const key of stale) {
      await this.evict(key);
    }
    return stale;
  }

  snapshot(): PoolSnapshot {
    const sample = this.sampleMemory();
    const pressure = checkMemoryPressure(sample, this.memoryLimits);
    const mem = process.memoryUsage();
    return {
      activeCount: this.active.size,
      maxActiveProfiles: this.maxActiveProfiles,
      idleTtlMs: this.idleTtlMs,
      evictions: this.evictions,
      coldProfiles: [...this.knownCold].filter((k) => !this.active.has(k)).sort(),
      memory: {
        rssMb: sample.rssMb,
        heapUsedMb: Math.round(mem.heapUsed / (1024 * 1024)),
        freeMemRatio: Number(sample.freeMemRatio.toFixed(3)),
        underPressure: pressure.underPressure,
        ...(pressure.reason ? { pressureReason: pressure.reason } : {}),
      },
      profiles: [...this.active.values()].map((e) => this.toSnapshot(e)),
    };
  }

  private toSnapshot(entry: ActiveProfileEntry): ProfileSnapshot {
    return {
      profileKey: entry.profileKey,
      mode: entry.mode,
      viewerCount: entry.viewerCount,
      pinnedByRun: entry.pinnedByRun,
      streaming: entry.handle.isViewing(),
      currentUrl: entry.handle.currentUrl(),
      ...(entry.hitlReason ? { hitlReason: entry.hitlReason } : {}),
      ...(entry.hitlMessage ? { hitlMessage: entry.hitlMessage } : {}),
      ...(entry.pendingForm ? { pendingForm: entry.pendingForm } : {}),
      lastActivityAt: new Date(entry.lastActivityAt).toISOString(),
      launchedAt: new Date(entry.launchedAt).toISOString(),
    };
  }

  async closeAll(): Promise<void> {
    this.stopReaper();
    const keys = [...this.active.keys()];
    await Promise.all(keys.map((k) => this.evict(k)));
    this.frameSubscribers.clear();
  }
}
