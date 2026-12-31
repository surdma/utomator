# Google-Only Auth, Persistent Google-Signed Chrome Runtime & 1-Per-Platform Social Accounts

> **Date:** 2026-12-30
> **Status:** Approved design
> **Scope:** Dashboard authentication (`apps/backend/src/infrastructure/auth`, `apps/backend/src/interface/http/auth-routes.ts`), browser runtime (`apps/backend/src/domain/social-accounts.ts`, `apps/backend/src/infrastructure/browser/*`, `apps/backend/src/interface/http/browser-runtime.ts`), Next.js proxy (`apps/frontend/app/api/[...path]/route.ts`), and Dashboard UI (`apps/frontend/modules/connections/*`, `apps/frontend/modules/shell/components/dashboard-shell.tsx`). Strictly isolated from `/mato/**`.

## 1. Onboarding State Machine

```
google-auth ──(Better Auth Google OAuth + PKCE handoff)──▶ google-browser-signin
    ──(real Google cookies verified inside persistent Chrome runtime)──▶ social-connect
    ──(real login cookie verified for LinkedIn, X, or Instagram)──▶ ready (Voice Mode default)
```

| Stage | Condition | Experience |
| --- | --- | --- |
| `google-auth` | `!authenticated` | Google-only sign-in screen (**Continue with Google** + PKCE handoff bridge). No email/password form. |
| `google-browser-signin` | `authenticated && !googleBrowserSignedIn` | Persistent Chrome runtime opens `accounts.google.com/ServiceLogin?Email=<email>` interactively inside the viewport. Auto-advances when real Google auth cookies (`SID`, `SAPISID`, `__Secure-1PSID`, `__Secure-3PSID`) exist. |
| `social-connect` | `authenticated && googleBrowserSignedIn && connectedPlatforms.length === 0` | Choose **LinkedIn**, **X**, or **Instagram**. Opens the real site inside the persistent Chrome runtime. Confirmation strictly requires verified session cookies (`li_at`, `auth_token`, `sessionid`) or verified post-login state. |
| `ready` | All 3 satisfied | Voice Mode default; Studio toggles between Artboard and Live Browser (`LinkedIn` \| `X` \| `Instagram` \| `Google` tabs, single `Take Control` / `Hand Back` button, `Log out` to switch account, `Expand fullscreen`). |

## 2. Persistent Google-Signed Chrome Runtime

- One unique persistent profile directory per authenticated Google user (`runtime/chrome/profiles/<ownerId>/<chromeProfileKey>`).
- `provider.ts` (the only module allowed to import `chromium`) prefers Playwright `channel: 'chrome'` and falls back cleanly to bundled Chromium when Chrome is unavailable.
- Additional Gmail accounts can be added inside the **Google** tab (`accounts.google.com/AddSession`) without overwriting existing sessions.

## 3. Strict 1-Account-Per-Platform Invariant

- Allowed platforms: `linkedin`, `x`, `instagram` (simultaneous operation in isolated tabs within the user's persistent Chrome profile).
- Connecting a second account on an already-connected platform is rejected (`PLATFORM_ALREADY_CONNECTED`) until the user explicitly logs out of that platform.
- Logging out clears only that platform's cookies and closes only that platform's tab, leaving Google cookies and all other social platforms intact.

## 4. Security Invariants

- Single-use SHA-256 PKCE handoff bridge for embedded webviews that eject `accounts.google.com`.
- Real authentication checks never bypass login walls, 2FA, or CAPTCHAs; human completes authentication interactively.
- Plaintext passwords and session cookies are never returned to the frontend or logged.
- `chromium` is imported only by `apps/backend/src/infrastructure/browser/provider.ts`.
- Control plane binds `127.0.0.1` only.
