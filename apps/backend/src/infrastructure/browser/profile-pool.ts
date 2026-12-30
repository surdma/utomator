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
import { runtimePath } from '../runtime/paths.js';
import type { CredentialVault } from './credential-vault.js';
import { detectHitlRequirement, type PageInspection } from './hitl-detector.js';
import { BrowserSession } from './session.js';
import type { BrokerInput } from './streaming-signin.js';

export interface ManagedBrowserHandle {
  isViewing(): boolean;
  beginView(): Promise<void>;
  endView(): Promise<void>;
  frame(): string | undefined;
  currentUrl(): string | undefined;
  navigate(url: string): Promise<void>;
  relay(input: BrokerInput): Promise<void>;
  inspectPage(): Promise<PageInspection>;
  fillForm(values: Record<string, string>, submit?: boolean): Promise<void>;
  close(): Promise<void>;
}

export interface BrowserProfilePoolOptions {
  ownerId?: string;
  maxActiveProfiles?: number;
  idleTtlMs?: number;
  memoryLimits?: MemoryLimits;
  vault?: CredentialVault;
  now?: () => number;
  sampleMemory?: () => MemorySample;
  launchProfile?: (profileKey: string) => Promise<ManagedBrowserHandle>;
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
  readonly vault?: CredentialVault;

  private readonly active = new Map<string, ActiveProfileEntry>();
  private readonly launching = new Map<string, Promise<ActiveProfileEntry>>();
  private readonly knownCold = new Set<string>();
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
    this.launchProfile =
      options.launchProfile ?? ((key) => createRealBrowserHandle(this.ownerId, key));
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
  }
}
