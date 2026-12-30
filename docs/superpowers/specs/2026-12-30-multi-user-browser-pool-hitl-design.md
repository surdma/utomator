# Multi-User On-Demand Browser Profile Pool, Headless↔HITL Runtime & Credential Vault

> **Date:** 2026-12-30
> **Status:** Approved design
> **Scope:** Dashboard browser infrastructure (`apps/backend/src/domain`, `apps/backend/src/infrastructure/browser`, `apps/backend/hosted/workers.mjs`, `apps/backend/src/interface/http`) and Dashboard UI (`apps/frontend/modules/connections`, `apps/frontend/app/api/[...path]/route.ts`). Strictly isolated from `/mato/**` (ARBHIL).

## 1. Goals & Invariants

- **1,000-user cold-by-default scaling**: Idle users consume 0 RAM and 0 Chrome processes. Each user/account profile lives isolated on disk (`runtime/chrome/profiles/<ownerId>/<profileKey>`) and/or encrypted in the Drizzle `DocumentStore`.
- **Headless by default, zero streaming overhead**: `BrowserSession.open()` never starts CDP screencast automatically. `Page.startScreencast` runs **only** when a user explicitly activates/views their profile or when HITL auto-escalation triggers. `Page.stopScreencast` + `cdp.detach()` runs immediately on return to headless.
- **Efficient memory & profile lifecycle**: `BrowserProfilePool` enforces `maxActiveProfiles` (configurable via `UTOMATOR_MAX_BROWSER_PROFILES`, default `6`), a memory-pressure guard (`maxRssMb` / OS free memory ratio), idle TTL reaping (`idleTtlMs`, default `60_000ms`), and LRU eviction that protects `watching` and `interactive-hitl` sessions. `TenantWorkerManager` in `hosted/workers.mjs` gets matching idle-TTL + LRU worker reclamation.
- **Automatic HITL escalation & interactive takeover**: Detects auth walls, 2FA/OTP prompts, verification checkpoints, CAPTCHA/anti-bot gates (pausing for the human — never bypassing), and Runner `input-needed`/`approval-needed` checkpoints. Escalates the same live Chromium context to `interactive-hitl` with zero page reload.
- **Encrypted Credential Vault & Form-Field Prompt Loop**: AES-256-GCM + HKDF-SHA256 per-owner encrypted credential storage (`browser-credential-vault` namespace). Plaintext secrets are never returned to the frontend or agent context. When login/2FA/form input is needed, a structured `PendingFormRequest` surfaces both as a **UI pop-up modal** and an **in-chat form card**; submitting (or injecting from the vault) fills the live browser form via CDP/Playwright and resumes execution.
- **Hard stops preserved**: `chromium` is imported only by `apps/backend/src/infrastructure/browser/provider.ts`. Control plane binds `127.0.0.1` only. Frontend reaches Fastify only through `apps/frontend/app/api/[...path]/route.ts`.

## 2. State Machine (`apps/backend/src/domain/browser-profile.ts`)

```
cold ──(acquire)──▶ launching ──▶ headless ◀──(detachViewer / resolveHitl)── watching
                                     │   ▲                                      │
                                     │   │ (resolveHitl, no viewers)            │
                           (escalateHitl / takeControl)              (takeControl / escalateHitl)
                                     ▼   │                                      ▼
                                interactive-hitl ◀──────────────────────────────┘
                                     │
headless (idle) ──(idleTtl / LRU / hibernate)──▶ evicting ──▶ cold
```

## 3. Components

1. **Domain (`apps/backend/src/domain/browser-profile.ts`)**:
   - Types: `ProfileMode`, `HitlReason`, `FormFieldDescriptor`, `PendingFormRequest`, `PoolPolicy`, `ProfileSnapshot`, `PoolSnapshot`, `CredentialMetadata`.
   - Pure functions: `selectEvictionCandidate`, `checkMemoryPressure`, `nextModeAfterViewerDetach`, `nextModeAfterHitlResolve`, `validateProfileKey`.
2. **Browser Provider (`apps/backend/src/infrastructure/browser/provider.ts`)**:
   - Lean Chromium launch args (`--disable-gpu`, `--disable-dev-shm-usage`, `--disable-background-networking`, `--disable-extensions`, `--no-first-run`, `--disk-cache-size=33554432`).
   - `stopScreencast(cdp)` and `detachCdp(cdp)`.
3. **Browser Session (`apps/backend/src/infrastructure/browser/session.ts`)**:
   - Strict headless default (no unconditional `beginView()` in `open()`).
   - `beginView()`, `endView()`, `isViewing()`, `frame()`, `relay(event)`.
4. **HITL Detector (`apps/backend/src/infrastructure/browser/hitl-detector.ts`)**:
   - Pure `detectHitlRequirement({ url, title, bodyText, inputs })` returning `{ needed, reason, message, suggestedFields }`.
5. **Credential Vault (`apps/backend/src/infrastructure/browser/credential-vault.ts`)**:
   - AES-256-GCM per-owner encryption via HKDF-SHA256 stored in `DocumentStore` (`browser-credential-vault` namespace, plus in-memory fallback when DB is not attached in unit tests).
   - `saveCredential`, `listCredentials` (masked metadata only), `getDecryptedCredential` (server-side injection only), `deleteCredential`.
6. **Browser Profile Pool (`apps/backend/src/infrastructure/browser/profile-pool.ts`)**:
   - Lazy profile spin-up, viewer attach/detach, interactive control, HITL escalation + pending form request management, form submission + vault injection + resume, idle TTL reaper, LRU eviction, memory guard, telemetry snapshot.
7. **Hosted Worker Reclamation (`apps/backend/hosted/workers.mjs`)**:
   - `lastUsedAt`, `idleTtlMs`, `touch(ownerId)`, idle reaper, and LRU eviction before hitting `maxWorkers`.
8. **HTTP Routes (`apps/backend/src/interface/http/browser-runtime.ts`) & Proxy (`apps/frontend/app/api/[...path]/route.ts`)**:
   - `/browser/pool`
   - `/browser/profiles/:key/activate`
   - `/browser/profiles/:key/control`
   - `/browser/profiles/:key/headless`
   - `/browser/profiles/:key/hibernate`
   - `/browser/profiles/:key/navigate`
   - `/browser/profiles/:key/frame`
   - `/browser/profiles/:key/input`
   - `/browser/profiles/:key/hitl/trigger` & `/hitl/resolve`
   - `/browser/profiles/:key/form/submit`
   - `/browser/vault` & `/browser/vault/:handle`
9. **Dashboard UI (`apps/frontend/modules/connections/components/browser-runtime-panel.tsx`)**:
   - Pool efficiency telemetry bar, per-profile lifecycle cards, live interactive CDP viewport (pointer/wheel/keyboard), HITL auto-popup modal + inline chat-style form prompt card, and Credential Vault manager (save / inject / delete, never showing plaintext after save).
