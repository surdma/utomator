import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import { loadVaultMasterKey } from '../connect/session-vault.js';
import type { DocumentStore } from '../db/documents.js';

/**
 * Per-owner encrypted Playwright `storageState` vault.
 *
 * Enables horizontal scaling across stateless `engine` containers:
 * any worker replica can hydrate a user's isolated `BrowserContext` from
 * this vault and persist refreshed cookies/localStorage on stop or eviction.
 *
 * Payloads are gzip-compressed and encrypted at rest with AES-256-GCM using
 * a per-owner HKDF-SHA256 subkey.
 */

export const STORAGE_STATE_NAMESPACE = 'browser-storage-state';
const KEY_INFO = 'browser-storage-state-v1';
const PROFILE_KEY_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,79}$/;

export interface BrowserStorageState {
  cookies: Array<Record<string, unknown>>;
  origins: Array<Record<string, unknown>>;
}

interface StoredStateEnvelope {
  profileKey: string;
  updatedAt: string;
  ciphertext: string;
  iv: string;
  tag: string;
  compressed: true;
  v: 1;
}

export interface StorageStateVaultOptions {
  ownerId: string;
  masterKey?: Buffer | null;
  getDocuments?: () => DocumentStore | undefined;
}

function deriveOwnerKey(master: Buffer, ownerId: string): Buffer {
  return Buffer.from(
    hkdfSync('sha256', master, Buffer.from(ownerId, 'utf8'), Buffer.from(KEY_INFO, 'utf8'), 32),
  );
}

function validateProfileKey(raw: string): string {
  const key = typeof raw === 'string' ? raw.trim() : '';
  if (!key || key.includes('..') || !PROFILE_KEY_PATTERN.test(key)) {
    throw new Error('Invalid browser profile key');
  }
  return key;
}

export class StorageStateVault {
  private readonly ownerId: string;
  private readonly explicitMaster?: Buffer | null;
  private readonly getDocuments?: () => DocumentStore | undefined;
  private readonly memoryStore = new Map<string, StoredStateEnvelope>();
  private ephemeralLocalKey?: Buffer;

  constructor(options: StorageStateVaultOptions) {
    this.ownerId = options.ownerId;
    this.explicitMaster = options.masterKey;
    this.getDocuments = options.getDocuments;
  }

  private resolveOwnerKey(): Buffer {
    const configured =
      this.explicitMaster !== undefined ? this.explicitMaster : loadVaultMasterKey();
    if (configured) return deriveOwnerKey(configured, this.ownerId);
    if (process.env.UTOMATOR_INTERNAL_OWNER_ID) {
      throw new Error('UTOMATOR_SESSION_ENCRYPTION_KEY is required in hosted mode');
    }
    if (!this.ephemeralLocalKey) {
      this.ephemeralLocalKey = randomBytes(32);
    }
    return deriveOwnerKey(this.ephemeralLocalKey, this.ownerId);
  }

  private encryptState(state: BrowserStorageState): {
    ciphertext: string;
    iv: string;
    tag: string;
  } {
    const key = this.resolveOwnerKey();
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const compressed = gzipSync(Buffer.from(JSON.stringify(state), 'utf8'));
    const ciphertext = Buffer.concat([cipher.update(compressed), cipher.final()]);
    return {
      ciphertext: ciphertext.toString('base64'),
      iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
    };
  }

  private decryptState(envelope: StoredStateEnvelope): BrowserStorageState | null {
    try {
      const key = this.resolveOwnerKey();
      const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(envelope.iv, 'base64'));
      decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'));
      const compressed = Buffer.concat([
        decipher.update(Buffer.from(envelope.ciphertext, 'base64')),
        decipher.final(),
      ]);
      const json = envelope.compressed
        ? gunzipSync(compressed).toString('utf8')
        : compressed.toString('utf8');
      const parsed = JSON.parse(json) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
      const obj = parsed as Partial<BrowserStorageState>;
      return {
        cookies: Array.isArray(obj.cookies) ? obj.cookies : [],
        origins: Array.isArray(obj.origins) ? obj.origins : [],
      };
    } catch {
      return null;
    }
  }

  async save(rawProfileKey: string, state: BrowserStorageState): Promise<void> {
    const profileKey = validateProfileKey(rawProfileKey);
    const normalized: BrowserStorageState = {
      cookies: Array.isArray(state?.cookies) ? state.cookies : [],
      origins: Array.isArray(state?.origins) ? state.origins : [],
    };
    const encrypted = this.encryptState(normalized);
    const envelope: StoredStateEnvelope = {
      profileKey,
      updatedAt: new Date().toISOString(),
      ...encrypted,
      compressed: true,
      v: 1,
    };

    const docs = this.getDocuments?.();
    if (docs) {
      const existing = await docs.get<StoredStateEnvelope>(STORAGE_STATE_NAMESPACE, profileKey);
      await docs.put(STORAGE_STATE_NAMESPACE, profileKey, envelope, existing?.version ?? 0);
      return;
    }
    this.memoryStore.set(profileKey, envelope);
  }

  async load(rawProfileKey: string): Promise<BrowserStorageState | null> {
    const profileKey = validateProfileKey(rawProfileKey);
    const docs = this.getDocuments?.();
    const envelope = docs
      ? (await docs.get<StoredStateEnvelope>(STORAGE_STATE_NAMESPACE, profileKey))?.value
      : this.memoryStore.get(profileKey);
    if (!envelope) return null;
    return this.decryptState(envelope);
  }

  async remove(rawProfileKey: string): Promise<void> {
    const profileKey = validateProfileKey(rawProfileKey);
    const docs = this.getDocuments?.();
    if (docs) {
      const existing = await docs.get<StoredStateEnvelope>(STORAGE_STATE_NAMESPACE, profileKey);
      if (existing) {
        await docs.remove(STORAGE_STATE_NAMESPACE, profileKey, existing.version);
      }
      return;
    }
    this.memoryStore.delete(profileKey);
  }
}
