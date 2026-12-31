import { createHash } from 'node:crypto';
import { validateProfileKey } from './browser-profile.js';

/**
 * Derive a deterministic, unique Chrome profile key bound to a signed-in user's
 * Google/Better Auth identity so every user gets their own isolated browser profile.
 */
export function deriveChromeProfileKey(identity: { id: string; email: string }): string {
  const email = (identity.email || '').trim().toLowerCase();
  const id = (identity.id || '').trim();
  if (!id || !email) {
    throw new Error('Authenticated user id and email are required to derive a Chrome profile key');
  }
  const localPart = (email.split('@')[0] || 'member')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 20) || 'member';
  const digest = createHash('sha256')
    .update(`${id}:${email}`)
    .digest('hex')
    .slice(0, 10);
  return validateProfileKey(`acct-${localPart}-${digest}`);
}
