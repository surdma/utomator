# Docker Remote Display Worker & Mobile-First Live Browser Design

> **Date:** 2026-12-30
> **Status:** Approved
> **Scope:** Cross-platform remote browser worker (`docker/browser-worker/`), Compose deployment (`docker-compose.yml`), Fastify `BrowserProfilePool` integration, and mobile-first touch + soft-keyboard Live Browser UI.

## Problem Statement

Desktop-only OS Chrome popups (`"Open in browser window"`) fail completely on phones (iOS/Android) and cannot work in cloud production where servers have no user desktop. Dev, mobile, and production must share one 100% in-app remote display architecture with **0 RAM when idle**, fast binary streaming, and strong network isolation.

## Architecture

### 1. Dedicated Docker `browser-worker` Service (`docker/browser-worker/`)

- **Stack:** `node:22-bookworm-slim`, genuine Google Chrome Stable (`google-chrome-stable`), `Xvfb`, `xdotool`, `ffmpeg`, liberation + color emoji fonts, and a zero-dependency pure `node:http` control server (`server.mjs`).
- **Security & Isolation:**
  - Runs as non-root user `utomator` (UID `1001`).
  - Configured with `shm_size: '2gb'`.
  - Attaches exclusively to the `utomator_internal` (`internal: true`) Docker network with **zero published ports** (CDP and Xvfb are never exposed publicly).
  - Every route except `GET /health` requires timing-safe `Authorization: Bearer <UTOMATOR_BROWSER_WORKER_TOKEN>`.
- **0 RAM When Idle:**
  - Starts with zero `Xvfb` and zero Chrome processes.
  - Allocates a display (`:100+`) only when `POST /sessions/:profileKey/start` arrives; tears down Chrome, `Xvfb`, and `ffmpeg` on `POST /sessions/:profileKey/stop` or idle TTL expiration.
- **Persistent Profiles:** Stored under `/data/profiles/<owner>/<profileKey>` on a mounted Docker volume.

### 2. Two-Phase Session Lifecycle & Google Sign-In Guardrail

- **Phase 1 — `manual-login` (CDP-free):**
  - Chrome launches inside `Xvfb` **without** `--enable-automation` and **without** `--remote-debugging-port`.
  - Frames capture via `ffmpeg` `x11grab` as length-prefixed binary JPEG (`[4-byte uint32BE length][JPEG bytes]`) with a single-slot latest-frame-wins backpressure buffer on `GET /sessions/:profileKey/video`.
  - Inputs (`pointer`, `wheel`, `key`, `text`) dispatch via `xdotool` on `POST /sessions/:profileKey/input`.
- **Phase 2 — `automation` (loopback CDP on demand):**
  - `POST /sessions/:profileKey/mode` with `{ mode: 'automation' }` restarts Chrome on the same persisted `--user-data-dir` with `--remote-debugging-address=127.0.0.1 --remote-debugging-port=<port>` (loopback inside the container) so Fastify can attach Playwright for cookie verification, identity discovery, and workflow runs.
- **Zero OS Chrome Popups:**
  - Removes `launchNativeChromeSignIn()`, `NativeChromeSignInHandle`, `nativeWindow`, `nativeWindowOpen`, and all `"Open in browser window"` UI controls.
- **Stage 2 Google Guardrail:**
  - Runs Google sign-in directly inside the in-app Remote Display viewport with a prominent non-blocking **"Skip for now"** button so cloud datacenter IP flags never block onboarding.

### 3. Backend Client & Fallback (`remote-worker-client.ts`, `profile-pool.ts`)

- When `UTOMATOR_BROWSER_WORKER_URL` is configured, `BrowserProfilePool` creates handles through `RemoteBrowserWorkerClient` (HTTP + Bearer token + binary `/video` stream).
- When `UTOMATOR_BROWSER_WORKER_URL` is not configured (e.g. a local machine without Docker Desktop installed), `BrowserProfilePool` runs the exact same 100% in-app `<canvas>` + binary `/video` + mobile touch/keyboard flow with zero OS Chrome popups.

### 4. Mobile Touch & Native Soft-Keyboard UI

- **Touch Gestures (`touch-gestures.ts`):** Pure `classifyTouchGesture` maps:
  - Short tap (`< 10px` move, `< 450ms`) → atomic `[pointerDown, pointerUp]` batch + opens the hidden soft-keyboard `<input>` on touch devices.
  - Vertical drag (`>= 10px` move) → smooth `wheel` scroll events.
  - Long press (`< 10px` move, `>= 550ms`) → right-click context action.
- **IME-Safe Soft Keyboard Bridge (`live-browser-viewport.tsx`):**
  - Off-screen transparent `<input aria-label="Remote keyboard input" autoComplete="off" autoCorrect="off" autoCapitalize="none" spellCheck={false} />` captures native iOS/Android typing, swipe-text, and predictive input via `onChange` (`kind: 'text'`) plus special keys (`Backspace`, `Enter`, `Tab`, `Escape`).
  - Toolbar **Keyboard** button focuses the hidden input on demand on any phone or tablet.
- **Responsive Mobile Toolbar (`workspace-canvas-stage.tsx`):**
  - Horizontally scrollable platform pills (`LinkedIn`, `X`, `Instagram`, `Google`) and compact wrapping action buttons fit cleanly inside `390×844` viewports with zero horizontal page overflow.
  - Access-blocked notice offers a calm inline **"Reload"** action instead of a desktop popup button.

## Verification Plan

1. **TDD unit tests:**
   - `remote-browser-worker.unit.test.ts`: bearer auth enforcement, 0-session startup, `manual-login` flag hygiene (no `--enable-automation`, no `--remote-debugging-port`), binary `/video` framing, batched `/input`, `manual-login` → `automation` mode switch, clean `/stop`, and `RemoteBrowserWorkerClient` integration over real loopback HTTP.
   - `touch-gestures.unit.test.ts`: tap, scroll, and long-press classification.
2. **Regression suites:** backend unit tests, frontend unit + feature tests, and both `tsc --noEmit` typechecks.
3. **Live E2E (Desktop `1280×800` + Mobile `390×844`):**
   - Zero `"Open in browser window"` text anywhere in Stage 2, Stage 3, or Studio.
   - Desktop `<canvas>` streams binary `/video` across LinkedIn, X, and Instagram; **Keyboard** button focuses `input[aria-label="Remote keyboard input"]` and relays text cleanly.
   - Mobile `390×844` renders cleanly with zero horizontal overflow, zero jargon, and zero console or HTTP `>= 400` errors on `localhost:3000`.
