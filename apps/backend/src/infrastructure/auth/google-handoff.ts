import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

export interface HandoffUser {
  id: string;
  name: string;
  email: string;
}

export interface HandoffPayload {
  sessionCookies: string[];
  user: HandoffUser;
}

interface HandoffEntry {
  handoffId: string;
  challenge: string;
  expiresAt: number;
  payload?: HandoffPayload;
}

export type HandoffStatus = 'pending' | 'ready' | 'expired';

/**
 * Single-use PKCE-verified handoff store for completing Google OAuth when an
 * embedded webview ejects the login flow into an external browser tab.
 */
export class GoogleHandoffStore {
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly entries = new Map<string, HandoffEntry>();

  constructor(options: { ttlMs?: number; now?: () => number } = {}) {
    this.ttlMs = options.ttlMs ?? 5 * 60 * 1000;
    this.now = options.now ?? (() => Date.now());
  }

  private pruneExpired(): void {
    const current = this.now();
    for (const [id, entry] of this.entries.entries()) {
      if (entry.expiresAt <= current) {
        this.entries.delete(id);
      }
    }
  }

  create(challenge: string): { handoffId: string; expiresAt: number } {
    this.pruneExpired();
    const clean = typeof challenge === 'string' ? challenge.trim() : '';
    if (!clean || clean.length < 32 || !/^[A-Za-z0-9_-]+$/.test(clean)) {
      throw new Error('Invalid PKCE challenge');
    }
    const handoffId = randomBytes(24).toString('base64url');
    const expiresAt = this.now() + this.ttlMs;
    this.entries.set(handoffId, { handoffId, challenge: clean, expiresAt });
    return { handoffId, expiresAt };
  }

  complete(handoffId: string, payload: HandoffPayload): boolean {
    this.pruneExpired();
    const entry = this.entries.get(handoffId);
    if (!entry || entry.payload) return false;
    if (!Array.isArray(payload.sessionCookies) || payload.sessionCookies.length === 0) return false;
    entry.payload = {
      sessionCookies: [...payload.sessionCookies],
      user: { ...payload.user },
    };
    return true;
  }

  status(handoffId: string): HandoffStatus {
    this.pruneExpired();
    const entry = this.entries.get(handoffId);
    if (!entry) return 'expired';
    return entry.payload ? 'ready' : 'pending';
  }

  claim(handoffId: string, verifier: string): HandoffPayload {
    this.pruneExpired();
    const entry = this.entries.get(handoffId);
    if (!entry || !entry.payload) {
      throw new Error('Handoff expired or not ready');
    }
    const cleanVerifier = typeof verifier === 'string' ? verifier.trim() : '';
    const computed = createHash('sha256').update(cleanVerifier).digest('base64url');
    const expectedBuf = Buffer.from(entry.challenge, 'utf8');
    const actualBuf = Buffer.from(computed, 'utf8');
    if (expectedBuf.length !== actualBuf.length || !timingSafeEqual(expectedBuf, actualBuf)) {
      throw new Error('Invalid handoff verifier');
    }
    const payload = entry.payload;
    this.entries.delete(handoffId);
    return payload;
  }
}
