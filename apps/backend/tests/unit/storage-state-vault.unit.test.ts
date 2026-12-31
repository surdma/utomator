import { randomBytes } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import {
  STORAGE_STATE_NAMESPACE,
  StorageStateVault,
  type BrowserStorageState,
} from '../../src/infrastructure/browser/storage-state-vault.js';
import type { DocumentRecord, DocumentStore } from '../../src/infrastructure/db/documents.js';

function createFakeDocumentStore(ownerId = 'local-owner') {
  const rows = new Map<string, DocumentRecord<unknown>>();
  const keyOf = (ns: string, key: string) => `${ns}:${key}`;
  const store: DocumentStore = {
    dialect: 'sqlite',
    ownerId,
    async get<T>(namespace: string, key: string) {
      const found = rows.get(keyOf(namespace, key));
      return found ? ({ ...found } as DocumentRecord<T>) : null;
    },
    async list<T>(namespace: string) {
      const prefix = `${namespace}:`;
      const out: Array<DocumentRecord<T>> = [];
      for (const [k, v] of rows.entries()) {
        if (k.startsWith(prefix)) out.push({ ...v } as DocumentRecord<T>);
      }
      return out;
    },
    async put<T>(namespace: string, key: string, value: T, expectedVersion: number) {
      const full = keyOf(namespace, key);
      const existing = rows.get(full);
      const currentVersion = existing?.version ?? 0;
      if (currentVersion !== expectedVersion) {
        throw new Error('Version conflict');
      }
      const nextVersion = currentVersion + 1;
      rows.set(full, { key, version: nextVersion, value: structuredClone(value) });
      return nextVersion;
    },
    async remove(namespace: string, key: string, expectedVersion: number) {
      const full = keyOf(namespace, key);
      const existing = rows.get(full);
      if (!existing || existing.version !== expectedVersion) {
        throw new Error('Version conflict');
      }
      rows.delete(full);
    },
    async close() {},
  };
  return { store, rows };
}

describe('StorageStateVault', () => {
  const sampleState: BrowserStorageState = {
    cookies: [
      {
        name: 'li_at',
        value: 'super-secret-linkedin-cookie',
        domain: '.linkedin.com',
        path: '/',
        httpOnly: true,
        secure: true,
      },
      {
        name: 'auth_token',
        value: 'super-secret-x-token',
        domain: '.x.com',
        path: '/',
        httpOnly: true,
        secure: true,
      },
    ],
    origins: [
      {
        origin: 'https://x.com',
        localStorage: [{ name: 'theme', value: 'light' }],
      },
    ],
  };

  test('encrypts and round-trips storageState with gzip+AES-256-GCM without plaintext cookies at rest', async () => {
    const masterKey = randomBytes(32);
    const { store, rows } = createFakeDocumentStore('local-owner');
    const vault = new StorageStateVault({
      ownerId: 'local-owner',
      masterKey,
      getDocuments: () => store,
    });

    await vault.save('acct-user-1', sampleState);

    const rawRow = rows.get(`${STORAGE_STATE_NAMESPACE}:acct-user-1`);
    expect(rawRow).toBeDefined();
    expect(rawRow?.version).toBe(1);
    const serialized = JSON.stringify(rawRow?.value);
    expect(serialized).not.toContain('super-secret-linkedin-cookie');
    expect(serialized).not.toContain('super-secret-x-token');
    expect(serialized).not.toContain('li_at');

    const loaded = await vault.load('acct-user-1');
    expect(loaded).toEqual(sampleState);
  });

  test('enforces per-owner HKDF isolation and master-key isolation', async () => {
    const masterKey = randomBytes(32);
    const { store } = createFakeDocumentStore('local-owner');

    const ownerAVault = new StorageStateVault({
      ownerId: 'local-owner',
      masterKey,
      getDocuments: () => store,
    });
    const ownerBVault = new StorageStateVault({
      ownerId: '11111111-1111-4111-8111-111111111111',
      masterKey,
      getDocuments: () => store,
    });
    const wrongKeyVault = new StorageStateVault({
      ownerId: 'local-owner',
      masterKey: randomBytes(32),
      getDocuments: () => store,
    });

    await ownerAVault.save('acct-iso', sampleState);
    expect(await ownerBVault.load('acct-iso')).toBeNull();
    expect(await wrongKeyVault.load('acct-iso')).toBeNull();
    expect(await ownerAVault.load('acct-iso')).toEqual(sampleState);
  });

  test('updates existing version cleanly via compare-and-swap (0 -> 1 -> 2) and supports remove', async () => {
    const masterKey = randomBytes(32);
    const { store, rows } = createFakeDocumentStore('local-owner');
    const vault = new StorageStateVault({
      ownerId: 'local-owner',
      masterKey,
      getDocuments: () => store,
    });

    await vault.save('acct-cas', sampleState);
    expect(rows.get(`${STORAGE_STATE_NAMESPACE}:acct-cas`)?.version).toBe(1);

    const updated: BrowserStorageState = {
      cookies: [{ name: 'sessionid', value: 'ig-updated', domain: '.instagram.com', path: '/' }],
      origins: [],
    };
    await vault.save('acct-cas', updated);
    expect(rows.get(`${STORAGE_STATE_NAMESPACE}:acct-cas`)?.version).toBe(2);
    expect(await vault.load('acct-cas')).toEqual(updated);

    await vault.remove('acct-cas');
    expect(await vault.load('acct-cas')).toBeNull();
    expect(rows.has(`${STORAGE_STATE_NAMESPACE}:acct-cas`)).toBe(false);
  });
});
