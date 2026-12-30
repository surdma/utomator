import type { FastifyInstance } from 'fastify';
import type { FormFieldDescriptor, HitlReason } from '../../domain/browser-profile.js';
import type { CredentialVault } from '../../infrastructure/browser/credential-vault.js';
import type { BrowserProfilePool } from '../../infrastructure/browser/profile-pool.js';
import type { BrokerInput } from '../../infrastructure/browser/streaming-signin.js';

/**
 * Multi-user browser profile runtime, headless<->UI switching, HITL form prompts,
 * and encrypted credential vault routes. Thin HTTP adapter over BrowserProfilePool.
 */
export function registerBrowserRuntimeRoutes(
  app: FastifyInstance,
  pool: BrowserProfilePool,
  vault: CredentialVault,
) {
  const errMsg = (error: unknown, fallback: string) =>
    error instanceof Error ? error.message : fallback;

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

  app.post<{ Params: { profileKey: string }; Body: BrokerInput }>(
    '/browser/profiles/:profileKey/input',
    async (request, reply) => {
      try {
        await pool.sendInput(request.params.profileKey, request.body);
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
