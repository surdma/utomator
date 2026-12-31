import type { FastifyInstance } from 'fastify';
import type { FormFieldDescriptor, HitlReason } from '../../domain/browser-profile.js';
import type { CredentialVault } from '../../infrastructure/browser/credential-vault.js';
import type { BrowserProfilePool, SocialPlatformTab } from '../../infrastructure/browser/profile-pool.js';
import type { ViewportPreset } from '../../infrastructure/browser/session.js';
import type { BrokerInput } from '../../infrastructure/browser/streaming-signin.js';
import {
  createLatestFrameWriter,
  encodeBinaryFrame,
} from '../../infrastructure/browser/stream-framing.js';
import type { AutomationQueueService } from '../../infrastructure/queue/automation-queue.js';

function assertViewportPreset(raw: unknown): ViewportPreset {
  if (raw === 'mobile' || raw === 'desktop') return raw;
  throw new Error('preset must be "mobile" or "desktop"');
}

const SOCIAL_PLATFORMS = new Set<string>(['linkedin', 'x', 'instagram']);
function assertSocialPlatform(raw: string): SocialPlatformTab {
  const clean = raw.toLowerCase();
  if (!SOCIAL_PLATFORMS.has(clean)) throw new Error('Unsupported social platform');
  return clean as SocialPlatformTab;
}

/**
 * Multi-user browser profile runtime, headless<->UI switching, HITL form prompts,
 * and encrypted credential vault routes. Thin HTTP adapter over BrowserProfilePool.
 */
export function registerBrowserRuntimeRoutes(
  app: FastifyInstance,
  pool: BrowserProfilePool,
  vault: CredentialVault,
  queue?: AutomationQueueService,
) {
  const errMsg = (error: unknown, fallback: string) =>
    error instanceof Error ? error.message : fallback;

  app.get('/browser/queue', async () => {
    if (queue) return queue.metrics();
    const empty = { waiting: 0, active: 0, completed: 0, failed: 0, delayed: 0 };
    return {
      mode: 'memory',
      connected: true,
      queues: { automationRuns: empty, sessionSync: empty },
    };
  });

  app.get('/browser/pool', async () => {
    await pool.discoverDiskProfiles();
    return pool.snapshot();
  });

  app.post<{ Params: { profileKey: string }; Body?: { pinForRun?: boolean } }>(
    '/browser/profiles/:profileKey/acquire',
    async (request, reply) => {
      try {
        return await pool.acquire(request.params.profileKey, {
          pinForRun: Boolean(request.body?.pinForRun),
        });
      } catch (error) {
        const message = errMsg(error, 'Could not start browser profile');
        return reply.code(message.includes('POOL_CAPACITY_REACHED') ? 503 : 400).send({ error: message });
      }
    },
  );

  app.post<{ Params: { profileKey: string } }>(
    '/browser/profiles/:profileKey/activate',
    async (request, reply) => {
      try {
        return await pool.attachViewer(request.params.profileKey);
      } catch (error) {
        const message = errMsg(error, 'Could not activate live browser view');
        return reply.code(message.includes('POOL_CAPACITY_REACHED') ? 503 : 400).send({ error: message });
      }
    },
  );

  app.post<{ Params: { profileKey: string }; Body?: { message?: string } }>(
    '/browser/profiles/:profileKey/control',
    async (request, reply) => {
      try {
        return await pool.takeControl(request.params.profileKey, request.body?.message);
      } catch (error) {
        const message = errMsg(error, 'Could not enable interactive control');
        return reply.code(message.includes('POOL_CAPACITY_REACHED') ? 503 : 400).send({ error: message });
      }
    },
  );

  app.post<{ Params: { profileKey: string } }>(
    '/browser/profiles/:profileKey/headless',
    async (request, reply) => {
      try {
        return await pool.returnToHeadless(request.params.profileKey);
      } catch (error) {
        return reply.code(400).send({ error: errMsg(error, 'Could not return profile to headless') });
      }
    },
  );

  app.post<{ Params: { profileKey: string } }>(
    '/browser/profiles/:profileKey/hibernate',
    async (request, reply) => {
      try {
        await pool.hibernate(request.params.profileKey);
        return { ok: true, profileKey: request.params.profileKey, mode: 'cold' };
      } catch (error) {
        return reply.code(400).send({ error: errMsg(error, 'Could not hibernate profile') });
      }
    },
  );

  app.post<{ Params: { profileKey: string }; Body: { url: string } }>(
    '/browser/profiles/:profileKey/navigate',
    async (request, reply) => {
      try {
        if (!request.body?.url) return reply.code(400).send({ error: 'url is required' });
        return await pool.navigateAndInspect(request.params.profileKey, request.body.url);
      } catch (error) {
        const message = errMsg(error, 'Could not navigate browser profile');
        return reply.code(message.includes('POOL_CAPACITY_REACHED') ? 503 : 400).send({ error: message });
      }
    },
  );

  app.post<{
    Params: { profileKey: string };
    Body: { preset: ViewportPreset };
  }>('/browser/profiles/:profileKey/viewport', async (request, reply) => {
    try {
      const preset = assertViewportPreset(request.body?.preset);
      return await pool.setViewportPreset(request.params.profileKey, preset);
    } catch (error) {
      return reply.code(400).send({ error: errMsg(error, 'Could not change viewport size') });
    }
  });

  app.post<{
    Params: { profileKey: string };
    Body?: {
      emailHint?: string;
      addAnother?: boolean;
      interactive?: boolean;
      userId?: string;
      viewportPreset?: ViewportPreset;
    };
  }>('/browser/profiles/:profileKey/google/open', async (request, reply) => {
    try {
      const viewportPreset = request.body?.viewportPreset
        ? assertViewportPreset(request.body.viewportPreset)
        : undefined;
      return await pool.openGoogleLogin(request.params.profileKey, {
        emailHint: request.body?.emailHint,
        addAnother: Boolean(request.body?.addAnother),
        interactive: request.body?.interactive !== false,
        userId: request.body?.userId,
        viewportPreset,
      });
    } catch (error) {
      const message = errMsg(error, 'Could not open Google sign-in');
      return reply.code(message.includes('POOL_CAPACITY_REACHED') ? 503 : 400).send({ error: message });
    }
  });

  app.post<{
    Params: { profileKey: string };
    Body?: { userId?: string };
  }>('/browser/profiles/:profileKey/google/skip', async (request, reply) => {
    try {
      return await pool.skipGoogleBrowserLogin(request.params.profileKey, request.body?.userId);
    } catch (error) {
      return reply.code(400).send({ error: errMsg(error, 'Could not skip Google sign-in') });
    }
  });

  app.post<{
    Params: { profileKey: string };
    Body?: { userId?: string; returnBackground?: boolean };
  }>('/browser/profiles/:profileKey/google/confirm', async (request, reply) => {
    try {
      const result = await pool.confirmGoogleBrowserLogin(
        request.params.profileKey,
        request.body?.userId,
      );
      if (request.body?.returnBackground !== false) {
        await pool.returnToHeadless(request.params.profileKey).catch(() => undefined);
      }
      return result;
    } catch (error) {
      return reply.code(400).send({ error: errMsg(error, 'Could not verify Google sign-in') });
    }
  });

  app.post<{
    Params: { profileKey: string; platform: string };
    Body?: { userId?: string };
  }>('/browser/profiles/:profileKey/platform/:platform/logout', async (request, reply) => {
    try {
      const platform = assertSocialPlatform(request.params.platform);
      return await pool.logoutPlatform(request.params.profileKey, platform, request.body?.userId);
    } catch (error) {
      return reply.code(400).send({ error: errMsg(error, 'Could not log out of platform') });
    }
  });

  app.post<{
    Params: { profileKey: string; platform: string };
    Body?: { interactive?: boolean; userId?: string; viewportPreset?: ViewportPreset };
  }>(
    '/browser/profiles/:profileKey/platform/:platform/open',
    async (request, reply) => {
      try {
        const platform = assertSocialPlatform(request.params.platform);
        const viewportPreset = request.body?.viewportPreset
          ? assertViewportPreset(request.body.viewportPreset)
          : undefined;
        return await pool.openPlatform(request.params.profileKey, platform, {
          interactive: request.body?.interactive !== false,
          userId: request.body?.userId,
          viewportPreset,
        });
      } catch (error) {
        const message = errMsg(error, 'Could not open platform tab');
        return reply.code(message.includes('POOL_CAPACITY_REACHED') ? 503 : 400).send({ error: message });
      }
    },
  );

  app.post<{
    Params: { profileKey: string; platform: string };
    Body?: { userId?: string; returnBackground?: boolean };
  }>('/browser/profiles/:profileKey/platform/:platform/confirm', async (request, reply) => {
    try {
      const platform = assertSocialPlatform(request.params.platform);
      const result = await pool.confirmPlatformLogin(
        request.params.profileKey,
        platform,
        request.body?.userId,
      );
      if (request.body?.returnBackground !== false) {
        await pool.returnToHeadless(request.params.profileKey).catch(() => undefined);
      }
      return result;
    } catch (error) {
      return reply.code(400).send({ error: errMsg(error, 'Could not confirm platform login') });
    }
  });

  app.get<{ Params: { profileKey: string } }>(
    '/browser/profiles/:profileKey/activity',
    async (request, reply) => {
      try {
        return await pool.getActivity(request.params.profileKey);
      } catch (error) {
        return reply.code(400).send({ error: errMsg(error, 'Activity unavailable') });
      }
    },
  );

  app.get<{ Params: { profileKey: string } }>(
    '/browser/profiles/:profileKey/stream',
    async (request, reply) => {
      const { profileKey } = request.params;
      reply.hijack();
      const res = reply.raw;
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      });
      res.flushHeaders?.();

      const writeEvent = (event: string, data: unknown) => {
        if (res.writableEnded || res.destroyed) return;
        try {
          res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        } catch {
          /* ignore broken pipe */
        }
      };

      try {
        const initial = pool.getFrame(profileKey);
        if (initial.frame) {
          writeEvent('frame', { frame: initial.frame });
        }
        const initialActivity = await pool.getActivity(profileKey);
        writeEvent('state', {
          mode: initialActivity.mode,
          activePlatform: initialActivity.activePlatform,
          googleBrowserSignedIn: initialActivity.googleBrowserSignedIn,
          detectedPlatforms: initialActivity.detectedPlatforms,
          accessBlocked: initialActivity.accessBlocked,
        });
      } catch {
        /* client may connect before profile is active */
      }

      let closed = false;
      let lastSentFrame = '';
      const unsub = pool.subscribeFrames(profileKey, (frame) => {
        if (closed || frame === lastSentFrame) return;
        lastSentFrame = frame;
        writeEvent('frame', { frame });
      });

      const stateTimer = setInterval(() => {
        if (closed) return;
        void pool
          .getActivity(profileKey)
          .then((act) => {
            writeEvent('state', {
              mode: act.mode,
              activePlatform: act.activePlatform,
              googleBrowserSignedIn: act.googleBrowserSignedIn,
              detectedPlatforms: act.detectedPlatforms,
              accessBlocked: act.accessBlocked,
            });
          })
          .catch(() => undefined);
      }, 2000);

      const cleanup = () => {
        if (closed) return;
        closed = true;
        clearInterval(stateTimer);
        unsub();
        if (!res.writableEnded) res.end();
      };
      request.raw.on('close', cleanup);
      request.raw.on('aborted', cleanup);
    },
  );

  // Raw length-prefixed binary JPEG stream: [uint32BE len][jpeg bytes]
  // Drops intermediate stale frames under backpressure so the canvas stays real-time.
  app.get<{ Params: { profileKey: string } }>(
    '/browser/profiles/:profileKey/video',
    async (request, reply) => {
      const { profileKey } = request.params;
      reply.hijack();
      const res = reply.raw;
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

      let closed = false;
      let lastSentFrame = '';
      try {
        const initial = pool.getFrame(profileKey);
        if (initial.frame) {
          lastSentFrame = initial.frame;
          writer.push(encodeBinaryFrame(initial.frame));
        }
      } catch {
        /* client may connect before profile is active */
      }

      const unsub = pool.subscribeFrames(profileKey, (frame) => {
        if (closed || frame === lastSentFrame) return;
        lastSentFrame = frame;
        writer.push(encodeBinaryFrame(frame));
      });

      const cleanup = () => {
        if (closed) return;
        closed = true;
        writer.close();
        unsub();
        if (!res.writableEnded) res.end();
      };
      request.raw.on('close', cleanup);
      request.raw.on('aborted', cleanup);
    },
  );

  app.get<{ Params: { profileKey: string } }>(
    '/browser/profiles/:profileKey/frame',
    async (request, reply) => {
      try {
        return pool.getFrame(request.params.profileKey);
      } catch (error) {
        return reply.code(400).send({ error: errMsg(error, 'Frame unavailable') });
      }
    },
  );

  app.post<{
    Params: { profileKey: string };
    Body: BrokerInput | { events: BrokerInput[] };
  }>(
    '/browser/profiles/:profileKey/input',
    async (request, reply) => {
      try {
        const body = request.body;
        if (body && typeof body === 'object' && 'events' in body && Array.isArray(body.events)) {
          if (body.events.length > 64) {
            return reply.code(400).send({ error: 'Input batch exceeds maximum size of 64 events' });
          }
          await pool.sendInputBatch(request.params.profileKey, body.events);
        } else {
          await pool.sendInput(request.params.profileKey, body as BrokerInput);
        }
        return { ok: true };
      } catch (error) {
        return reply.code(400).send({ error: errMsg(error, 'Could not relay browser input') });
      }
    },
  );

  app.post<{
    Params: { profileKey: string };
    Body: { reason: HitlReason; message: string; fields?: FormFieldDescriptor[] };
  }>('/browser/profiles/:profileKey/hitl/trigger', async (request, reply) => {
    try {
      const body = request.body;
      if (!body?.reason || !body?.message) {
        return reply.code(400).send({ error: 'reason and message are required' });
      }
      return await pool.escalateHitl(request.params.profileKey, {
        reason: body.reason,
        message: body.message,
        fields: body.fields,
      });
    } catch (error) {
      return reply.code(400).send({ error: errMsg(error, 'Could not escalate HITL') });
    }
  });

  app.post<{ Params: { profileKey: string } }>(
    '/browser/profiles/:profileKey/hitl/resolve',
    async (request, reply) => {
      try {
        return await pool.resolveHitl(request.params.profileKey);
      } catch (error) {
        return reply.code(400).send({ error: errMsg(error, 'Could not resolve HITL') });
      }
    },
  );

  app.post<{
    Params: { profileKey: string };
    Body: {
      values?: Record<string, string>;
      vaultHandle?: string;
      saveToVault?: { handle: string; label?: string };
      submit?: boolean;
    };
  }>('/browser/profiles/:profileKey/form/submit', async (request, reply) => {
    try {
      return await pool.submitForm(request.params.profileKey, request.body || {});
    } catch (error) {
      return reply.code(400).send({ error: errMsg(error, 'Could not submit form input') });
    }
  });

  app.get<{ Querystring: { profileKey?: string } }>('/browser/vault', async (request) => {
    return { credentials: await vault.list(request.query?.profileKey) };
  });

  app.post<{
    Body: {
      handle: string;
      profileKey: string;
      label: string;
      fields: Record<string, string>;
    };
  }>('/browser/vault', async (request, reply) => {
    try {
      const saved = await vault.save(request.body);
      return reply.code(201).send(saved);
    } catch (error) {
      return reply.code(400).send({ error: errMsg(error, 'Could not save credential') });
    }
  });

  app.delete<{ Params: { handle: string } }>('/browser/vault/:handle', async (request, reply) => {
    try {
      await vault.remove(request.params.handle);
      return { ok: true, handle: request.params.handle };
    } catch (error) {
      return reply.code(400).send({ error: errMsg(error, 'Could not delete credential') });
    }
  });
}
