import { randomUUID } from 'node:crypto';
import type { Page } from 'playwright';
import type { BrowserPort } from '../browser/provider.js';
import { BrowserSession } from '../browser/session.js';
import type { BrokerInput } from '../browser/streaming-signin.js';
import type { DocumentStore } from '../db/documents.js';
import { AccountStore, type SocialAccount, type SocialPlatform } from '../profile/account-store.js';
import type { AuditAction, PendingConnection } from './connector-consts.js';
import type { SessionDeps } from './connector-session.js';
import { ConnectorSession } from './connector-session.js';
import { ConnectorStatus, type StatusDeps } from './connector-status.js';
import type { VerifierDeps } from './connector-verifier.js';
import { ConnectorVerifier } from './connector-verifier.js';
import { type ConnectionRecord, ConnectorRecordStore } from './store.js';

export type { ConnectionStatus } from './connector-status.js';

export class ConnectorService {
  private sessions = new Map<string, BrowserPort>();
  private pending = new Map<string, PendingConnection>();
  private checks = new Map<string, Promise<{ status: string; accountId: string }>>();
  private readonly store: ConnectorRecordStore;
  private documents?: DocumentStore;
  private readonly status: ConnectorStatus;
  private readonly session: ConnectorSession;
  private readonly verifier: ConnectorVerifier;
  setDocuments(documents: DocumentStore) {
    this.documents = documents;
    this.store.setDocuments(documents);
  }
  constructor(
    private readonly accounts = new AccountStore(),
    private readonly makeBrowser: () => BrowserPort = () => new BrowserSession(),
    root = process.cwd(),
  ) {
    this.root = root;
    this.store = new ConnectorRecordStore(root);
    const statusDeps: StatusDeps = {
      accounts,
      store: this.store,
      sessions: this.sessions,
      pending: this.pending,
    };
    const sessionDeps: SessionDeps = {
      accounts,
      store: this.store,
      sessions: this.sessions,
      pending: this.pending,
      makeBrowser: this.makeBrowser,
      root: this.root,
      audit: (action, account) => this.audit(action, account),
    };
    const verifierDeps: VerifierDeps = {
      accounts,
      store: this.store,
      sessions: this.sessions,
      pending: this.pending,
      checks: this.checks,
      makeBrowser: this.makeBrowser,
      audit: (action, account) => this.audit(action, account),
    };
    this.status = new ConnectorStatus(statusDeps);
    this.session = new ConnectorSession(sessionDeps);
    this.verifier = new ConnectorVerifier(verifierDeps);
  }
  private readonly root: string;

  private async update(id: string, record: ConnectionRecord | null) {
    return this.store.update(id, record);
  }

  capabilities() {
    return this.status.capabilities();
  }
  async list() {
    return this.status.list();
  }
  async requireConnected(id: string, platform: string, profileUrl?: string) {
    return this.status.requireConnected(id, platform, profileUrl);
  }
  async start(platform: SocialPlatform) {
    return this.session.start(platform);
  }
  async signInFrame(id: string) {
    return this.session.signInFrame(id);
  }
  async signInInput(id: string, event: BrokerInput) {
    return this.session.signInInput(id, event);
  }
  async begin(id: string) {
    return this.session.begin(id);
  }
  async check(id: string) {
    return this.verifier.check(id);
  }
  async sync(id: string) {
    return this.verifier.sync(id);
  }
  async verify(page: Page, account: SocialAccount, navigate = true) {
    return this.verifier.verify(page, account, navigate);
  }
  async discover(page: Page, platform: 'linkedin' | 'x') {
    return this.verifier.discover(page, platform);
  }
  async absorbProfile(page: Page, platform: 'linkedin' | 'x') {
    return this.verifier.absorbProfile(page, platform);
  }
  async expire(id: string) {
    return this.session.expire(id);
  }
  async disconnect(id: string) {
    return this.session.disconnect(id);
  }
  async profileKeyFor(accountId: string): Promise<string | undefined> {
    return (await this.store.get())[accountId]?.profileKey;
  }
  /**
   * Register or refresh a real social login discovered from a user's persistent Chrome profile.
   * Enforces strictly 1 connected account per platform until disconnected/logged out.
   */
  async registerProfileConnection(input: {
    platform: 'linkedin' | 'x' | 'instagram';
    handle: string;
    label: string;
    profileUrl: string;
    avatarUrl?: string;
    profileKey: string;
  }): Promise<{ accountId: string; status: 'connected' }> {
    const [state, records] = await Promise.all([this.accounts.get(), this.store.get()]);
    const existing = state.socialAccounts.find((item) => item.platform === input.platform);
    let accountId: string;

    if (existing) {
      const sameHandle = existing.handle.toLowerCase() === input.handle.toLowerCase();
      if (sameHandle) {
        accountId = existing.id;
      } else {
        const verified = records[existing.id];
        if (verified?.platform === input.platform) {
          throw new Error(
            `PLATFORM_ALREADY_CONNECTED: Log out of ${input.platform} before connecting a different account.`,
          );
        }
        await this.accounts.removeSocial(state.revision, existing.id);
        accountId = existing.id;
      }
    } else {
      accountId = randomUUID();
    }

    await this.accounts.linkVerifiedSocial(accountId, {
      platform: input.platform,
      label: input.label,
      handle: input.handle,
      profileUrl: input.profileUrl,
      ...(input.avatarUrl ? { avatarUrl: input.avatarUrl } : {}),
    });
    await this.store.update(accountId, {
      accountId,
      verifiedAt: new Date().toISOString(),
      platform: input.platform,
      handle: input.handle,
      profileUrl: input.profileUrl,
      profileKey: input.profileKey,
    });
    const updated = (await this.accounts.get()).socialAccounts.find((item) => item.id === accountId);
    await this.audit('session-verified', updated);
    return { accountId, status: 'connected' };
  }
  /** Remove a platform's account and verified record when logged out from the Chrome profile. */
  async disconnectProfilePlatform(platform: 'linkedin' | 'x' | 'instagram'): Promise<void> {
    const state = await this.accounts.get();
    const matches = state.socialAccounts.filter((item) => item.platform === platform);
    if (matches.length === 0) return;
    let revision = state.revision;
    for (const row of matches) {
      await this.store.update(row.id, null);
      const next = await this.accounts.removeSocial(revision, row.id);
      revision = next.revision;
      await this.audit('disconnected', row);
    }
  }
  private async audit(action: AuditAction, account?: SocialAccount) {
    if (!this.documents) return;
    try {
      const existing = await this.documents.get<
        Array<{
          time: string;
          accountId: string;
          platform: string;
          action: AuditAction;
        }>
      >('connectors', 'audit');
      const entries = existing?.value ?? [];
      entries.push({
        time: new Date().toISOString(),
        accountId: account?.id ?? '-',
        platform: account?.platform ?? '-',
        action,
      });
      await this.documents.put('connectors', 'audit', entries.slice(-200), existing?.version ?? 0);
    } catch {
      // An audit failure must never block connection management; state persists in connectors store.
    }
  }
}
