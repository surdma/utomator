import type { ManagedBrowserHandle } from './profile-pool.js';
import {
  GOOGLE_ADD_ACCOUNT_URL,
  GOOGLE_LOGIN_URL,
  PLATFORM_LOGIN_URLS,
  VIEWPORT_PRESETS,
  type ViewportPreset,
} from './session.js';
import type { BrowserStorageState, StorageStateVault } from './storage-state-vault.js';
import type { BrokerInput } from './streaming-signin.js';

export type WorkerSessionMode = 'manual-login' | 'automation';

export interface WorkerSessionInfo {
  profileKey: string;
  mode?: WorkerSessionMode;
  url?: string;
  viewportPreset?: ViewportPreset;
  width?: number;
  height?: number;
  display?: string;
  cdpPort?: number;
}

/**
 * HTTP client for the dedicated internal Docker `engine` service
 * (single shared genuine Google Chrome + isolated per-user BrowserContexts +
 * binary JPEG CDP screencast stream).
 */
export class RemoteBrowserWorkerClient {
  private readonly baseUrl: string;
  private readonly token: string;

  constructor(options: { baseUrl: string; token: string }) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.token = options.token;
  }

  private headers(hasJson = false): Record<string, string> {
    return {
      authorization: `Bearer ${this.token}`,
      ...(hasJson ? { 'content-type': 'application/json' } : {}),
    };
  }

  private async requestJson<T>(path: string, init: RequestInit = {}): Promise<T> {
    const response = await fetch(`${this.baseUrl}${path}`, {
      ...init,
      headers: {
        ...this.headers(Boolean(init.body)),
        ...(init.headers as Record<string, string> | undefined),
      },
    });
    const data = (await response.json().catch(() => ({}))) as T & { error?: string };
    if (!response.ok) {
      throw new Error(data.error || `Browser worker request failed (${response.status})`);
    }
    return data;
  }

  startSession(
    profileKey: string,
    options: {
      mode?: WorkerSessionMode;
      url?: string;
      viewportPreset?: ViewportPreset;
      storageState?: BrowserStorageState | null;
    } = {},
  ): Promise<WorkerSessionInfo> {
    return this.requestJson<WorkerSessionInfo>(
      `/sessions/${encodeURIComponent(profileKey)}/start`,
      {
        method: 'POST',
        body: JSON.stringify({
          mode: options.mode ?? 'manual-login',
          url: options.url ?? 'about:blank',
          ...(options.viewportPreset ? { viewportPreset: options.viewportPreset } : {}),
          ...(options.storageState ? { storageState: options.storageState } : {}),
        }),
      },
    );
  }

  setViewport(
    profileKey: string,
    preset: ViewportPreset,
  ): Promise<{ ok: true; preset: ViewportPreset; width: number; height: number }> {
    return this.requestJson<{ ok: true; preset: ViewportPreset; width: number; height: number }>(
      `/sessions/${encodeURIComponent(profileKey)}/viewport`,
      { method: 'POST', body: JSON.stringify({ preset }) },
    );
  }

  navigate(profileKey: string, url: string): Promise<{ ok: true; url: string }> {
    return this.requestJson<{ ok: true; url: string }>(
      `/sessions/${encodeURIComponent(profileKey)}/navigate`,
      { method: 'POST', body: JSON.stringify({ url }) },
    );
  }

  switchMode(profileKey: string, mode: WorkerSessionMode, url?: string): Promise<WorkerSessionInfo> {
    return this.requestJson<WorkerSessionInfo>(
      `/sessions/${encodeURIComponent(profileKey)}/mode`,
      { method: 'POST', body: JSON.stringify({ mode, ...(url ? { url } : {}) }) },
    );
  }

  sendInputBatch(profileKey: string, events: BrokerInput[]): Promise<{ ok: true }> {
    return this.requestJson<{ ok: true }>(
      `/sessions/${encodeURIComponent(profileKey)}/input`,
      { method: 'POST', body: JSON.stringify({ events }) },
    );
  }

  stopSession(
    profileKey: string,
  ): Promise<{ ok: true; profileKey?: string; storageState?: BrowserStorageState | null }> {
    return this.requestJson<{
      ok: true;
      profileKey?: string;
      storageState?: BrowserStorageState | null;
    }>(`/sessions/${encodeURIComponent(profileKey)}/stop`, { method: 'POST' });
  }

  openVideoStream(profileKey: string, signal?: AbortSignal): Promise<Response> {
    return fetch(`${this.baseUrl}/sessions/${encodeURIComponent(profileKey)}/video`, {
      method: 'GET',
      headers: this.headers(false),
      signal,
    });
  }
}

export async function createRemoteWorkerHandle(
  client: RemoteBrowserWorkerClient,
  profileKey: string,
  options: {
    storageStateVault?: StorageStateVault;
    initialPreset?: ViewportPreset;
  } = {},
): Promise<ManagedBrowserHandle> {
  const savedState = options.storageStateVault
    ? await options.storageStateVault.load(profileKey).catch(() => null)
    : null;
  let viewportPreset: ViewportPreset = options.initialPreset ?? 'desktop';
  await client.startSession(profileKey, {
    mode: 'manual-login',
    url: 'about:blank',
    viewportPreset,
    ...(savedState ? { storageState: savedState } : {}),
  });

  let viewing = false;
  let currentUrl = 'about:blank';
  let activePlatform = 'general';
  let latestFrame: string | undefined;
  let streamAbort: AbortController | null = null;
  const listeners = new Set<(base64: string) => void>();

  const startVideoPump = () => {
    if (streamAbort) return;
    streamAbort = new AbortController();
    const signal = streamAbort.signal;
    void (async () => {
      try {
        const response = await client.openVideoStream(profileKey, signal);
        if (!response.ok || !response.body) return;
        const reader = response.body.getReader();
        let buffer = Buffer.alloc(0);
        while (!signal.aborted) {
          const { done, value } = await reader.read();
          if (done || signal.aborted) break;
          if (!value || value.byteLength === 0) continue;
          buffer = Buffer.concat([buffer, Buffer.from(value)]);
          while (buffer.byteLength >= 4) {
            const len = buffer.readUInt32BE(0);
            if (len === 0 || len > 10 * 1024 * 1024) {
              buffer = Buffer.alloc(0);
              break;
            }
            if (buffer.byteLength < 4 + len) break;
            const jpeg = buffer.subarray(4, 4 + len);
            buffer = buffer.subarray(4 + len);
            const b64 = jpeg.toString('base64');
            latestFrame = b64;
            for (const fn of listeners) {
              try {
                fn(b64);
              } catch {
                /* ignore slow consumer */
              }
            }
          }
        }
      } catch {
        /* stream ended or aborted */
      }
    })();
  };

  const stopVideoPump = () => {
    streamAbort?.abort();
    streamAbort = null;
  };

  return {
    isViewing: () => viewing,
    beginView: async () => {
      viewing = true;
      startVideoPump();
    },
    endView: async () => {
      viewing = false;
      stopVideoPump();
    },
    frame: () => latestFrame,
    currentUrl: () => currentUrl,
    navigate: async (url: string) => {
      currentUrl = url;
      await client.navigate(profileKey, url);
    },
    relay: async (input: BrokerInput) => {
      await client.sendInputBatch(profileKey, [input]);
    },
    relayBatch: async (events: BrokerInput[]) => {
      await client.sendInputBatch(profileKey, events);
    },
    inspectPage: async () => ({ url: currentUrl, title: '', bodyText: '', inputs: [] }),
    fillForm: async (values: Record<string, string>) => {
      const events: BrokerInput[] = Object.values(values)
        .filter(Boolean)
        .map((text) => ({ kind: 'text', text }));
      if (events.length > 0) await client.sendInputBatch(profileKey, events);
    },
    openPlatformTab: async (platform) => {
      activePlatform = platform;
      currentUrl = PLATFORM_LOGIN_URLS[platform];
      await client.navigate(profileKey, currentUrl);
    },
    openGoogleTab: async (opts) => {
      activePlatform = 'google';
      currentUrl = opts?.addAnother
        ? GOOGLE_ADD_ACCOUNT_URL
        : opts?.emailHint?.trim()
          ? `${GOOGLE_LOGIN_URL}?Email=${encodeURIComponent(opts.emailHint.trim())}`
          : GOOGLE_LOGIN_URL;
      await client.navigate(profileKey, currentUrl);
    },
    getActivePlatform: () => activePlatform,
    getViewportPreset: () => viewportPreset,
    setViewportPreset: async (preset: ViewportPreset) => {
      viewportPreset = preset;
      const res = await client.setViewport(profileKey, preset);
      return { preset: res.preset, width: res.width, height: res.height };
    },
    subscribeFrames: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    close: async () => {
      viewing = false;
      stopVideoPump();
      listeners.clear();
      const stopped = await client.stopSession(profileKey).catch(() => null);
      if (stopped?.storageState && options.storageStateVault) {
        await options.storageStateVault.save(profileKey, stopped.storageState).catch(() => undefined);
      }
      void VIEWPORT_PRESETS;
    },
  };
}
