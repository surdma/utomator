import { EventEmitter } from 'node:events';
import type { AddressInfo } from 'node:net';
import { describe, expect, test } from 'vitest';
import { createBrowserWorkerServer } from '../../../../apps/engine/server.mjs';
import { RemoteBrowserWorkerClient } from '../../src/infrastructure/browser/remote-worker-client.js';

interface FakeContextRecord {
  options: Record<string, unknown>;
  closed: boolean;
  viewport: { width: number; height: number };
  url: string;
  cdpCommands: Array<{ method: string; params: Record<string, unknown> }>;
  screencastActive: boolean;
  emitFrame: (base64: string) => void;
}

function createFakeBrowserDriver() {
  let launchCount = 0;
  let browserClosed = false;
  const contexts: FakeContextRecord[] = [];
  const fakeJpegBase64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x10, 0x20, 0xff, 0xd9]).toString(
    'base64',
  );

  const browserDriver = {
    async launchBrowser() {
      launchCount += 1;
      return {
        async newContext(options: Record<string, unknown>) {
          const initialViewport = (options.viewport as { width: number; height: number }) ?? {
            width: 1366,
            height: 850,
          };
          const emitter = new EventEmitter();
          const record: FakeContextRecord = {
            options,
            closed: false,
            viewport: { ...initialViewport },
            url: 'about:blank',
            cdpCommands: [],
            screencastActive: false,
            emitFrame: (data: string) => {
              emitter.emit('Page.screencastFrame', { data, sessionId: 1 });
            },
          };
          contexts.push(record);

          const fakeCdp = {
            on(event: string, listener: (...args: unknown[]) => void) {
              emitter.on(event, listener);
            },
            off(event: string, listener: (...args: unknown[]) => void) {
              emitter.off(event, listener);
            },
            async send(method: string, params: Record<string, unknown> = {}) {
              record.cdpCommands.push({ method, params });
              if (method === 'Page.startScreencast') {
                record.screencastActive = true;
                setTimeout(() => record.emitFrame(fakeJpegBase64), 5);
              }
              if (method === 'Page.stopScreencast') {
                record.screencastActive = false;
              }
              if (method === 'Page.captureScreenshot') {
                return { data: fakeJpegBase64 };
              }
              return {};
            },
            async detach() {},
          };

          const fakePage = {
            isClosed: () => record.closed,
            url: () => record.url,
            async goto(nextUrl: string) {
              record.url = nextUrl;
            },
            async setViewportSize(size: { width: number; height: number }) {
              record.viewport = { ...size };
            },
            setDefaultTimeout() {},
          };

          return {
            async newPage() {
              return fakePage;
            },
            async newCDPSession() {
              return fakeCdp;
            },
            async storageState() {
              return (
                (options.storageState as Record<string, unknown>) ?? {
                  cookies: [{ name: 'exported', value: `val-${contexts.indexOf(record)}` }],
                  origins: [],
                }
              );
            },
            async close() {
              record.closed = true;
            },
          };
        },
        async close() {
          browserClosed = true;
        },
      };
    },
  };

  return {
    browserDriver,
    getLaunchCount: () => launchCount,
    isBrowserClosed: () => browserClosed,
    contexts,
  };
}

describe('shared single-Chrome engine server & RemoteBrowserWorkerClient', () => {
  test('lazily boots one Chrome for multiple isolated contexts, hydrates/exports storageState, streams video, switches viewport, and enforces LRU eviction', async () => {
    const token = 'test-worker-secret-token-123456';
    const evicted: Array<{ key: string; state: unknown }> = [];
    let vncStarts = 0;
    let vncStops = 0;
    const fake = createFakeBrowserDriver();
    const worker = createBrowserWorkerServer({
      token,
      browserDriver: fake.browserDriver,
      vncDriver: {
        async start() {
          vncStarts += 1;
          return {
            async stop() {
              vncStops += 1;
            },
          };
        },
      },
      enableVnc: false,
      maxContexts: 2,
      idleTtlMs: 60_000,
      onEvict: async (key: string, storageState: unknown) => {
        evicted.push({ key, state: storageState });
      },
    });

    await new Promise<void>((resolve) => worker.server.listen(0, '127.0.0.1', resolve));
    const port = (worker.server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      // Idle container runs zero Chrome processes, zero VNC processes, and zero contexts
      const health = await fetch(`${baseUrl}/health`).then((r) => r.json());
      expect(health.status).toBe('ok');
      expect(health.browserRunning).toBe(false);
      expect(health.vncRunning).toBe(false);
      expect(health.activeContexts).toBe(0);
      expect(health.maxContexts).toBe(2);
      expect(fake.getLaunchCount()).toBe(0);
      expect(vncStarts).toBe(0);

      // Lightweight on-demand VNC toggle (authenticated)
      const vncUnauth = await fetch(`${baseUrl}/vnc/start`, { method: 'POST' });
      expect(vncUnauth.status).toBe(401);
      const vncStart = await fetch(`${baseUrl}/vnc/start`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
      }).then((r) => r.json());
      expect(vncStart).toEqual({ ok: true, vncRunning: true, vncPort: 5900 });
      expect(vncStarts).toBe(1);
      const vncStop = await fetch(`${baseUrl}/vnc/stop`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
      }).then((r) => r.json());
      expect(vncStop).toEqual({ ok: true, vncRunning: false });
      expect(vncStops).toBe(1);

      // Missing/wrong bearer token rejected with 401
      const unauth = await fetch(`${baseUrl}/sessions/acct-1/start`, { method: 'POST' });
      expect(unauth.status).toBe(401);
      const wrong = await fetch(`${baseUrl}/sessions/acct-1/start`, {
        method: 'POST',
        headers: { authorization: 'Bearer wrong-token' },
      });
      expect(wrong.status).toBe(401);

      const client = new RemoteBrowserWorkerClient({ baseUrl, token });
      const initialState = {
        cookies: [{ name: 'auth_token', value: 'tok1', domain: '.x.com', path: '/' }],
        origins: [],
      };

      // Start acct-1 in mobile preset with hydrated storageState
      const s1 = await client.startSession('acct-1', {
        url: 'https://x.com/home',
        viewportPreset: 'mobile',
        storageState: initialState,
      });
      expect(s1.viewportPreset).toBe('mobile');
      expect(s1.width).toBe(430);
      expect(s1.height).toBe(780);

      // Start acct-2 in desktop preset -> STILL EXACTLY ONE shared Chrome launched
      const s2 = await client.startSession('acct-2', {
        url: 'https://www.linkedin.com/feed/',
        viewportPreset: 'desktop',
      });
      expect(s2.viewportPreset).toBe('desktop');
      expect(s2.width).toBe(1366);
      expect(s2.height).toBe(850);
      expect(fake.getLaunchCount()).toBe(1);

      // Verify per-context isolation options passed to Playwright
      expect(fake.contexts[0]?.options.viewport).toEqual({ width: 430, height: 780 });
      expect(fake.contexts[0]?.options.isMobile).toBe(true);
      expect(fake.contexts[0]?.options.hasTouch).toBe(true);
      expect(fake.contexts[0]?.options.storageState).toEqual(initialState);

      expect(fake.contexts[1]?.options.viewport).toEqual({ width: 1366, height: 850 });
      expect(fake.contexts[1]?.options.isMobile).toBe(false);
      expect(fake.contexts[1]?.options.hasTouch).toBe(false);

      // Binary video stream delivers [uint32BE len][raw JPEG bytes]
      const videoRes = await client.openVideoStream('acct-1');
      expect(videoRes.status).toBe(200);
      expect(videoRes.headers.get('content-type')).toBe('application/octet-stream');
      const reader = videoRes.body!.getReader();
      const firstChunk = await reader.read();
      await reader.cancel();
      expect(firstChunk.value).toBeTruthy();
      const buf = Buffer.from(firstChunk.value!);
      expect(buf.readUInt32BE(0)).toBe(8);
      expect(buf[4]).toBe(0xff);
      expect(buf[5]).toBe(0xd8);

      // Live viewport switch acct-1 mobile -> desktop
      const resized = await client.setViewport('acct-1', 'desktop');
      expect(resized).toEqual({ ok: true, preset: 'desktop', width: 1366, height: 850 });
      expect(fake.contexts[0]?.viewport).toEqual({ width: 1366, height: 850 });

      // Batched input dispatches sequentially via CDP
      await client.sendInputBatch('acct-1', [
        { kind: 'pointer', phase: 'down', x: 50, y: 80, button: 'left', buttons: 1 },
        { kind: 'pointer', phase: 'up', x: 50, y: 80, button: 'left', buttons: 0 },
      ]);
      const mouseCommands = fake.contexts[0]?.cdpCommands.filter(
        (c) => c.method === 'Input.dispatchMouseEvent',
      );
      expect(mouseCommands).toHaveLength(2);
      expect(mouseCommands?.[0]?.params.type).toBe('mousePressed');
      expect(mouseCommands?.[1]?.params.type).toBe('mouseReleased');

      // acct-1 was just used (video, viewport, input), so acct-2 is least recently used (LRU).
      // Starting acct-3 must evict acct-2 while keeping acct-1 active.
      await new Promise((resolve) => setTimeout(resolve, 25));
      await client.startSession('acct-3', { url: 'https://www.instagram.com/' });
      expect(evicted).toHaveLength(1);
      expect(evicted[0]?.key).toBe('acct-2');
      expect(evicted[0]?.state).toBeTruthy();
      expect(fake.contexts[1]?.closed).toBe(true);
      expect(fake.contexts[0]?.closed).toBe(false);

      const midHealth = await fetch(`${baseUrl}/health`).then((r) => r.json());
      expect(midHealth.activeContexts).toBe(2);
      expect(midHealth.browserRunning).toBe(true);

      // Stopping acct-1 exports hydrated storageState and closes only that context
      const stopped = await client.stopSession('acct-1');
      expect(stopped.ok).toBe(true);
      expect(stopped.storageState).toEqual(initialState);
      expect(fake.contexts[0]?.closed).toBe(true);
    } finally {
      await worker.close();
    }
    expect(fake.isBrowserClosed()).toBe(true);
  });
});
