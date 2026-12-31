import { mkdir } from 'node:fs/promises';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { resolveOnboardingStage } from '../../domain/social-accounts.js';
import { deriveChromeProfileKey } from '../../domain/user-profile.js';
import type { UtomatorAuth } from '../../infrastructure/auth/better-auth.js';
import { GoogleHandoffStore } from '../../infrastructure/auth/google-handoff.js';
import type { BrowserProfilePool } from '../../infrastructure/browser/profile-pool.js';
import type { ConnectorService } from '../../infrastructure/connect/service.js';
import type { DocumentStore } from '../../infrastructure/db/documents.js';
import { runtimePath } from '../../infrastructure/runtime/paths.js';

function toWebHeaders(request: FastifyRequest): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(request.headers)) {
    if (Array.isArray(value)) {
      for (const item of value) headers.append(key, item);
    } else if (typeof value === 'string') {
      headers.set(key, value);
    }
  }
  return headers;
}

async function sendWebResponse(reply: FastifyReply, response: Response) {
  reply.status(response.status);
  const setCookies =
    typeof response.headers.getSetCookie === 'function' ? response.headers.getSetCookie() : [];
  response.headers.forEach((value, key) => {
    if (key.toLowerCase() === 'set-cookie') return;
    reply.header(key, value);
  });
  if (setCookies.length > 0) {
    reply.header('set-cookie', setCookies);
  }
  const body = await response.text();
  return reply.send(body);
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function parseCookieHeader(cookieHeader: string | undefined): Array<{ name: string; value: string }> {
  if (!cookieHeader) return [];
  const pairs: Array<{ name: string; value: string }> = [];
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (name) pairs.push({ name, value });
  }
  return pairs;
}

/**
 * Better Auth HTTP adapter + workspace session bootstrapper + PKCE Google OAuth handoff.
 * Automatically provisions a unique per-user Chrome profile directory when signed in.
 */
export function registerAuthRoutes(
  app: FastifyInstance,
  deps: {
    auth: UtomatorAuth;
    googleConfigured: boolean;
    ownerId: string;
    browserPool: BrowserProfilePool;
    connectors: ConnectorService;
    getDocuments?: () => DocumentStore | undefined;
  },
) {
  const { auth, googleConfigured, ownerId, browserPool, connectors, getDocuments } = deps;
  const handoffStore = new GoogleHandoffStore();

  app.post<{ Body: { challenge?: string } }>(
    '/api/auth/google-handoff/start',
    async (request, reply) => {
      try {
        const challenge = request.body?.challenge || '';
        const { handoffId, expiresAt } = handoffStore.create(challenge);
        return {
          handoffId,
          expiresAt,
          callbackURL: `/api/auth/google-handoff/${handoffId}/complete`,
        };
      } catch (error) {
        return reply.code(400).send({
          error: error instanceof Error ? error.message : 'Invalid handoff request',
        });
      }
    },
  );

  app.get<{ Params: { handoffId: string } }>(
    '/api/auth/google-handoff/:handoffId/complete',
    async (request, reply) => {
      const { handoffId } = request.params;
      const headers = toWebHeaders(request);
      const sessionData = await auth.api.getSession({ headers }).catch(() => null);
      if (!sessionData?.user) {
        return reply.redirect('/dashboard/workspace');
      }

      const cookies = parseCookieHeader(request.headers.cookie);
      const sessionCookies = cookies
        .filter((c) => /^(?:__Secure-)?better-auth\./.test(c.name))
        .map((c) => `${c.name}=${c.value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=604800`);

      handoffStore.complete(handoffId, {
        sessionCookies,
        user: {
          id: sessionData.user.id,
          name: sessionData.user.name,
          email: sessionData.user.email,
        },
      });

      const isSameBrowser = cookies.some(
        (c) => c.name === 'utomator_handoff_origin' && c.value === handoffId,
      );
      if (isSameBrowser) {
        return reply.redirect('/dashboard/workspace');
      }

      const safeEmail = escapeHtml(sessionData.user.email);
      reply.header('content-type', 'text/html; charset=utf-8');
      reply.header('cache-control', 'no-store');
      return reply.send(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Signed in · Utomator</title>
  <style>
    body { margin: 0; font-family: Inter, system-ui, -apple-system, sans-serif; background: #f5f7f8; color: #0f172a; display: flex; min-height: 100vh; align-items: center; justify-content: center; padding: 24px; }
    .card { max-width: 420px; width: 100%; background: #ffffff; border: 1px solid #e2e8f0; border-radius: 16px; padding: 32px; text-align: center; }
    h1 { font-size: 22px; font-weight: 600; margin: 0 0 8px; letter-spacing: -0.02em; }
    p { font-size: 14px; line-height: 1.5; color: #475569; margin: 0 0 24px; }
    .email { color: #0f172a; font-weight: 600; }
    a { display: inline-flex; align-items: center; justify-content: center; min-height: 44px; padding: 0 20px; border-radius: 12px; background: #0f172a; color: #ffffff; text-decoration: none; font-size: 14px; font-weight: 500; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Signed in as <span class="email">${safeEmail}</span></h1>
    <p>You can close this tab and return to Utomator — your workspace is ready.</p>
    <a href="/dashboard/workspace">Continue here</a>
  </div>
</body>
</html>`);
    },
  );

  app.get<{ Params: { handoffId: string } }>(
    '/api/auth/google-handoff/:handoffId/status',
    async (request, reply) => {
      reply.header('cache-control', 'no-store');
      return { status: handoffStore.status(request.params.handoffId) };
    },
  );

  app.post<{ Params: { handoffId: string }; Body: { verifier?: string } }>(
    '/api/auth/google-handoff/:handoffId/claim',
    async (request, reply) => {
      try {
        const verifier = request.body?.verifier || '';
        const claimed = handoffStore.claim(request.params.handoffId, verifier);
        reply.header('set-cookie', claimed.sessionCookies);
        reply.header('cache-control', 'no-store');
        return { ok: true, user: claimed.user };
      } catch (error) {
        return reply.code(400).send({
          error: error instanceof Error ? error.message : 'Unable to claim sign-in session',
        });
      }
    },
  );

  app.get('/api/auth/workspace-session', async (request) => {
    const headers = toWebHeaders(request);
    const sessionData = await auth.api.getSession({ headers }).catch(() => null);
    const allConnectors = await connectors.list().catch(() => []);
    const connectorPlatforms = allConnectors
      .filter((c) => c.status === 'connected')
      .map((c) => c.platform);

    if (!sessionData?.user) {
      return {
        authenticated: false,
        user: null,
        chromeProfileKey: null,
        googleConfigured,
        googleBrowserSignedIn: false,
        googleBrowserDeferred: false,
        connectedPlatforms: Array.from(new Set(connectorPlatforms)),
        onboardingComplete: false,
        onboardingStage: resolveOnboardingStage({
          authenticated: false,
          googleBrowserSignedIn: false,
          googleBrowserDeferred: false,
          connectedPlatforms: [],
        }),
      };
    }

    const docs = getDocuments?.();
    let persistedPlatforms: string[] = [];
    let googleBrowserSignedIn = false;
    let googleBrowserDeferred = false;
    if (docs) {
      const [socialRecord, googleRecord] = await Promise.all([
        docs
          .get<{ platforms?: string[] }>('connected-social-platforms', sessionData.user.id)
          .catch(() => null),
        docs
          .get<{ signedIn?: boolean; deferred?: boolean }>('google-browser-profiles', sessionData.user.id)
          .catch(() => null),
      ]);
      if (Array.isArray(socialRecord?.value?.platforms)) {
        persistedPlatforms = socialRecord.value.platforms;
      }
      if (googleRecord?.value?.signedIn) {
        googleBrowserSignedIn = true;
      }
      if (googleRecord?.value?.deferred) {
        googleBrowserDeferred = true;
      }
    }

    const connectedPlatforms = Array.from(new Set([...connectorPlatforms, ...persistedPlatforms]));

    const chromeProfileKey = deriveChromeProfileKey({
      id: sessionData.user.id,
      email: sessionData.user.email,
    });

    // Provision the user's unique isolated Chrome profile folder lazily on disk (0 RAM)
    const dir = runtimePath('chrome', 'profiles', ownerId, chromeProfileKey);
    await mkdir(dir, { recursive: true, mode: 0o700 }).catch(() => undefined);
    browserPool.registerColdProfile(chromeProfileKey);

    // Also reflect live Google cookies if already signed in during this session
    if (!googleBrowserSignedIn) {
      const liveAct = await browserPool.getActivity(chromeProfileKey).catch(() => null);
      if (liveAct?.googleBrowserSignedIn) {
        googleBrowserSignedIn = true;
      }
    }

    const onboardingStage = resolveOnboardingStage({
      authenticated: true,
      googleBrowserSignedIn,
      googleBrowserDeferred,
      connectedPlatforms,
    });

    return {
      authenticated: true,
      user: {
        id: sessionData.user.id,
        name: sessionData.user.name,
        email: sessionData.user.email,
        image: sessionData.user.image ?? null,
      },
      chromeProfileKey,
      googleConfigured,
      googleBrowserSignedIn,
      googleBrowserDeferred,
      connectedPlatforms,
      onboardingComplete: onboardingStage === 'ready',
      onboardingStage,
    };
  });

  app.all('/api/auth/*', async (request, reply) => {
    const baseUrl = process.env.BETTER_AUTH_URL?.trim() || 'http://localhost:3000';
    const url = new URL(request.url, baseUrl);
    const headers = toWebHeaders(request);
    if (!headers.has('origin')) headers.set('origin', new URL(baseUrl).origin);
    const method = request.method.toUpperCase();
    const hasBody = !['GET', 'HEAD'].includes(method);
    const body =
      hasBody && request.body !== undefined
        ? typeof request.body === 'string'
          ? request.body
          : JSON.stringify(request.body)
        : undefined;

    const webRequest = new Request(url.toString(), {
      method,
      headers,
      ...(body !== undefined ? { body } : {}),
    });

    const response = await auth.handler(webRequest);
    return sendWebResponse(reply, response);
  });
}
