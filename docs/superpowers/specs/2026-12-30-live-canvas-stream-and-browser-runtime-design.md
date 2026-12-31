# Live Canvas Binary Stream & Headed-On-Demand Chrome Runtime Design

> **Date:** 2026-12-30
> **Status:** Approved
> **Scope:** Dashboard Studio Live Browser (`/dashboard/workspace`) and backend `BrowserProfilePool` runtime.

## Problem Statement

1. **HTTP 403 Access Denied in Live Browser preview:** Launching persistent Chrome with `headless: true` advertises `HeadlessChrome`. Platforms such as X reject requests with `HTTP ERROR 403` before rendering their sign-in page.
2. **Sluggish preview stream and click latency:** Every frame is currently sent as a ~120 KB base64 JSON string over SSE through the Next.js proxy into an `<img>` element, and pointer down/up and keystrokes travel as separate HTTP requests.

## Design Goals

- Eliminate headless-induced `403 Access Denied` errors inside the in-app preview canvas on local desktops (Windows/macOS) and Linux servers running `Xvfb`.
- Preserve **0 RAM when idle** (profiles remain cold on disk until opened, and hibernate via idle TTL, LRU eviction, and RSS guard).
- Eliminate base64 inflation, stale-frame lag, and multi-round-trip click latency while keeping 100% of browser traffic routed through `apps/frontend/app/api/[...path]/route.ts`.
- Keep `chromium` imported exclusively in `apps/backend/src/infrastructure/browser/provider.ts`.
- Keep the Studio Live Browser chrome clean (no URL bar, no Go button, no technical jargon).

## Architecture

### 1. Headed-On-Demand Chrome Launch Policy (`provider.ts`)

Pure helper `resolveDisplayLaunchPolicy({ env, platform, chromePath })`:

- **Force headless** when `UTOMATOR_BROWSER_HEADLESS === 'true'`, `NODE_ENV === 'test'`, `VITEST === 'true'`, or no installed Chrome executable is found.
- **Desktop headed (Windows / macOS):** launches genuine `channel: 'chrome'` with `headless: false` positioned off-screen:
  - `--window-position=10000,10000`
  - `--window-size=1366,850`
  - `--disable-backgrounding-occluded-windows`
  - `--disable-renderer-backgrounding`
  - `--disable-infobars`
  - Omits `--disable-gpu` so GPU compositing runs off-screen at full frame rate.
- **Linux server headed (`DISPLAY` set via `Xvfb`):** launches genuine `channel: 'chrome'` with `headless: false` into the virtual display.
- **Linux / CI without `DISPLAY` or Chrome:** stays `headless: true`.
- **No silent fallback to `chrome-headless-shell`:** when genuine Chrome is installed, any lock contention triggers graceful close of lingering non-Playwright Chrome windows for that `--user-data-dir` and retries `channel: 'chrome'`.
- **Explicit visible login windows:** **"Sign in with Google"** and **"Open in browser window"** continue launching non-Playwright Chrome directly on screen for Google Account login and passkeys, closing cleanly when done so cookies flush to disk.

### 2. Binary Length-Prefixed JPEG Stream (`stream-framing.ts`, `browser-runtime.ts`, `route.ts`)

- **Wire format:** Each frame on `GET /api/browser/profiles/:profileKey/video` (`application/octet-stream`) is encoded as:
  `[4-byte uint32 big-endian payload length][raw JPEG bytes]`.
- **Backpressure (`createLatestFrameWriter`):** Each viewer has a single-slot pending buffer. When `res.write(chunk)` returns `false`, intermediate frames overwrite the pending slot instead of queuing, so stale frames are dropped and the viewer always receives the newest frame on `drain`.
- **Adaptive screencast & settle frames (`session.ts`):**
  - Screencast runs at `quality: 55`, `maxWidth: 1366`, `maxHeight: 850`.
  - Opening a tab or starting view captures an immediate screenshot (`quality: 65`) so static pages appear without waiting for a repaint.
  - A 400ms debounced settle capture (`quality: 75`) fires after tab switches and input batches so resting text renders crisply.
- **State channel:** Lightweight SSE (`GET /api/browser/profiles/:profileKey/stream`) carries only small JSON state payloads (`mode`, `activePlatform`, `googleBrowserSignedIn`, `nativeWindowOpen`, `detectedPlatforms`, `accessBlocked`).
- **Proxy:** `apps/frontend/app/api/[...path]/route.ts` allowlists `GET browser/profiles/:key/video` with `x-accel-buffering: no` and `cache-control: no-store, no-transform`.

### 3. GPU `<canvas>` Renderer & Atomic Batched Input (`live-browser-viewport.tsx`)

- **Rendering:** Reads the binary `fetch()` stream incrementally, extracts complete length-prefixed JPEG frames (skipping to the newest complete frame if multiple arrive in one chunk), decodes off the main thread with `createImageBitmap(blob)`, paints onto `<canvas width={1366} height={850}>`, and calls `bitmap.close()` immediately.
- **Reconnect & fallback:** Reconnects on drop with backoff (1s → 2s → 3s) and polls `GET /frame` every 2s only until the first frame arrives.
- **Batched input (`POST /api/browser/profiles/:profileKey/input`):**
  - Accepts either a single `BrokerInput` event (backwards-compatible) or `{ events: BrokerInput[] }` (up to 64 events).
  - Quick clicks (release within 160ms without drag movement > 6px) send `[mousePressed, mouseReleased]` in a single atomic HTTP request.
  - Rapid keystrokes coalesce inside an 18ms micro-window (flushed immediately on `Enter`, `Tab`, `Escape`, or `Backspace`).
  - Dragging (`buttons > 0`, movement > 6px) flushes `down` then throttled `move` (40ms) then `up` in strict FIFO order.
  - Idle mouse hovers send 0 requests.
  - Clicking when not yet interactive activates interactive control cleanly.

### 4. Access-Blocked Handling (`session.ts`, `workspace-canvas-stage.tsx`)

- `detectAccessBlocked()` inspects page title and opening text for `HTTP ERROR 403`, `Access to .* was denied`, or `403 Forbidden` (read-only signal; never bypasses anti-bot gates or CAPTCHAs).
- When `accessBlocked` is true on a social tab, Studio shows a calm inline notice with a single **"Open in browser window"** action button.

## Testing & Verification Plan

1. **Unit tests (TDD red → green):**
   - `browser-stream-framing.unit.test.ts`: binary header/payload encoding and latest-frame-wins backpressure dropping.
   - `browser-provider-policy.unit.test.ts`: `resolveDisplayLaunchPolicy` across Windows, macOS, Linux with/without `DISPLAY`, and test/env headless overrides.
   - `browser-runtime-routes.unit.test.ts`: batched `{ events: [...] }` execution on `POST /browser/profiles/:key/input`.
2. **Existing regression suites:** backend unit tests, frontend feature tests, backend & frontend `tsc --noEmit`.
3. **Live verification:**
   - Confirm off-screen headed `chrome.exe` runs with `--window-position=10000,10000` (no `--headless`, no `chrome-headless-shell`).
   - Confirm `<canvas>` renders via `GET .../video` (`200`, `application/octet-stream`).
   - Confirm **LinkedIn** shows the authenticated feed, **X** loads without `403`, and **Instagram** accepts atomic clicks with zero console/HTTP errors.
