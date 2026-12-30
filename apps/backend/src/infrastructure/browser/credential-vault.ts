import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import type { CredentialMetadata } from '../../domain/browser-profile.js';
import { loadVaultMasterKey } from '../connect/session-vault.js';
import type { DocumentStore } from '../db/documents.js';

/**
 * Per-owner encrypted credential vault for browser profile login & form autofill.
 *
 * Plaintext secrets are encrypted at rest with AES-256-GCM using a per-owner
 * HKDF-SHA256 subkey. Listing endpoints return masked metadata ONLY; decrypted
 * values are read solely inside the backend to inject directly into Chromium.
 */

export const CREDENTIAL_VAULT_NAMESPACE = 'browser-credential-vault';
const KEY_INFO = 'browser-credential-vault-v1';
const HANDLE_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/;

export interface CredentialInput {
  handle: string;
  profileKey: string;
  label: string;
  fields: Record<string, string>;
}

export interface DecryptedCredential {
  handle: string;
  profileKey: string;
  label: string;
  fields: Record<string, string>;
  updatedAt: string;
}

interface StoredCredentialEnvelope {
  handle: string;
  profileKey: string;
  label: string;
  fieldNames: string[];
  updatedAt: string;
  ciphertext: string;
  iv: string;
  tag: string;
  v: 1;
}

export interface CredentialVaultOptions {
  ownerId: string;
  masterKey?: Buffer | null;
  getDocuments?: () => DocumentStore | undefined;
}

function deriveOwnerKey(master: Buffer, ownerId: string): Buffer {
  return Buffer.from(
    hkdfSync('sha256', master, Buffer.from(ownerId, 'utf8'), Buffer.from(KEY_INFO, 'utf8'), 32),
  );
}

function validateHandle(raw: string): string {
  const handle = typeof raw === 'string' ? raw.trim() : '';
  if (!handle || !HANDLE_PATTERN.test(handle)) {
    throw new Error('Invalid credential handle');
  }
  return handle;
}

export class CredentialVault {
  private readonly ownerId: string;
  private readonly explicitMaster?: Buffer | null;
  private readonly getDocuments?: () => DocumentStore | undefined;
  private readonly memoryStore = new Map<string, StoredCredentialEnvelope>();
  private ephemeralLocalKey?: Buffer;

  constructor(options: CredentialVaultOptions) {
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

  private encryptFields(fields: Record<string, string>): {
    ciphertext: string;
    iv: string;
    tag: string;
  } {
    const key = this.resolveOwnerKey();
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const plaintext = JSON.stringify(fields);
    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    return {
      ciphertext: ciphertext.toString('base64'),
      iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
    };
  }

  private decryptFields(envelope: StoredCredentialEnvelope): Record<string, string> | null {
    try {
      const key = this.resolveOwnerKey();
      const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(envelope.iv, 'base64'));
      decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'));
      const plaintext = Buffer.concat([
        decipher.update(Buffer.from(envelope.ciphertext, 'base64')),
        decipher.final(),
      ]).toString('utf8');
      const parsed = JSON.parse(plaintext) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
      return parsed as Record<string, string>;
    } catch {
      return null;
    }
  }

  async save(input: CredentialInput): Promise<CredentialMetadata> {
    const handle = validateHandle(input.handle);
    const label = (input.label || handle).trim().slice(0, 120);
    const sanitized: Record<string, string> = {};
    for (const [k, v] of Object.entries(input.fields || {})) {
      if (typeof v === 'string' && v.length > 0 && k.trim().length > 0) {
        sanitized[k.trim()] = v;
      }
    }
    const fieldNames = Object.keys(sanitized);
    if (fieldNames.length === 0) {
      throw new Error('Credential must include at least one non-empty field');
    }
    const updatedAt = new Date().toISOString();
    const encrypted = this.encryptFields(sanitized);
    const envelope: StoredCredentialEnvelope = {
      handle,
      profileKey: input.profileKey,
      label,
      fieldNames,
      updatedAt,
      ...encrypted,
      v: 1,
    };

    const docs = this.getDocuments?.();
    if (docs) {
      const existing = await docs.get<StoredCredentialEnvelope>(
        CREDENTIAL_VAULT_NAMESPACE,
        handle,
      );
      await docs.put(CREDENTIAL_VAULT_NAMESPACE, handle, envelope, existing?.version ?? 0);
    } else {
      this.memoryStore.set(handle, envelope);
    }

    return {
      handle,
      profileKey: input.profileKey,
      label,
      fieldNames,
      updatedAt,
      hasValue: true,
    };
  }

  async list(profileKey?: string): Promise<CredentialMetadata[]> {
    const docs = this.getDocuments?.();
    const envelopes = docs
      ? (await docs.list<StoredCredentialEnvelope>(CREDENTIAL_VAULT_NAMESPACE)).map((r) => r.value)
      : [...this.memoryStore.values()];

    return envelopes
      .filter((e) => !profileKey || e.profileKey === profileKey)
      .map((e) => ({
        handle: e.handle,
        profileKey: e.profileKey,
        label: e.label,
        fieldNames: e.fieldNames,
        updatedAt: e.updatedAt,
        hasValue: true as const,
      }));
  }

  async getDecrypted(handle: string): Promise<DecryptedCredential | null> {
    const clean = validateHandle(handle);
    const docs = this.getDocuments?.();
    const envelope = docs
      ? (await docs.get<StoredCredentialEnvelope>(CREDENTIAL_VAULT_NAMESPACE, clean))?.value
      : this.memoryStore.get(clean);
    if (!envelope) return null;
    const fields = this.decryptFields(envelope);
    if (!fields) return null;
    return {
      handle: envelope.handle,
      profileKey: envelope.profileKey,
      label: envelope.label,
      fields,
      updatedAt: envelope.updatedAt,
    };
  }

  async remove(handle: string): Promise<void> {
    const clean = validateHandle(handle);
    const docs = this.getDocuments?.();
    if (docs) {
      const existing = await docs.get<StoredCredentialEnvelope>(
        CREDENTIAL_VAULT_NAMESPACE,
        clean,
      );
      if (existing) {
        await docs.remove(CREDENTIAL_VAULT_NAMESPACE, clean, existing.version);
      }
      return;
    }
    this.memoryStore.delete(clean);
  }
}
