import { createHash, randomBytes } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import { GoogleHandoffStore } from '../../src/infrastructure/auth/google-handoff.js';

function makePkcePair() {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

describe('GoogleHandoffStore (PKCE embedded-browser OAuth bridge)', () => {
  test('creates pending handoff, completes with session cookies, and allows single-use PKCE claim', () => {
    let now = 1_000_000;
    const store = new GoogleHandoffStore({ ttlMs: 60_000, now: () => now });
    const { verifier, challenge } = makePkcePair();

    const created = store.create(challenge);
    expect(store.status(created.handoffId)).toBe('pending');

    const completed = store.complete(created.handoffId, {
      sessionCookies: ['better-auth.session_token=tok_abc123; Path=/; HttpOnly; SameSite=Lax'],
      user: { id: 'u1', name: 'Alex', email: 'alex@gmail.com' },
    });
    expect(completed).toBe(true);
    expect(store.status(created.handoffId)).toBe('ready');

    // Wrong verifier is rejected and does NOT consume the token
    expect(() => store.claim(created.handoffId, 'wrong-verifier')).toThrow(/Invalid handoff verifier/);
    expect(store.status(created.handoffId)).toBe('ready');

    // Valid verifier succeeds once
    const claimed = store.claim(created.handoffId, verifier);
    expect(claimed.user.email).toBe('alex@gmail.com');
    expect(claimed.sessionCookies[0]).toContain('tok_abc123');

    // Replay is rejected (single-use)
    expect(store.status(created.handoffId)).toBe('expired');
    expect(() => store.claim(created.handoffId, verifier)).toThrow(/expired|not ready/i);
  });

  test('expires handoffs after TTL', () => {
    let now = 10_000;
    const store = new GoogleHandoffStore({ ttlMs: 5_000, now: () => now });
    const { verifier, challenge } = makePkcePair();

    const created = store.create(challenge);
    now += 6_000;

    expect(store.status(created.handoffId)).toBe('expired');
    expect(
      store.complete(created.handoffId, {
        sessionCookies: ['better-auth.session_token=tok_late'],
        user: { id: 'u2', name: 'Late', email: 'late@gmail.com' },
      }),
    ).toBe(false);
    expect(() => store.claim(created.handoffId, verifier)).toThrow();
  });
});
