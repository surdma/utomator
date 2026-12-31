import { describe, expect, test } from 'vitest';
import { deriveChromeProfileKey } from '../../src/domain/user-profile.js';

describe('deriveChromeProfileKey', () => {
  test('derives a deterministic, unique, non-generic Chrome profile key per user account', () => {
    const a1 = deriveChromeProfileKey({ id: 'usr_123', email: 'alice.smith@gmail.com' });
    const a2 = deriveChromeProfileKey({ id: 'usr_123', email: 'alice.smith@gmail.com' });
    const b1 = deriveChromeProfileKey({ id: 'usr_456', email: 'bob@gmail.com' });

    expect(a1).toBe(a2);
    expect(a1).not.toBe(b1);
    expect(a1).toMatch(/^acct-[a-z0-9-]+-[a-f0-9]{10}$/);
    expect(a1).not.toContain('user-001');
  });

  test('sanitizes special characters in email and stays within safe length', () => {
    const key = deriveChromeProfileKey({
      id: 'usr_999',
      email: 'First+Tag.Name_2026@sub.company-domain.co.uk',
    });
    expect(key.length).toBeLessThanOrEqual(60);
    expect(key).not.toContain('..');
    expect(key).toMatch(/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,79}$/);
  });
});
