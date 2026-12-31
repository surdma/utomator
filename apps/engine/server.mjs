import { spawn } from 'node:child_process';
import { timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import { pathToFileURL } from 'node:url';

const PROFILE_KEY_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,79}$/;

export const VIEWPORT_PRESETS = {
  mobile: {
    preset: 'mobile',
    width: 430,
    height: 780,
    isMobile: true,
    hasTouch: true,
    deviceScaleFactor: 2,
    userAgent:
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/126.0.6478.108 Mobile/15E148 Safari/604.1',
  },
  desktop: {
    preset: 'desktop',
    width: 1366,
    height: 850,
    isMobile: false,
    hasTouch: false,
    deviceScaleFactor: 1,
  },
};

function resolvePreset(raw) {
  return raw === 'mobile' ? VIEWPORT_PRESETS.mobile : VIEWPORT_PRESETS.desktop;
}

function validateProfileKey(raw) {
  const key = String(raw || '').trim();
  if (!key || key.includes('..') || !PROFILE_KEY_RE.test(key)) {
    throw new Error('Invalid browser profile key');
  }
  return key;
}

function encodeBinaryFrame(jpegBuffer) {
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32BE(jpegBuffer.byteLength, 0);
  return Buffer.concat([header, jpegBuffer]);
}

function createLatestFrameWriter(writeChunk, onDrain) {
  let waitingDrain = false;
  let pending = null;
  let closed = false;

  const flush = () => {
    if (closed) {
      pending = null;
      return;
    }
    waitingDrain = false;
    if (!pending) return;
    const next = pending;
    pending = null;
    if (!writeChunk(next)) {
      waitingDrain = true;
      onDrain(flush);
    }
  };

  return {
    push(chunk) {
      if (closed) return;
      if (waitingDrain) {
        pending = chunk;
        return;
      }
      if (!writeChunk(chunk)) {
        waitingDrain = true;
        onDrain(flush);
      }
    },
    close() {
      closed = true;
      pending = null;
    },
  };
}

function mapKeyCode(code) {
  const map = {
    Backspace: { key: 'Backspace', keyCode: 8 },
    Tab: { key: 'Tab', keyCode: 9 },
    Enter: { key: 'Enter', keyCode: 13 },
    Escape: { key: 'Escape', keyCode: 27 },
    Space: { key: ' ', keyCode: 32 },
    ArrowLeft: { key: 'ArrowLeft', keyCode: 37 },
    ArrowUp: { key: 'ArrowUp', keyCode: 38 },
    ArrowRight: { key: 'ArrowRight', keyCode: 39 },
    ArrowDown: { key: 'ArrowDown', keyCode: 40 },
    Delete: { key: 'Delete', keyCode: 46 },
    Home: { key: 'Home', keyCode: 36 },
    End: { key: 'End', keyCode: 35 },
    PageUp: { key: 'PageUp', keyCode: 33 },
    PageDown: { key: 'PageDown', keyCode: 34 },
  };
  if (map[code]) return map[code];
  const letter = /^Key([A-Z])$/.exec(code)?.[1];
  if (letter) return { key: letter.toLowerCase(), keyCode: letter.charCodeAt(0) };
  const digit = /^Digit([0-9])$/.exec(code)?.[1];
  if (digit) return { key: digit, keyCode: digit.charCodeAt(0) };
  return { key: code || 'Unidentified', keyCode: 0 };
}

function mouseButtonBit(button) {
  return button === 'right' ? 2 : button === 'middle' ? 4 : 1;
}

async function dispatchCdpEvents(cdp, events) {
  for (const event of events) {
    if (!event || typeof event !== 'object') continue;
    if (event.kind === 'pointer') {
      const x = Math.round(Number(event.x) || 0);
      const y = Math.round(Number(event.y) || 0);
      const button =
        event.button === 'right' ? 'right' : event.button === 'middle' ? 'middle' : 'left';
      const buttons =
        typeof event.buttons === 'number'
          ? event.buttons
          : event.phase === 'up'
            ? 0
            : mouseButtonBit(button);
      if (event.phase === 'down') {
        await cdp
          .send('Input.dispatchMouseEvent', {
            type: 'mousePressed',
            x,
            y,
            button,
            buttons,
            clickCount: 1,
          })
          .catch(() => undefined);
      } else if (event.phase === 'up') {
        await cdp
          .send('Input.dispatchMouseEvent', {
            type: 'mouseReleased',
            x,
            y,
            button,
            buttons,
            clickCount: 1,
          })
          .catch(() => undefined);
      } else {
        await cdp
          .send('Input.dispatchMouseEvent', {
            type: 'mouseMoved',
            x,
            y,
            button: 'none',
            buttons,
          })
          .catch(() => undefined);
      }
    } else if (event.kind === 'wheel') {
      const x = Math.round(Number(event.x) || 0);
      const y = Math.round(Number(event.y) || 0);
      await cdp
        .send('Input.dispatchMouseEvent', {
          type: 'mouseWheel',
          x,
          y,
          deltaX: Number(event.deltaX) || 0,
          deltaY: Number(event.deltaY) || 0,
        })
        .catch(() => undefined);
    } else if (event.kind === 'text' && typeof event.text === 'string' && event.text.length > 0) {
      await cdp.send('Input.insertText', { text: event.text }).catch(() => undefined);
    } else if (event.kind === 'key') {
      const info = mapKeyCode(event.code);
      if (event.phase === 'down' && typeof event.text === 'string' && event.text.length === 1) {
        await cdp
          .send('Input.dispatchKeyEvent', {
            type: 'keyDown',
            code: event.code,
            key: event.text,
            text: event.text,
            windowsVirtualKeyCode: info.keyCode,
          })
          .catch(() => undefined);
      } else {
        await cdp
          .send('Input.dispatchKeyEvent', {
            type: event.phase === 'up' ? 'keyUp' : 'rawKeyDown',
            code: event.code,
            key: info.key,
            windowsVirtualKeyCode: info.keyCode,
          })
          .catch(() => undefined);
      }
    }
  }
}

/**
 * Default Linux single-Chrome driver: lazily starts ONE Xvfb (:99) and ONE
 * genuine Google Chrome process shared by all isolated per-user BrowserContexts.
 */
function createPlaywrightBrowserDriver() {
  let xvfbProc = null;

  const ensureDisplay = async () => {
    if (process.platform !== 'linux' || process.env.DISPLAY?.trim()) return;
    if (xvfbProc) return;
    xvfbProc = spawn(
      'Xvfb',
      [':99', '-screen', '0', '1366x850x24', '-ac', '-nolisten', 'tcp'],
      { stdio: 'ignore' },
    );
    process.env.DISPLAY = ':99';
    xvfbProc.once('exit', () => {
      xvfbProc = null;
    });
    await new Promise((resolve) => setTimeout(resolve, 250));
  };

  return {
    ensureDisplay,
    async launchBrowser() {
      await ensureDisplay();
      const { chromium } = await import('playwright-core');
      const executablePath = process.env.CHROME_BIN || '/usr/bin/google-chrome-stable';
      const browser = await chromium.launch({
        executablePath,
        headless: process.platform === 'linux' && !process.env.DISPLAY?.trim(),
        args: [
          '--no-first-run',
          '--no-default-browser-check',
          '--disable-dev-shm-usage',
          '--disable-backgrounding-occluded-windows',
          '--disable-renderer-backgrounding',
          '--disable-blink-features=AutomationControlled',
          '--window-position=0,0',
          '--window-size=1366,850',
        ],
      });
      const origClose = browser.close.bind(browser);
      browser.close = async () => {
        await origClose().catch(() => undefined);
        if (xvfbProc) {
          try {
            xvfbProc.kill('SIGTERM');
          } catch {
            /* ignore */
          }
          xvfbProc = null;
        }
      };
      return browser;
    },
  };
}

/**
 * Lightweight on-demand x11vnc driver. Consumes 0 RAM/CPU when stopped.
 * Uses `-passwd` when VNC_PASSWORD is set; otherwise binds `-localhost -nopw`.
 */
function createX11VncDriver() {
  return {
    async start({ display = process.env.DISPLAY || ':99', port = 5900, password = '' } = {}) {
      const args = [
        '-display',
        display,
        '-rfbport',
        String(port),
        '-forever',
        '-shared',
        '-noxdamage',
      ];
      if (password) {
        args.push('-passwd', password);
      } else {
        args.push('-localhost', '-nopw');
      }
      const proc = spawn('x11vnc', args, { stdio: 'ignore' });
      return {
        stop: async () => {
          try {
            proc.kill('SIGTERM');
          } catch {
            /* ignore */
          }
        },
      };
    },
  };
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.byteLength;
      if (total > 4 * 1024 * 1024) {
        reject(new Error('Payload too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (total === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('Invalid JSON payload'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, data) {
  const payload = JSON.stringify(data);
  res.writeHead(status, {
    'content-type': 'application/json',
    'cache-control': 'no-store',
  });
  res.end(payload);
}

function verifyBearer(req, expectedToken) {
  if (!expectedToken) return false;
  const header = req.headers.authorization || '';
  if (!header.startsWith('Bearer ')) return false;
  const provided = Buffer.from(header.slice(7));
  const expected = Buffer.from(expectedToken);
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}

export function createBrowserWorkerServer({
  token = process.env.UTOMATOR_BROWSER_WORKER_TOKEN || '',
  browserDriver = createPlaywrightBrowserDriver(),
  vncDriver = createX11VncDriver(),
  enableVnc = process.env.ENABLE_VNC === 'true',
  vncPort = Number(process.env.VNC_PORT || 5900),
  vncPassword = process.env.VNC_PASSWORD?.trim() || '',
  maxContexts = Number(process.env.MAX_CONTEXTS_PER_WORKER || 25),
  idleTtlMs = Number(process.env.WORKER_IDLE_TTL_MS || 60_000),
  onEvict = async () => undefined,
} = {}) {
  const sessions = new Map();
  let sharedBrowser = null;
  let browserPromise = null;
  let vncHandle = null;

  const startVnc = async () => {
    if (vncHandle) return;
    await browserDriver.ensureDisplay?.();
    vncHandle = await vncDriver.start({
      display: process.env.DISPLAY || ':99',
      port: vncPort,
      password: vncPassword,
    });
  };

  const stopVnc = async () => {
    if (!vncHandle) return;
    const handle = vncHandle;
    vncHandle = null;
    await handle.stop?.().catch(() => undefined);
  };

  const ensureBrowser = async () => {
    if (sharedBrowser) return sharedBrowser;
    if (!browserPromise) {
      browserPromise = browserDriver
        .launchBrowser()
        .then(async (browser) => {
          sharedBrowser = browser;
          if (enableVnc) {
            await startVnc().catch(() => undefined);
          }
          return browser;
        })
        .finally(() => {
          browserPromise = null;
        });
    }
    return browserPromise;
  };

  const stopScreencast = async (entry) => {
    if (!entry.streaming) return;
    entry.streaming = false;
    if (entry.frameHandler && entry.cdp.off) {
      entry.cdp.off('Page.screencastFrame', entry.frameHandler);
    }
    entry.frameHandler = null;
    await entry.cdp.send('Page.stopScreencast').catch(() => undefined);
  };

  const startScreencast = async (entry) => {
    if (entry.streaming) return;
    entry.streaming = true;
    const preset = resolvePreset(entry.viewportPreset);

    const frameHandler = (event) => {
      if (event?.sessionId) {
        void entry.cdp
          .send('Page.screencastFrameAck', { sessionId: event.sessionId })
          .catch(() => undefined);
      }
      if (!event?.data) return;
      const jpeg = Buffer.from(event.data, 'base64');
      entry.latestFrame = jpeg;
      for (const fn of entry.frameListeners) {
        try {
          fn(jpeg);
        } catch {
          /* slow viewer must not block broadcast */
        }
      }
    };
    entry.frameHandler = frameHandler;
    entry.cdp.on('Page.screencastFrame', frameHandler);
    await entry.cdp
      .send('Page.startScreencast', {
        format: 'jpeg',
        quality: 55,
        maxWidth: preset.width,
        maxHeight: preset.height,
        everyNthFrame: 1,
      })
      .catch(() => undefined);
  };

  const stopSession = async (key, { notifyEvict = false } = {}) => {
    const entry = sessions.get(key);
    if (!entry) return { stopped: false, storageState: null };
    sessions.delete(key);
    entry.frameListeners.clear();
    await stopScreencast(entry).catch(() => undefined);
    const storageState = (await entry.context.storageState?.().catch(() => null)) ?? null;
    await entry.cdp.detach?.().catch(() => undefined);
    await entry.context.close?.().catch(() => undefined);
    if (notifyEvict) {
      await Promise.resolve(onEvict(key, storageState)).catch(() => undefined);
    }
    return { stopped: true, storageState };
  };

  const ensureCapacity = async () => {
    while (sessions.size >= maxContexts) {
      let oldestKey = null;
      let oldestAt = Number.POSITIVE_INFINITY;
      for (const [key, entry] of sessions.entries()) {
        if (entry.frameListeners.size === 0 && entry.lastActivityAt < oldestAt) {
          oldestAt = entry.lastActivityAt;
          oldestKey = key;
        }
      }
      if (!oldestKey) {
        throw Object.assign(new Error('WORKER_CAPACITY_REACHED'), { statusCode: 503 });
      }
      await stopSession(oldestKey, { notifyEvict: true });
    }
  };

  const launchContextSession = async (
    key,
    { url = 'about:blank', viewportPreset = 'desktop', storageState } = {},
  ) => {
    await ensureCapacity();
    const browser = await ensureBrowser();
    const preset = resolvePreset(viewportPreset);
    const contextOptions = {
      viewport: { width: preset.width, height: preset.height },
      isMobile: preset.isMobile,
      hasTouch: preset.hasTouch,
      deviceScaleFactor: preset.deviceScaleFactor,
      ...(preset.userAgent ? { userAgent: preset.userAgent } : {}),
      ...(storageState ? { storageState } : {}),
    };
    const context = await browser.newContext(contextOptions);
    const page = await context.newPage();
    page.setDefaultTimeout?.(15000);
    const cdp = await context.newCDPSession(page);
    if (url && /^https?:\/\//.test(url)) {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => undefined);
    }

    const entry = {
      profileKey: key,
      context,
      page,
      cdp,
      viewportPreset: preset.preset,
      url: url || 'about:blank',
      frameListeners: new Set(),
      frameHandler: null,
      streaming: false,
      latestFrame: null,
      lastActivityAt: Date.now(),
    };
    sessions.set(key, entry);
    return entry;
  };

  const reaper = setInterval(() => {
    const cutoff = Date.now() - idleTtlMs;
    for (const [key, entry] of sessions.entries()) {
      if (entry.frameListeners.size === 0 && entry.lastActivityAt <= cutoff) {
        void stopSession(key, { notifyEvict: true });
      }
    }
  }, 15_000);
  reaper.unref?.();

  const server = http.createServer(async (req, res) => {
    const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const path = parsedUrl.pathname;
    const method = (req.method || 'GET').toUpperCase();

    if (path === '/health' && method === 'GET') {
      return sendJson(res, 200, {
        status: 'ok',
        browserRunning: Boolean(sharedBrowser),
        vncRunning: Boolean(vncHandle),
        vncPort,
        activeContexts: sessions.size,
        activeSessions: sessions.size,
        maxContexts,
        memoryRssMb: Math.round(process.memoryUsage().rss / (1024 * 1024)),
      });
    }

    if (!verifyBearer(req, token)) {
      return sendJson(res, 401, { error: 'Unauthorized' });
    }

    if (path === '/vnc/start' && method === 'POST') {
      await startVnc();
      return sendJson(res, 200, { ok: true, vncRunning: Boolean(vncHandle), vncPort });
    }

    if (path === '/vnc/stop' && method === 'POST') {
      await stopVnc();
      return sendJson(res, 200, { ok: true, vncRunning: false });
    }

    const match =
      /^\/sessions\/([^/]+)\/(start|stop|navigate|viewport|mode|input|video|status)$/.exec(path);
    if (!match) {
      return sendJson(res, 404, { error: 'Not found' });
    }

    let profileKey;
    try {
      profileKey = validateProfileKey(decodeURIComponent(match[1]));
    } catch (error) {
      return sendJson(res, 400, { error: error instanceof Error ? error.message : 'Invalid key' });
    }
    const action = match[2];

    try {
      if (action === 'start' && method === 'POST') {
        const body = await readJsonBody(req);
        const viewportPreset = body.viewportPreset === 'mobile' ? 'mobile' : 'desktop';
        const url = typeof body.url === 'string' && body.url ? body.url : 'about:blank';
        const existing = sessions.get(profileKey);
        if (existing) {
          existing.lastActivityAt = Date.now();
          const preset = resolvePreset(existing.viewportPreset);
          return sendJson(res, 200, {
            profileKey,
            url: existing.url,
            viewportPreset: preset.preset,
            width: preset.width,
            height: preset.height,
          });
        }
        const entry = await launchContextSession(profileKey, {
          url,
          viewportPreset,
          storageState: body.storageState,
        });
        const preset = resolvePreset(entry.viewportPreset);
        return sendJson(res, 200, {
          profileKey,
          url: entry.url,
          viewportPreset: preset.preset,
          width: preset.width,
          height: preset.height,
        });
      }

      if (action === 'status' && method === 'GET') {
        const entry = sessions.get(profileKey);
        if (!entry) return sendJson(res, 200, { profileKey, active: false });
        const preset = resolvePreset(entry.viewportPreset);
        return sendJson(res, 200, {
          profileKey,
          active: true,
          url: entry.url,
          viewportPreset: preset.preset,
          width: preset.width,
          height: preset.height,
        });
      }

      if (action === 'stop' && method === 'POST') {
        const { storageState } = await stopSession(profileKey, { notifyEvict: false });
        return sendJson(res, 200, { ok: true, profileKey, storageState });
      }

      const entry = sessions.get(profileKey);
      if (!entry) {
        return sendJson(res, 404, { error: 'Session not active' });
      }
      entry.lastActivityAt = Date.now();

      if (action === 'viewport' && method === 'POST') {
        const body = await readJsonBody(req);
        if (body.preset !== 'mobile' && body.preset !== 'desktop') {
          return sendJson(res, 400, { error: 'preset must be "mobile" or "desktop"' });
        }
        const preset = resolvePreset(body.preset);
        entry.viewportPreset = preset.preset;
        await entry.page.setViewportSize?.({ width: preset.width, height: preset.height });
        if (entry.streaming) {
          await stopScreencast(entry);
          await startScreencast(entry);
        }
        return sendJson(res, 200, {
          ok: true,
          preset: preset.preset,
          width: preset.width,
          height: preset.height,
        });
      }

      if (action === 'navigate' && method === 'POST') {
        const body = await readJsonBody(req);
        const nextUrl = String(body.url || '');
        if (!/^https?:\/\//.test(nextUrl)) {
          return sendJson(res, 400, { error: 'Only HTTP(S) URLs are supported' });
        }
        entry.url = nextUrl;
        await entry.page.goto(nextUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
        return sendJson(res, 200, { ok: true, url: nextUrl });
      }

      if (action === 'mode' && method === 'POST') {
        const body = await readJsonBody(req);
        const mode = body.mode === 'automation' ? 'automation' : 'manual-login';
        return sendJson(res, 200, { profileKey, mode });
      }

      if (action === 'input' && method === 'POST') {
        const body = await readJsonBody(req);
        const events = Array.isArray(body.events) ? body.events : [body];
        if (events.length > 64) {
          return sendJson(res, 400, { error: 'Input batch exceeds 64 events' });
        }
        await dispatchCdpEvents(entry.cdp, events);
        return sendJson(res, 200, { ok: true });
      }

      if (action === 'video' && method === 'GET') {
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'cache-control': 'no-store, no-transform',
          connection: 'keep-alive',
          'x-accel-buffering': 'no',
        });
        res.flushHeaders?.();

        const writer = createLatestFrameWriter(
          (chunk) => {
            if (res.writableEnded || res.destroyed) return true;
            try {
              return res.write(chunk);
            } catch {
              return true;
            }
          },
          (cb) => {
            if (!res.writableEnded && !res.destroyed) res.once('drain', cb);
          },
        );

        const listener = (jpeg) => {
          entry.lastActivityAt = Date.now();
          writer.push(encodeBinaryFrame(jpeg));
        };
        entry.frameListeners.add(listener);

        if (entry.latestFrame) {
          writer.push(encodeBinaryFrame(entry.latestFrame));
        }

        void startScreencast(entry);

        const cleanup = () => {
          writer.close();
          entry.frameListeners.delete(listener);
          if (entry.frameListeners.size === 0) {
            void stopScreencast(entry);
          }
          if (!res.writableEnded) res.end();
        };
        req.on('close', cleanup);
        req.on('aborted', cleanup);
        return;
      }

      return sendJson(res, 405, { error: 'Method not allowed' });
    } catch (error) {
      const status =
        error && typeof error === 'object' && 'statusCode' in error
          ? Number(error.statusCode) || 500
          : 500;
      return sendJson(res, status, { error: error instanceof Error ? error.message : 'Worker error' });
    }
  });

  return {
    server,
    async close() {
      clearInterval(reaper);
      await stopVnc();
      await Promise.all([...sessions.keys()].map((key) => stopSession(key, { notifyEvict: false })));
      if (sharedBrowser) {
        const b = sharedBrowser;
        sharedBrowser = null;
        await b.close?.().catch(() => undefined);
      }
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const port = Number(process.env.PORT || 3200);
  const { server } = createBrowserWorkerServer();
  server.listen(port, '0.0.0.0', () => {
    process.stdout.write(`engine listening on 0.0.0.0:${port}\n`);
  });
}
