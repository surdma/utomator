# Shared Single-Chrome Docker + BullMQ + Adaptive Social Preview Design

Date: 2026-12-30

## Summary

This design replaces per-user Chrome processes with a **single shared genuine Google Chrome process per `browser-worker` container**, multiplexing isolated per-user Playwright `BrowserContext`s, backed by an **encrypted `storageState` vault**, **BullMQ + Redis traffic-spike protection**, a **5-service production Docker Compose stack**, and **adaptive mobile/desktop live previews with zero-RAM Social Account Preview Cards**.

## 1. Shared Single-Chrome `browser-worker`

- Container: `node:22-bookworm-slim` + single `Xvfb` display (`:99`, `1366x850x24`, `-nolisten tcp`) + genuine `google-chrome-stable` + `playwright-core`.
- **Lazy boot**: Chrome starts only on the first `POST /sessions/:key/start` request. Idle containers report `browserRunning: false`, `activeContexts: 0` (0 Chrome RAM when idle).
- **Per-user isolation**: Each user receives an isolated `BrowserContext` hydrated with their decrypted `storageState` (cookies + origin storage). Approximate footprint: ~180 MB shared base + ~40 MB per active user context.
- **Horizontal scaling**: Because session state persists in the encrypted `storageState` vault, any worker replica (`docker compose up --scale browser-worker=N`) can hydrate any user context on demand.
- **Capacity & LRU eviction**: Hard cap `MAX_CONTEXTS_PER_WORKER` (default `25`). When full, the oldest non-viewed context is evicted after exporting its `storageState` via `onEvict(profileKey, storageState)` before closing. Idle contexts with zero frame listeners are reaped after `WORKER_IDLE_TTL_MS` (default `60000`).
- **Live streaming & input**: CDP `Page.startScreencast` runs only while at least one viewer is connected to `GET /sessions/:key/video`, streaming length-prefixed binary JPEG frames (`[uint32BE len][raw JPEG bytes]`) through a 1-slot latest-frame-wins writer. Input batches (`POST /sessions/:key/input`) execute sequentially via CDP.
- **Viewport switching**: Supports `mobile` (`430x780`, `isMobile: true`, `hasTouch: true`, `deviceScaleFactor: 2`) and `desktop` (`1366x850`, `isMobile: false`, `hasTouch: false`, `deviceScaleFactor: 1`) presets, plus live switching via `POST /sessions/:key/viewport`.
- **Security**: Bearer token authentication (`timingSafeEqual`), pure `node:http`, internal-only network (`utomator_internal`), **zero published CDP or display ports**.

## 2. Encrypted `storageState` Vault & BullMQ Queue

### `StorageStateVault`
- Location: `apps/backend/src/infrastructure/browser/storage-state-vault.ts`.
- Uses existing `DocumentStore` with namespace `'browser-storage-state'` (no Drizzle schema changes required; works identically on SQLite and PostgreSQL).
- Compression & encryption: `gzipSync` -> AES-256-GCM using a per-owner HKDF-SHA256 subkey (`info = 'browser-storage-state-v1'`) derived from `UTOMATOR_SESSION_ENCRYPTION_KEY`.
- Provides `save(profileKey, state)`, `load(profileKey)`, and `remove(profileKey)` with compare-and-swap versioning and an in-memory fallback for unit tests.

### `AutomationQueueService`
- Location: `apps/backend/src/infrastructure/queue/automation-queue.ts`.
- Queues (hyphenated for BullMQ v5 compatibility):
  - `utomator-automation-runs`
  - `utomator-session-sync`
- When `REDIS_URL` is configured: uses `bullmq` (`Queue` + `Worker`) over `ioredis` (`maxRetriesPerRequest: null`, `enableReadyCheck: false`) with bounded concurrency, exponential backoff retries (`attempts: 3`, `delay: 2000`), and rate limiting (`20/s`).
- When `REDIS_URL` is unset: runs a bounded-concurrency in-memory queue with retry/backoff and matching `metrics()` output so local `pnpm dev` and Vitest suites work with zero external dependencies.
- Telemetry: `GET /browser/queue` returns `{ mode, connected, queues: { automationRuns, sessionSync } }`.

## 3. Production 5-Service Docker Compose Stack

- **`frontend`** (`docker/frontend/Dockerfile`): Next.js 16 `output: 'standalone'`, multi-stage non-root `nextjs` (UID 1001). Only service exposing a host port (`${FRONTEND_PORT:-3000}:3000`). Proxies `/api/*` and `/api/auth/*` to `UTOMATOR_BACKEND_URL=http://backend:3101`.
- **`backend`** (`docker/backend/Dockerfile`): Fastify 5 + Drizzle + BullMQ, multi-stage non-root `utomator` (UID 1001). `utomator_internal` only, `UTOMATOR_BIND_HOST=0.0.0.0`, `UTOMATOR_DOCKER_INTERNAL=true`.
- **`browser-worker`** (`docker/browser-worker/Dockerfile`): `node:22-bookworm-slim` + `xvfb` + `google-chrome-stable` + `playwright-core` + `bullmq` + `ioredis`, non-root `utomator` (UID 1001), `shm_size: '2gb'`, `utomator_internal` only, zero public ports.
- **`redis`**: `redis:7-alpine`, `--appendonly yes --maxmemory-policy noeviction --requirepass ...`, persistent volume, `utomator_internal` only.
- **`postgres`**: `postgres:16-alpine`, persistent volume, `utomator_internal` only.

Local development defaults remain strict loopback (`127.0.0.1`). Container hostnames (`0.0.0.0`, `backend:3101`, `UTOMATOR_PUBLIC_ORIGIN`) are strictly opt-in via environment variables.

## 4. Adaptive Mobile/Desktop Previews & Zero-RAM Account Cards

- Studio → Live Browser defaults to clean **Social Account Preview Cards** (LinkedIn, X, Instagram, Google) showing connection status, **Open live view** / **Connect**, and **Log out** — **no browser session or video stream is opened until a card is clicked**.
- Clicking a card opens the live `<canvas>` stream using `resolveViewportPreset(windowWidth, override)`:
  - `< 768px`: `mobile` (`430x780`, centered phone-proportioned canvas).
  - `>= 768px`: `desktop` (`1366x850`).
- Live toolbar includes a **Mobile / Desktop** viewport toggle (calling `POST /api/browser/profiles/:key/viewport`) and a **Close live view** button that stops streaming and returns to the preview cards.
- Onboarding (`WorkspaceEntryGate`) passes the same adaptive `viewportPreset` and canvas dimensions so mobile users sign in natively in a phone-sized viewport.
- Zero infrastructure or codebase jargon appears in visible UI copy.
