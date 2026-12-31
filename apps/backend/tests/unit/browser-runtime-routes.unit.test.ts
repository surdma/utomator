import { randomBytes } from 'node:crypto';
import Fastify from 'fastify';
import { describe, expect, test } from 'vitest';
import { CredentialVault } from '../../src/infrastructure/browser/credential-vault.js';
import {
  BrowserProfilePool,
  type ManagedBrowserHandle,
} from '../../src/infrastructure/browser/profile-pool.js';
import { registerBrowserRuntimeRoutes } from '../../src/interface/http/browser-runtime.js';

function createStubHandle(): ManagedBrowserHandle {
  let viewing = false;
  let url = 'https://example.com';
  return {
    isViewing: () => viewing,
    async beginView() {
      viewing = true;
    },
    async endView() {
      viewing = false;
    },
    frame: () => (viewing ? 'fake-jpeg-base64' : undefined),
    currentUrl: () => url,
    async navigate(next: string) {
      url = next;
    },
    async relay() {},
    async inspectPage() {
      if (url.includes('/login')) {
        return {
          url,
          title: 'Sign in',
          bodyText: 'Please sign in to your account',
          inputs: [
            { name: 'email', type: 'email', label: 'Email' },
            { name: 'password', type: 'password', label: 'Password' },
          ],
        };
      }
      return { url, title: 'Home', bodyText: 'Welcome', inputs: [] };
    },
    async fillForm() {},
    async close() {
      viewing = false;
    },
  };
}

describe('browser-runtime HTTP routes', () => {
  test('supports pool telemetry, activate/headless toggle, HITL auto-escalation, vault save/mask, and form submit', async () => {
    const app = Fastify();
    const vault = new CredentialVault({ ownerId: 'local-owner', masterKey: randomBytes(32) });
    const pool = new BrowserProfilePool({
      maxActiveProfiles: 3,
      vault,
      launchProfile: async () => createStubHandle(),
    });
    registerBrowserRuntimeRoutes(app, pool, vault);

    const initial = (await app.inject('/browser/pool')).json();
    expect(initial.activeCount).toBe(0);

    // Acquire headless (no screencast)
    const acq = await app.inject({ method: 'POST', url: '/browser/profiles/user-42/acquire' });
    expect(acq.statusCode).toBe(200);
    expect(acq.json().mode).toBe('headless');
    expect(acq.json().streaming).toBe(false);

    // Navigate to login -> auto-escalates to interactive-hitl with pendingForm
    const nav = await app.inject({
      method: 'POST',
      url: '/browser/profiles/user-42/navigate',
      payload: { url: 'https://example.com/login' },
    });
    expect(nav.statusCode).toBe(200);
    expect(nav.json().mode).toBe('interactive-hitl');
    expect(nav.json().hitlReason).toBe('auth-wall');
    expect(nav.json().pendingForm.fields).toHaveLength(2);

    // Save credential to vault -> masked response
    const saved = await app.inject({
      method: 'POST',
      url: '/browser/vault',
      payload: {
        handle: 'example-login',
        profileKey: 'user-42',
        label: 'Example Account',
        fields: { email: 'user42@example.com', password: 'secret-value' },
      },
    });
    expect(saved.statusCode).toBe(201);
    expect(JSON.stringify(saved.json())).not.toContain('secret-value');

    // Submit form via vaultHandle -> resolves HITL and returns to headless
    const submitted = await app.inject({
      method: 'POST',
      url: '/browser/profiles/user-42/form/submit',
      payload: { vaultHandle: 'example-login' },
    });
    expect(submitted.statusCode).toBe(200);
    expect(submitted.json().mode).toBe('headless');
    expect(submitted.json().streaming).toBe(false);

    // Hibernate -> back to cold
    const hib = await app.inject({ method: 'POST', url: '/browser/profiles/user-42/hibernate' });
    expect(hib.statusCode).toBe(200);
    expect((await app.inject('/browser/pool')).json().activeCount).toBe(0);

    await pool.closeAll();
    await app.close();
  });

  test('POST /browser/profiles/:key/input accepts atomic batched events in strict order', async () => {
    const received: unknown[] = [];
    const app = Fastify();
    const vault = new CredentialVault({ ownerId: 'local-owner', masterKey: randomBytes(32) });
    const pool = new BrowserProfilePool({
      maxActiveProfiles: 2,
      vault,
      launchProfile: async () => {
        const base = createStubHandle();
        return {
          ...base,
          async relay(ev) {
            received.push(ev);
          },
          async relayBatch(events) {
            received.push(...events);
          },
        };
      },
    });
    registerBrowserRuntimeRoutes(app, pool, vault);

    await app.inject({ method: 'POST', url: '/browser/profiles/user-batch/control' });
    const res = await app.inject({
      method: 'POST',
      url: '/browser/profiles/user-batch/input',
      payload: {
        events: [
          { kind: 'pointer', phase: 'down', x: 120, y: 240, button: 'left', buttons: 1 },
          { kind: 'pointer', phase: 'up', x: 120, y: 240, button: 'left', buttons: 0 },
        ],
      },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
    expect(received).toEqual([
      { kind: 'pointer', phase: 'down', x: 120, y: 240, button: 'left', buttons: 1 },
      { kind: 'pointer', phase: 'up', x: 120, y: 240, button: 'left', buttons: 0 },
    ]);

    await pool.closeAll();
    await app.close();
  });
});
