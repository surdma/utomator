'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import StudioDialog from '@/components/ui/studio-dialog';
import {
  browserRuntimeApi,
  type CredentialMetadata,
  type FrameResponse,
  type PendingFormRequest,
  type PoolSnapshot,
  type ProfileMode,
} from '../api/browser-runtime-api';

const MODE_BADGE: Record<ProfileMode, { label: string; className: string }> = {
  cold: {
    label: 'Cold (0 RAM)',
    className: 'border-[#e2e8f0] bg-[#f1f5f9] text-[#64748b]',
  },
  launching: {
    label: 'Launching',
    className: 'border-[#e2e8f0] bg-[#f1f5f9] text-[#475569]',
  },
  headless: {
    label: 'Headless',
    className: 'border-[#06b6d4]/40 bg-[#06b6d4]/10 text-[#0f172a]',
  },
  watching: {
    label: 'Live View',
    className: 'border-[#06b6d4] bg-[#06b6d4]/15 text-[#0f172a]',
  },
  'interactive-hitl': {
    label: 'HITL Required',
    className: 'border-[#ec4899] bg-[#ec4899]/10 text-[#0f172a]',
  },
  evicting: {
    label: 'Hibernating',
    className: 'border-[#e2e8f0] bg-[#f1f5f9] text-[#64748b]',
  },
};

export default function BrowserRuntimePanel() {
  const [pool, setPool] = useState<PoolSnapshot | null>(null);
  const [vault, setVault] = useState<CredentialMetadata[]>([]);
  const [profileInput, setProfileInput] = useState('user-001');
  const [selectedProfile, setSelectedProfile] = useState('user-001');
  const [urlInput, setUrlInput] = useState('https://example.com');
  const [frameState, setFrameState] = useState<FrameResponse | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  // HITL form state (shared between inline chat-style card and pop-up modal)
  const [formModalOpen, setFormModalOpen] = useState(false);
  const [formValues, setFormValues] = useState<Record<string, string>>({});
  const [saveToVaultChecked, setSaveToVaultChecked] = useState(true);
  const [saveVaultHandle, setSaveVaultHandle] = useState('');
  const [saveVaultLabel, setSaveVaultLabel] = useState('');
  const lastAutoOpenedFormId = useRef<string | null>(null);

  // Vault quick-add state
  const [vaultModalOpen, setVaultModalOpen] = useState(false);
  const [newVaultHandle, setNewVaultHandle] = useState('primary-login');
  const [newVaultLabel, setNewVaultLabel] = useState('Primary Account');
  const [newVaultEmail, setNewVaultEmail] = useState('');
  const [newVaultPassword, setNewVaultPassword] = useState('');

  const refreshPool = useCallback(async () => {
    try {
      const [snapshot, vaultData] = await Promise.all([
        browserRuntimeApi.getPool(),
        browserRuntimeApi.listVault(),
      ]);
      setPool(snapshot);
      setVault(vaultData.credentials);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Browser pool unavailable');
    }
  }, []);

  useEffect(() => {
    void refreshPool();
    const timer = setInterval(() => {
      void refreshPool();
    }, 5000);
    return () => clearInterval(timer);
  }, [refreshPool]);

  const activeProfile = pool?.profiles.find((p) => p.profileKey === selectedProfile);
  const isStreaming =
    activeProfile?.mode === 'watching' || activeProfile?.mode === 'interactive-hitl';
  const pendingForm: PendingFormRequest | undefined =
    frameState?.pendingForm ?? activeProfile?.pendingForm;

  // Auto-open HITL pop-up once per new pendingForm request
  useEffect(() => {
    if (pendingForm && pendingForm.id !== lastAutoOpenedFormId.current) {
      lastAutoOpenedFormId.current = pendingForm.id;
      setFormValues({});
      setSaveVaultHandle(`${pendingForm.profileKey}-login`);
      setSaveVaultLabel(`${pendingForm.profileKey} credentials`);
      setFormModalOpen(true);
    }
  }, [pendingForm]);

  // Poll live CDP frames ONLY when watching or HITL is active
  useEffect(() => {
    if (!isStreaming) {
      setFrameState(null);
      return;
    }
    let cancelled = false;
    const poll = async () => {
      try {
        const next = await browserRuntimeApi.getFrame(selectedProfile);
        if (!cancelled) setFrameState(next);
      } catch {
        /* ignore transient frame poll errors */
      }
    };
    void poll();
    const interval = setInterval(() => {
      void poll();
    }, 450);
    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, [isStreaming, selectedProfile]);

  async function runAction(label: string, fn: () => Promise<unknown>) {
    setBusy(label);
    setError('');
    setNotice('');
    try {
      await fn();
      await refreshPool();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Action failed');
    } finally {
      setBusy(null);
    }
  }

  async function handleFormSubmit(vaultHandle?: string) {
    if (!selectedProfile) return;
    await runAction('form-submit', async () => {
      await browserRuntimeApi.submitForm(selectedProfile, {
        ...(vaultHandle ? { vaultHandle } : { values: formValues }),
        ...(!vaultHandle && saveToVaultChecked && saveVaultHandle.trim()
          ? {
              saveToVault: {
                handle: saveVaultHandle.trim(),
                label: saveVaultLabel.trim() || saveVaultHandle.trim(),
              },
            }
          : {}),
        submit: true,
      });
      setFormValues({});
      setFormModalOpen(false);
      setNotice('Credentials injected into live browser and automation resumed.');
    });
  }

  async function handleSaveVaultCredential() {
    await runAction('vault-save', async () => {
      await browserRuntimeApi.saveVault({
        handle: newVaultHandle.trim(),
        profileKey: selectedProfile,
        label: newVaultLabel.trim() || newVaultHandle.trim(),
        fields: {
          ...(newVaultEmail.trim() ? { email: newVaultEmail.trim() } : {}),
          ...(newVaultPassword ? { password: newVaultPassword } : {}),
        },
      });
      setNewVaultEmail('');
      setNewVaultPassword('');
      setVaultModalOpen(false);
      setNotice('Encrypted credential saved to vault.');
    });
  }

  function handleCanvasClick(event: React.MouseEvent<HTMLImageElement>) {
    if (activeProfile?.mode !== 'interactive-hitl') return;
    const rect = event.currentTarget.getBoundingClientRect();
    const x = Math.round(((event.clientX - rect.left) / rect.width) * 1280);
    const y = Math.round(((event.clientY - rect.top) / rect.height) * 800);
    void browserRuntimeApi
      .sendInput(selectedProfile, { kind: 'pointer', phase: 'down', x, y, button: 'left' })
      .then(() =>
        browserRuntimeApi.sendInput(selectedProfile, {
          kind: 'pointer',
          phase: 'up',
          x,
          y,
          button: 'left',
        }),
      );
  }

  function handleCanvasKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    if (activeProfile?.mode !== 'interactive-hitl') return;
    event.preventDefault();
    const text = event.key.length === 1 ? event.key : undefined;
    void browserRuntimeApi
      .sendInput(selectedProfile, { kind: 'key', phase: 'down', code: event.code, text })
      .then(() =>
        browserRuntimeApi.sendInput(selectedProfile, {
          kind: 'key',
          phase: 'up',
          code: event.code,
        }),
      );
  }

  const profileVaultEntries = vault.filter((c) => c.profileKey === selectedProfile);
  const currentMode: ProfileMode = activeProfile?.mode ?? 'cold';
  const badge = MODE_BADGE[currentMode];

  return (
    <section
      aria-label="Browser Profile Pool and Live Runtime"
      className="mt-6 rounded-2xl border border-[#e2e8f0] bg-white p-4 text-[#0f172a]"
    >
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#e2e8f0] pb-3">
        <div>
          <p className="font-mono text-[11px] font-medium uppercase tracking-[0.08em] text-[#64748b]">
            Browser Profile Runtime
          </p>
          <h2 className="mt-1 text-base font-semibold text-[#0f172a]">
            On-Demand Headless Pool, Live View &amp; Credential Vault
          </h2>
        </div>
        <div className="flex flex-wrap items-center gap-2 font-mono text-xs text-[#475569]">
          <span className="rounded-full border border-[#e2e8f0] bg-[#f1f5f9] px-3 py-1">
            Slots: {pool ? `${pool.activeCount}/${pool.maxActiveProfiles}` : '—'}
          </span>
          <span className="rounded-full border border-[#e2e8f0] bg-[#f1f5f9] px-3 py-1">
            RSS: {pool ? `${pool.memory.rssMb} MB` : '—'}
          </span>
          <span className="rounded-full border border-[#e2e8f0] bg-[#f1f5f9] px-3 py-1">
            Evictions: {pool ? pool.evictions : 0}
          </span>
          <span className="rounded-full border border-[#e2e8f0] bg-[#f1f5f9] px-3 py-1">
            Cold: {pool ? pool.coldProfiles.length : 0}
          </span>
        </div>
      </div>

      {error && (
        <div
          role="alert"
          className="mt-3 rounded-xl border border-[#ec4899]/40 bg-[#ec4899]/5 px-3 py-2 text-sm text-[#0f172a]"
        >
          <span className="mr-2 font-mono text-xs font-semibold uppercase text-[#ec4899]">
            Error
          </span>
          {error}
        </div>
      )}
      {notice && (
        <div className="mt-3 rounded-xl border border-[#06b6d4]/40 bg-[#06b6d4]/10 px-3 py-2 text-sm text-[#0f172a]">
          {notice}
        </div>
      )}

      {/* Profile selector & lifecycle controls */}
      <div className="mt-4 grid gap-3 lg:grid-cols-[1fr_auto]">
        <div className="flex flex-wrap items-center gap-2">
          <input
            type="text"
            aria-label="User Chrome profile key"
            value={profileInput}
            onChange={(e) => {
              setProfileInput(e.target.value);
              setSelectedProfile(e.target.value.trim() || 'user-001');
            }}
            placeholder="user-001"
            className="min-h-11 w-44 rounded-xl border border-[#e2e8f0] bg-white px-3 font-mono text-sm text-[#0f172a] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#06b6d4]"
          />
          <span
            className={`inline-flex min-h-9 items-center rounded-full border px-3 font-mono text-[11px] font-medium uppercase tracking-[0.06em] ${badge.className}`}
          >
            {badge.label}
          </span>
          <button
            type="button"
            disabled={Boolean(busy)}
            onClick={() => runAction('acquire', () => browserRuntimeApi.acquire(selectedProfile))}
            className="min-h-11 rounded-xl border border-[#e2e8f0] bg-white px-3 text-sm font-medium text-[#0f172a] hover:bg-[#f8fafc] disabled:opacity-50"
          >
            Start Headless
          </button>
          <button
            type="button"
            disabled={Boolean(busy)}
            onClick={() => runAction('activate', () => browserRuntimeApi.activate(selectedProfile))}
            className="min-h-11 rounded-xl bg-[#0f172a] px-3 text-sm font-medium text-white hover:bg-[#1e293b] disabled:opacity-50"
          >
            Activate Live View
          </button>
          <button
            type="button"
            disabled={Boolean(busy)}
            onClick={() =>
              runAction('control', () => browserRuntimeApi.takeControl(selectedProfile))
            }
            className="min-h-11 rounded-xl border border-[#e2e8f0] bg-white px-3 text-sm font-medium text-[#0f172a] hover:bg-[#f8fafc] disabled:opacity-50"
          >
            Take Control
          </button>
          <button
            type="button"
            disabled={Boolean(busy) || currentMode === 'cold'}
            onClick={() =>
              runAction('headless', () => browserRuntimeApi.returnHeadless(selectedProfile))
            }
            className="min-h-11 rounded-xl border border-[#e2e8f0] bg-white px-3 text-sm font-medium text-[#0f172a] hover:bg-[#f8fafc] disabled:opacity-50"
          >
            Return to Headless
          </button>
          <button
            type="button"
            disabled={Boolean(busy) || currentMode === 'cold'}
            onClick={() =>
              runAction('hibernate', () => browserRuntimeApi.hibernate(selectedProfile))
            }
            className="min-h-11 rounded-xl border border-[#e2e8f0] bg-[#f1f5f9] px-3 text-sm font-medium text-[#475569] hover:bg-[#e2e8f0] disabled:opacity-50"
          >
            Hibernate
          </button>
        </div>

        <button
          type="button"
          onClick={() => setVaultModalOpen(true)}
          className="min-h-11 rounded-xl border border-[#e2e8f0] bg-white px-3 text-sm font-medium text-[#0f172a] hover:bg-[#f8fafc]"
        >
          Credential Vault ({vault.length})
        </button>
      </div>

      {/* Navigate & Auto-Detect HITL bar */}
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <input
          type="url"
          aria-label="Target URL to open in profile"
          value={urlInput}
          onChange={(e) => setUrlInput(e.target.value)}
          placeholder="https://www.linkedin.com/login"
          className="min-h-11 flex-1 rounded-xl border border-[#e2e8f0] bg-white px-3 text-sm text-[#0f172a] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#06b6d4]"
        />
        <button
          type="button"
          disabled={Boolean(busy)}
          onClick={() =>
            runAction('navigate', () => browserRuntimeApi.navigate(selectedProfile, urlInput))
          }
          className="min-h-11 rounded-xl border border-[#e2e8f0] bg-white px-4 text-sm font-medium text-[#0f172a] hover:bg-[#f8fafc] disabled:opacity-50"
        >
          Open &amp; Detect Auth/HITL
        </button>
      </div>

      {/* Inline Chat-Style HITL Form Card */}
      {pendingForm && (
        <div
          data-testid="hitl-inline-form"
          className="mt-4 rounded-2xl border border-[#ec4899]/50 bg-[#f5f7f8] p-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <p className="font-mono text-[11px] font-medium uppercase tracking-[0.08em] text-[#ec4899]">
                Human Input Required · {pendingForm.reason}
              </p>
              <p className="mt-1 text-sm text-[#0f172a]">{pendingForm.message}</p>
            </div>
            <button
              type="button"
              onClick={() => setFormModalOpen(true)}
              className="min-h-10 rounded-xl border border-[#e2e8f0] bg-white px-3 text-xs font-medium text-[#0f172a]"
            >
              Open Pop-up Form
            </button>
          </div>

          <div className="mt-3 grid gap-2 sm:grid-cols-2">
            {pendingForm.fields.map((field) => (
              <label key={field.name} className="block text-xs text-[#475569]">
                <span className="font-mono uppercase tracking-[0.06em]">{field.label}</span>
                <input
                  type={field.kind === 'password' ? 'password' : 'text'}
                  value={formValues[field.name] || ''}
                  onChange={(e) =>
                    setFormValues((prev) => ({ ...prev, [field.name]: e.target.value }))
                  }
                  placeholder={field.label}
                  className="mt-1 min-h-11 w-full rounded-xl border border-[#e2e8f0] bg-white px-3 text-sm text-[#0f172a]"
                />
              </label>
            ))}
          </div>

          <div className="mt-3 flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={Boolean(busy)}
              onClick={() => void handleFormSubmit()}
              className="min-h-11 rounded-xl bg-[#0f172a] px-4 text-sm font-medium text-white hover:bg-[#1e293b] disabled:opacity-50"
            >
              Submit &amp; Resume
            </button>
            {profileVaultEntries.map((cred) => (
              <button
                key={cred.handle}
                type="button"
                disabled={Boolean(busy)}
                onClick={() => void handleFormSubmit(cred.handle)}
                className="min-h-11 rounded-xl border border-[#06b6d4] bg-white px-3 text-sm font-medium text-[#0f172a] hover:bg-[#f8fafc]"
              >
                Use Vault: {cred.label}
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Live CDP Viewport (only rendered when Watching or Interactive HITL) */}
      {isStreaming ? (
        <div className="mt-4 rounded-2xl border border-[#e2e8f0] bg-[#f1f5f9] p-3">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-xs text-[#475569]">
            <span className="font-mono">
              {frameState?.currentUrl || activeProfile?.currentUrl || 'Streaming live browser'}
            </span>
            <span className="font-mono uppercase text-[#06b6d4]">
              {activeProfile?.mode === 'interactive-hitl'
                ? 'Interactive Control Active (click & type)'
                : 'Read-only Live View'}
            </span>
          </div>
          <div
            tabIndex={0}
            onKeyDown={handleCanvasKeyDown}
            className="overflow-hidden rounded-xl border border-[#e2e8f0] bg-white focus-visible:outline-2 focus-visible:outline-[#06b6d4]"
          >
            {frameState?.frame ? (
              <img
                src={`data:image/jpeg;base64,${frameState.frame}`}
                alt={`Live browser view for ${selectedProfile}`}
                onClick={handleCanvasClick}
                className="block w-full cursor-crosshair select-none"
              />
            ) : (
              <div className="flex h-64 items-center justify-center text-sm text-[#64748b]">
                Waiting for first CDP frame...
              </div>
            )}
          </div>
        </div>
      ) : (
        <div className="mt-4 rounded-xl border border-[#e2e8f0] bg-[#f1f5f9] px-3 py-3 text-sm text-[#475569]">
          {currentMode === 'cold'
            ? 'Profile is cold (0 RAM, no Chrome process running). Start Headless or Activate Live View on demand.'
            : 'Profile is running silently in Headless mode (CDP screencast OFF, 0 streaming overhead). Click Activate Live View to watch or Take Control.'}
        </div>
      )}

      {/* Active & Cold Profile Chips */}
      {pool && (pool.profiles.length > 0 || pool.coldProfiles.length > 0) && (
        <div className="mt-4 flex flex-wrap items-center gap-2">
          {pool.profiles.map((p) => (
            <button
              key={p.profileKey}
              type="button"
              onClick={() => {
                setProfileInput(p.profileKey);
                setSelectedProfile(p.profileKey);
              }}
              className={`rounded-full border px-3 py-1 font-mono text-xs ${
                selectedProfile === p.profileKey
                  ? 'border-[#06b6d4] bg-[#06b6d4]/10 text-[#0f172a]'
                  : 'border-[#e2e8f0] bg-white text-[#475569]'
              }`}
            >
              {p.profileKey} · {p.mode}
            </button>
          ))}
          {pool.coldProfiles.map((key) => (
            <button
              key={key}
              type="button"
              onClick={() => {
                setProfileInput(key);
                setSelectedProfile(key);
              }}
              className="rounded-full border border-[#e2e8f0] bg-[#f1f5f9] px-3 py-1 font-mono text-xs text-[#64748b]"
            >
              {key} · cold
            </button>
          ))}
        </div>
      )}

      {/* HITL Pop-up Form Dialog */}
      <StudioDialog
        open={Boolean(formModalOpen && pendingForm)}
        onDismiss={() => setFormModalOpen(false)}
        title="Account Input Required to Resume"
        description={pendingForm?.message}
      >
        {pendingForm && (
          <div className="space-y-3">
            {pendingForm.fields.map((field) => (
              <label key={field.name} className="block text-xs text-[#475569]">
                <span className="font-mono uppercase tracking-[0.06em]">{field.label}</span>
                <input
                  type={field.kind === 'password' ? 'password' : 'text'}
                  value={formValues[field.name] || ''}
                  onChange={(e) =>
                    setFormValues((prev) => ({ ...prev, [field.name]: e.target.value }))
                  }
                  className="mt-1 min-h-11 w-full rounded-xl border border-[#e2e8f0] bg-white px-3 text-sm text-[#0f172a]"
                />
              </label>
            ))}

            <label className="flex items-center gap-2 text-xs text-[#475569]">
              <input
                type="checkbox"
                checked={saveToVaultChecked}
                onChange={(e) => setSaveToVaultChecked(e.target.checked)}
              />
              Save encrypted to Credential Vault (AES-256-GCM)
            </label>

            {saveToVaultChecked && (
              <div className="grid gap-2 sm:grid-cols-2">
                <input
                  type="text"
                  value={saveVaultHandle}
                  onChange={(e) => setSaveVaultHandle(e.target.value)}
                  placeholder="Vault handle"
                  className="min-h-11 rounded-xl border border-[#e2e8f0] bg-white px-3 font-mono text-xs text-[#0f172a]"
                />
                <input
                  type="text"
                  value={saveVaultLabel}
                  onChange={(e) => setSaveVaultLabel(e.target.value)}
                  placeholder="Display label"
                  className="min-h-11 rounded-xl border border-[#e2e8f0] bg-white px-3 text-xs text-[#0f172a]"
                />
              </div>
            )}

            <div className="flex flex-wrap items-center justify-end gap-2 pt-2">
              {profileVaultEntries.map((cred) => (
                <button
                  key={cred.handle}
                  type="button"
                  disabled={Boolean(busy)}
                  onClick={() => void handleFormSubmit(cred.handle)}
                  className="min-h-11 rounded-xl border border-[#06b6d4] bg-white px-3 text-sm font-medium text-[#0f172a]"
                >
                  Inject {cred.label}
                </button>
              ))}
              <button
                type="button"
                disabled={Boolean(busy)}
                onClick={() => void handleFormSubmit()}
                className="min-h-11 rounded-xl bg-[#0f172a] px-4 text-sm font-medium text-white"
              >
                Inject &amp; Resume
              </button>
            </div>
          </div>
        )}
      </StudioDialog>

      {/* Encrypted Credential Vault Dialog */}
      <StudioDialog
        open={vaultModalOpen}
        onDismiss={() => setVaultModalOpen(false)}
        title="Encrypted Credential Vault"
        description="Secrets are encrypted per-owner with AES-256-GCM and injected directly into Chromium. Plaintext is never returned to the browser UI."
      >
        <div className="space-y-4">
          <div className="grid gap-2 sm:grid-cols-2">
            <input
              type="text"
              value={newVaultHandle}
              onChange={(e) => setNewVaultHandle(e.target.value)}
              placeholder="Handle (e.g. linkedin-main)"
              className="min-h-11 rounded-xl border border-[#e2e8f0] bg-white px-3 font-mono text-xs text-[#0f172a]"
            />
            <input
              type="text"
              value={newVaultLabel}
              onChange={(e) => setNewVaultLabel(e.target.value)}
              placeholder="Label"
              className="min-h-11 rounded-xl border border-[#e2e8f0] bg-white px-3 text-sm text-[#0f172a]"
            />
            <input
              type="email"
              value={newVaultEmail}
              onChange={(e) => setNewVaultEmail(e.target.value)}
              placeholder="Account email or username"
              className="min-h-11 rounded-xl border border-[#e2e8f0] bg-white px-3 text-sm text-[#0f172a]"
            />
            <input
              type="password"
              value={newVaultPassword}
              onChange={(e) => setNewVaultPassword(e.target.value)}
              placeholder="Password"
              className="min-h-11 rounded-xl border border-[#e2e8f0] bg-white px-3 text-sm text-[#0f172a]"
            />
          </div>
          <button
            type="button"
            disabled={Boolean(busy)}
            onClick={() => void handleSaveVaultCredential()}
            className="min-h-11 rounded-xl bg-[#0f172a] px-4 text-sm font-medium text-white"
          >
            Save Encrypted Credential
          </button>

          <div className="space-y-2 border-t border-[#e2e8f0] pt-3">
            {vault.length === 0 ? (
              <p className="text-sm text-[#64748b]">No credentials stored yet.</p>
            ) : (
              vault.map((cred) => (
                <div
                  key={cred.handle}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#e2e8f0] bg-[#f8fafc] px-3 py-2 text-xs"
                >
                  <div>
                    <p className="font-medium text-[#0f172a]">{cred.label}</p>
                    <p className="font-mono text-[#64748b]">
                      {cred.handle} · {cred.profileKey} · fields: {cred.fieldNames.join(', ')}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() =>
                      runAction('vault-delete', () => browserRuntimeApi.deleteVault(cred.handle))
                    }
                    className="rounded-lg border border-[#e2e8f0] bg-white px-2.5 py-1 text-xs text-[#ec4899]"
                  >
                    Delete
                  </button>
                </div>
              ))
            )}
          </div>
        </div>
      </StudioDialog>
    </section>
  );
}
