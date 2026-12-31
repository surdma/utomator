import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { ConnectorService } from '../../src/infrastructure/connect/service.js';
import { AccountStore } from '../../src/infrastructure/profile/account-store.js';
import { removeTemp } from '../support/remove-temp.js';

describe('ConnectorService profile-backed social connections', () => {
  test('registers LinkedIn, X, and Instagram from a persistent Chrome profile and enforces 1-per-platform', async () => {
    const root = await mkdtemp(join(tmpdir(), 'utomator-connector-profile-'));
    try {
      const accounts = new AccountStore(root);
      const connectors = new ConnectorService(accounts, undefined, root);
      const profileKey = 'acct-alice-1234567890';

      const li = await connectors.registerProfileConnection({
        platform: 'linkedin',
        handle: 'alice-dev',
        label: 'Alice Dev',
        profileUrl: 'https://www.linkedin.com/in/alice-dev/',
        profileKey,
      });
      const x = await connectors.registerProfileConnection({
        platform: 'x',
        handle: 'alice_dev',
        label: 'Alice Dev',
        profileUrl: 'https://x.com/alice_dev',
        profileKey,
      });
      const ig = await connectors.registerProfileConnection({
        platform: 'instagram',
        handle: 'alice.dev',
        label: 'Alice Dev',
        profileUrl: 'https://www.instagram.com/alice.dev/',
        profileKey,
      });

      const list = await connectors.list();
      for (const expected of [
        { id: li.accountId, platform: 'linkedin' },
        { id: x.accountId, platform: 'x' },
        { id: ig.accountId, platform: 'instagram' },
      ]) {
        const row = list.find((item) => item.id === expected.id);
        expect(row).toMatchObject({
          platform: expected.platform,
          status: 'connected',
          authentication: 'browser',
        });
        expect(row?.verifiedAt).toBeTruthy();
        expect(await connectors.profileKeyFor(expected.id)).toBe(profileKey);
      }

      // requireConnected accepts profile-backed Instagram too
      await expect(
        connectors.requireConnected(ig.accountId, 'instagram', 'https://www.instagram.com/alice.dev/'),
      ).resolves.toMatchObject({ platform: 'instagram', handle: 'alice.dev' });

      // Same-handle re-confirm reuses the existing account ID idempotently
      const liAgain = await connectors.registerProfileConnection({
        platform: 'linkedin',
        handle: 'alice-dev',
        label: 'Alice Dev',
        profileUrl: 'https://www.linkedin.com/in/alice-dev/',
        profileKey,
      });
      expect(liAgain.accountId).toBe(li.accountId);

      // Different handle on an already-connected platform is rejected until logout
      await expect(
        connectors.registerProfileConnection({
          platform: 'linkedin',
          handle: 'bob-other',
          label: 'Bob Other',
          profileUrl: 'https://www.linkedin.com/in/bob-other/',
          profileKey,
        }),
      ).rejects.toThrow(/PLATFORM_ALREADY_CONNECTED/);

      // Disconnect removes only LinkedIn; X and Instagram stay connected
      await connectors.disconnectProfilePlatform('linkedin');
      const afterDisconnect = await connectors.list();
      expect(afterDisconnect.find((item) => item.platform === 'linkedin')).toBeUndefined();
      expect(afterDisconnect.find((item) => item.platform === 'x')?.status).toBe('connected');
      expect(afterDisconnect.find((item) => item.platform === 'instagram')?.status).toBe('connected');

      // Now a different LinkedIn account can connect
      const bob = await connectors.registerProfileConnection({
        platform: 'linkedin',
        handle: 'bob-other',
        label: 'Bob Other',
        profileUrl: 'https://www.linkedin.com/in/bob-other/',
        profileKey,
      });
      expect(bob.status).toBe('connected');
    } finally {
      await removeTemp(root);
    }
  });
});
