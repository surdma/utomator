'use client';

import {
  ArrowRight,
  Keyboard,
  LayoutGrid,
  LogOut,
  Maximize2,
  Minimize2,
  Monitor,
  MousePointerClick,
  Plus,
  RotateCw,
  Smartphone,
  X as CloseIcon,
} from 'lucide-react';
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { LinkedInIcon, TwitterIcon } from '@/components/svgs';
import { browserRuntimeApi, type ProfileMode } from '../api/browser-runtime-api';
import {
  resolveViewportPreset,
  type ViewportPreset,
} from '../model/viewport-preset';
import LiveBrowserViewport, { type LiveStreamState } from './live-browser-viewport';

export type CanvasViewMode = 'artboard' | 'live-browser';
export type BrowserTab = 'linkedin' | 'x' | 'instagram' | 'google';

function InstagramGlyph({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      className={className}
      aria-hidden="true"
    >
      <rect x="3" y="3" width="18" height="18" rx="5" />
      <circle cx="12" cy="12" r="4" />
      <circle cx="17.5" cy="6.5" r="1" fill="currentColor" stroke="none" />
    </svg>
  );
}

function GoogleMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} aria-hidden="true">
      <path
        fill="#4285F4"
        d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09Z"
      />
      <path
        fill="#34A853"
        d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23Z"
      />
      <path
        fill="#FBBC05"
        d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l3.66-2.84Z"
      />
      <path
        fill="#EA4335"
        d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53Z"
      />
    </svg>
  );
}

const BROWSER_TABS: ReadonlyArray<{
  id: BrowserTab;
  label: string;
  description: string;
}> = [
  {
    id: 'linkedin',
    label: 'LinkedIn',
    description: 'Profile updates, posts, and audience growth.',
  },
  {
    id: 'x',
    label: 'X',
    description: 'Posts, threads, and daily engagement.',
  },
  {
    id: 'instagram',
    label: 'Instagram',
    description: 'Content publishing and creator workflows.',
  },
  {
    id: 'google',
    label: 'Google',
    description: 'Manage your signed-in Google account.',
  },
];

function renderPlatformIcon(tab: BrowserTab) {
  if (tab === 'linkedin') return <LinkedInIcon className="size-5" />;
  if (tab === 'x') return <TwitterIcon className="size-5" />;
  if (tab === 'instagram') return <InstagramGlyph className="size-5" />;
  return <GoogleMark className="size-5" />;
}

/**
 * Clean mobile-responsive canvas stage toggling between Artboard and Live Browser.
 * Defaults to lightweight account preview cards so no browser view opens until selected.
 * Automatically adapts between mobile (430x780) and desktop (1366x850) viewports.
 */
export default function WorkspaceCanvasStage({
  profileKey,
  userId,
  connectedPlatforms,
  canvasMode,
  initialTab = 'linkedin',
  hideSurfaceTabsOnMobile = false,
  onCanvasModeChange,
  onConnectionsChanged,
  children,
}: {
  profileKey: string;
  userId?: string;
  connectedPlatforms: ReadonlyArray<string>;
  canvasMode: CanvasViewMode;
  initialTab?: BrowserTab;
  hideSurfaceTabsOnMobile?: boolean;
  onCanvasModeChange: (mode: CanvasViewMode) => void;
  onConnectionsChanged?: () => Promise<void>;
  children: ReactNode;
}) {
  const [activeTab, setActiveTab] = useState<BrowserTab>(initialTab);
  const [liveViewOpen, setLiveViewOpen] = useState(false);
  const [viewportOverride, setViewportOverride] = useState<ViewportPreset | null>(null);
  const [windowWidth, setWindowWidth] = useState<number>(() =>
    typeof window !== 'undefined' ? window.innerWidth : 1280,
  );
  const [currentMode, setCurrentMode] = useState<ProfileMode>('cold');
  const [expanded, setExpanded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirmingSocial, setConfirmingSocial] = useState(false);
  const [accessBlocked, setAccessBlocked] = useState(false);
  const [error, setError] = useState('');
  const [keyboardSignal, setKeyboardSignal] = useState(0);
  const confirmingRef = useRef<string | null>(null);
  const currentModeRef = useRef<ProfileMode>('cold');
  currentModeRef.current = currentMode;
  const connectedRef = useRef<ReadonlyArray<string>>(connectedPlatforms);
  connectedRef.current = connectedPlatforms;

  const resolvedViewport = resolveViewportPreset(windowWidth, viewportOverride);
  const viewportPresetRef = useRef<ViewportPreset>(resolvedViewport.preset);
  viewportPresetRef.current = resolvedViewport.preset;

  useEffect(() => {
    setActiveTab(initialTab);
  }, [initialTab]);

  useEffect(() => {
    const onResize = () => setWindowWidth(window.innerWidth);
    onResize();
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const isInteractive = currentMode === 'interactive-hitl';
  const isSocialTab = activeTab !== 'google';
  const isTabConnected = isSocialTab && connectedPlatforms.includes(activeTab);
  const activeTabLabel = BROWSER_TABS.find((t) => t.id === activeTab)?.label ?? activeTab;

  // Open a tab ONLY when the user explicitly clicks a preview card or switches tabs while live view is open.
  useEffect(() => {
    if (canvasMode !== 'live-browser' || !liveViewOpen) return;
    let active = true;
    setError('');
    setAccessBlocked(false);
    confirmingRef.current = null;
    const isSocial = activeTab !== 'google';
    const unconnectedSocial = isSocial && !connectedRef.current.includes(activeTab);
    const shouldInteract = unconnectedSocial || currentModeRef.current === 'interactive-hitl';
    const open =
      activeTab === 'google'
        ? browserRuntimeApi.openGoogleLogin(profileKey, {
            interactive: false,
            userId,
            viewportPreset: viewportPresetRef.current,
          })
        : browserRuntimeApi.openPlatform(profileKey, activeTab, shouldInteract, {
            userId,
            viewportPreset: viewportPresetRef.current,
          });
    void open
      .then((snap) => {
        if (active) setCurrentMode(snap.mode);
      })
      .catch((err) => {
        if (active) setError(err instanceof Error ? err.message : 'Unable to open browser view');
      });
    return () => {
      active = false;
    };
  }, [canvasMode, liveViewOpen, profileKey, activeTab, userId]);

  const confirmActiveSocial = useCallback(
    async (tab: Exclude<BrowserTab, 'google'>, switchToHome: boolean) => {
      setConfirmingSocial(true);
      setError('');
      try {
        await browserRuntimeApi.confirmPlatform(profileKey, tab, userId, false);
        await onConnectionsChanged?.();
        if (switchToHome) {
          const snap = await browserRuntimeApi.openPlatform(profileKey, tab, false, {
            userId,
            viewportPreset: viewportPresetRef.current,
          });
          setCurrentMode(snap.mode);
        }
      } catch (err) {
        confirmingRef.current = null;
        setError(
          err instanceof Error
            ? err.message
            : 'Please finish signing in first, then click I’m signed in.',
        );
      } finally {
        setConfirmingSocial(false);
      }
    },
    [profileKey, userId, onConnectionsChanged],
  );

  useEffect(() => {
    if (!expanded) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setExpanded(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [expanded]);

  const handleStreamState = useCallback(
    (state: LiveStreamState) => {
      setCurrentMode(state.mode);
      setAccessBlocked(Boolean(state.accessBlocked));
      if (
        activeTab !== 'google' &&
        !connectedRef.current.includes(activeTab) &&
        state.detectedPlatforms.includes(activeTab) &&
        confirmingRef.current !== activeTab
      ) {
        confirmingRef.current = activeTab;
        void confirmActiveSocial(activeTab, true);
      }
    },
    [activeTab, confirmActiveSocial],
  );

  async function handleSelectCanvasMode(next: CanvasViewMode) {
    onCanvasModeChange(next);
    if (next === 'artboard') {
      setExpanded(false);
      setLiveViewOpen(false);
      await browserRuntimeApi.returnHeadless(profileKey).catch(() => undefined);
      setCurrentMode('headless');
    }
  }

  function handleOpenCard(tab: BrowserTab) {
    setError('');
    setAccessBlocked(false);
    confirmingRef.current = null;
    setActiveTab(tab);
    setLiveViewOpen(true);
  }

  async function handleCloseLiveView() {
    setExpanded(false);
    setLiveViewOpen(false);
    setError('');
    setAccessBlocked(false);
    confirmingRef.current = null;
    await browserRuntimeApi.returnHeadless(profileKey).catch(() => undefined);
    setCurrentMode('headless');
  }

  function handleSelectTab(tab: BrowserTab) {
    if (tab === activeTab) return;
    setError('');
    setAccessBlocked(false);
    confirmingRef.current = null;
    setActiveTab(tab);
  }

  async function handleToggleViewportPreset() {
    const nextPreset: ViewportPreset =
      resolvedViewport.preset === 'mobile' ? 'desktop' : 'mobile';
    setViewportOverride(nextPreset);
    setError('');
    try {
      await browserRuntimeApi.setViewport(profileKey, nextPreset);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to switch view layout');
    }
  }

  async function handleReloadActiveTab() {
    setBusy(true);
    setError('');
    setAccessBlocked(false);
    try {
      const snap =
        activeTab === 'google'
          ? await browserRuntimeApi.openGoogleLogin(profileKey, {
              interactive: isInteractive,
              userId,
              viewportPreset: resolvedViewport.preset,
            })
          : await browserRuntimeApi.openPlatform(profileKey, activeTab, isInteractive, {
              userId,
              viewportPreset: resolvedViewport.preset,
            });
      setCurrentMode(snap.mode);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to reload view');
    } finally {
      setBusy(false);
    }
  }

  async function handleTakeControl() {
    if (isInteractive || busy) return;
    setBusy(true);
    setError('');
    try {
      const snap = await browserRuntimeApi.takeControl(profileKey);
      setCurrentMode(snap.mode);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to switch control');
    } finally {
      setBusy(false);
    }
  }

  async function handleToggleControl() {
    setBusy(true);
    setError('');
    try {
      if (isInteractive) {
        await browserRuntimeApi.resolveHitl(profileKey);
        const snap = await browserRuntimeApi.activate(profileKey);
        setCurrentMode(snap.mode);
      } else {
        const snap = await browserRuntimeApi.takeControl(profileKey);
        setCurrentMode(snap.mode);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to switch control');
    } finally {
      setBusy(false);
    }
  }

  async function handleAddGoogleAccount() {
    setBusy(true);
    setError('');
    try {
      const snap = await browserRuntimeApi.openGoogleLogin(profileKey, {
        addAnother: true,
        interactive: true,
        userId,
        viewportPreset: resolvedViewport.preset,
      });
      setCurrentMode(snap.mode);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to open Add Google Account');
    } finally {
      setBusy(false);
    }
  }

  async function handleLogoutSocial(targetTab: Exclude<BrowserTab, 'google'> = activeTab as Exclude<BrowserTab, 'google'>) {
    setBusy(true);
    setError('');
    confirmingRef.current = null;
    try {
      await browserRuntimeApi.logoutPlatform(profileKey, targetTab, userId);
      await onConnectionsChanged?.();
      if (liveViewOpen && activeTab === targetTab) {
        const snap = await browserRuntimeApi.openPlatform(profileKey, targetTab, true, {
          userId,
          viewportPreset: resolvedViewport.preset,
        });
        setCurrentMode(snap.mode);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to log out');
    } finally {
      setBusy(false);
    }
  }

  const wrapperClass = expanded
    ? 'fixed inset-0 z-50 flex flex-col gap-2.5 bg-[#f5f7f8] p-2.5 sm:gap-3 sm:p-4'
    : 'flex min-h-0 min-w-0 flex-col gap-2.5 sm:gap-3';

  const hideMobileToolbar =
    hideSurfaceTabsOnMobile && (canvasMode === 'artboard' || !liveViewOpen);

  return (
    <div className={wrapperClass}>
      <div
        className={`${
          hideMobileToolbar ? 'hidden lg:flex' : 'flex'
        } min-w-0 flex-wrap items-center justify-between gap-2 rounded-2xl border border-[#e2e8f0] bg-white px-2.5 py-2 sm:px-3`}
      >
        <div
          role="tablist"
          aria-label="Canvas surface"
          className={`${
            hideSurfaceTabsOnMobile ? 'hidden lg:inline-flex' : 'inline-flex'
          } shrink-0 items-center rounded-xl bg-[#f1f5f9] p-1`}
        >
          <button
            type="button"
            role="tab"
            aria-selected={canvasMode === 'artboard'}
            onClick={() => void handleSelectCanvasMode('artboard')}
            className={`inline-flex min-h-9 cursor-pointer items-center gap-1.5 rounded-lg px-2.5 text-xs font-semibold transition-colors sm:px-3 ${
              canvasMode === 'artboard'
                ? 'bg-white text-[#0f172a] shadow-xs'
                : 'text-[#64748b] hover:text-[#0f172a]'
            }`}
          >
            <LayoutGrid className="size-3.5" aria-hidden="true" />
            Artboard
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={canvasMode === 'live-browser'}
            onClick={() => void handleSelectCanvasMode('live-browser')}
            className={`inline-flex min-h-9 cursor-pointer items-center gap-1.5 rounded-lg px-2.5 text-xs font-semibold transition-colors sm:px-3 ${
              canvasMode === 'live-browser'
                ? 'bg-white text-[#0f172a] shadow-xs'
                : 'text-[#64748b] hover:text-[#0f172a]'
            }`}
          >
            <Monitor className="size-3.5" aria-hidden="true" />
            Live Browser
          </button>
        </div>

        {canvasMode === 'live-browser' && liveViewOpen && (
          <>
            <div
              role="tablist"
              aria-label="Connected platforms"
              className="flex max-w-full items-center gap-1 overflow-x-auto rounded-xl bg-[#f1f5f9] p-1"
            >
              {BROWSER_TABS.map((tab) => {
                const connected =
                  tab.id !== 'google' && connectedPlatforms.includes(tab.id);
                return (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    disabled={busy}
                    aria-selected={activeTab === tab.id}
                    onClick={() => handleSelectTab(tab.id)}
                    className={`inline-flex min-h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium transition-colors disabled:opacity-50 sm:px-3 ${
                      activeTab === tab.id
                        ? 'bg-white text-[#0f172a] shadow-xs'
                        : 'text-[#64748b] hover:text-[#0f172a]'
                    }`}
                  >
                    {connected && (
                      <span
                        className="size-1.5 rounded-full bg-[#06b6d4]"
                        aria-hidden="true"
                      />
                    )}
                    {tab.label}
                  </button>
                );
              })}
            </div>

            <div className="flex max-w-full flex-wrap items-center gap-1.5 sm:gap-2">
              <button
                type="button"
                aria-label={
                  resolvedViewport.preset === 'mobile'
                    ? 'Switch to desktop view'
                    : 'Switch to mobile view'
                }
                title={
                  resolvedViewport.preset === 'mobile'
                    ? 'Switch to desktop view'
                    : 'Switch to mobile view'
                }
                onClick={() => void handleToggleViewportPreset()}
                className="inline-flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-xl border border-[#e2e8f0] bg-white text-[#475569] transition-colors hover:bg-[#f8fafc] hover:text-[#0f172a]"
              >
                {resolvedViewport.preset === 'mobile' ? (
                  <Monitor className="size-4" aria-hidden="true" />
                ) : (
                  <Smartphone className="size-4" aria-hidden="true" />
                )}
              </button>

              <button
                type="button"
                aria-label="Open keyboard"
                title="Keyboard"
                onClick={() => setKeyboardSignal((n) => n + 1)}
                className="inline-flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-xl border border-[#e2e8f0] bg-white text-[#475569] transition-colors hover:bg-[#f8fafc] hover:text-[#0f172a]"
              >
                <Keyboard className="size-4" aria-hidden="true" />
              </button>

              {activeTab === 'google' && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleAddGoogleAccount()}
                  className="inline-flex min-h-9 shrink-0 cursor-pointer items-center gap-1.5 rounded-xl border border-[#e2e8f0] bg-white px-3 text-xs font-medium text-[#475569] hover:bg-[#f8fafc] hover:text-[#0f172a] disabled:opacity-50"
                >
                  <Plus className="size-3.5" aria-hidden="true" />
                  Add account
                </button>
              )}

              {isSocialTab && !isTabConnected && (
                <button
                  type="button"
                  disabled={busy || confirmingSocial}
                  onClick={() => void confirmActiveSocial(activeTab, true)}
                  className="inline-flex min-h-9 shrink-0 cursor-pointer items-center gap-1.5 rounded-xl bg-[#0f172a] px-3.5 text-xs font-semibold text-white transition-colors hover:bg-[#1e293b] disabled:opacity-50"
                >
                  {confirmingSocial ? 'Verifying...' : "I'm signed in"}
                </button>
              )}

              {isTabConnected && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleLogoutSocial()}
                  className="inline-flex min-h-9 shrink-0 cursor-pointer items-center gap-1.5 rounded-xl border border-[#e2e8f0] bg-white px-3 text-xs font-medium text-[#475569] hover:border-[#ec4899]/50 hover:text-[#ec4899] disabled:opacity-50"
                >
                  <LogOut className="size-3.5" aria-hidden="true" />
                  Log out
                </button>
              )}

              {(!isSocialTab || isTabConnected) && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleToggleControl()}
                  className={`inline-flex min-h-9 shrink-0 cursor-pointer items-center gap-1.5 rounded-xl px-3 text-xs font-semibold transition-colors disabled:opacity-50 sm:px-3.5 ${
                    isInteractive
                      ? 'border border-[#06b6d4] bg-[#06b6d4]/10 text-[#0f172a]'
                      : 'bg-[#0f172a] text-white hover:bg-[#1e293b]'
                  }`}
                >
                  <MousePointerClick className="size-3.5" aria-hidden="true" />
                  {isInteractive ? 'Hand Back' : 'Take Control'}
                </button>
              )}

              <button
                type="button"
                aria-label={expanded ? 'Exit fullscreen' : 'Expand fullscreen'}
                onClick={() => setExpanded((prev) => !prev)}
                className="inline-flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-xl border border-[#e2e8f0] bg-white text-[#475569] transition-colors hover:bg-[#f8fafc] hover:text-[#0f172a]"
              >
                {expanded ? (
                  <Minimize2 className="size-4" aria-hidden="true" />
                ) : (
                  <Maximize2 className="size-4" aria-hidden="true" />
                )}
              </button>

              <button
                type="button"
                aria-label="Close live view"
                title="Close live view"
                onClick={() => void handleCloseLiveView()}
                className="inline-flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-xl border border-[#e2e8f0] bg-white text-[#475569] transition-colors hover:border-[#ec4899]/40 hover:text-[#ec4899]"
              >
                <CloseIcon className="size-4" aria-hidden="true" />
              </button>
            </div>
          </>
        )}
      </div>

      {canvasMode === 'artboard' ? (
        <div className="min-w-0">{children}</div>
      ) : !liveViewOpen ? (
        <section
          aria-label="Social Accounts"
          className="flex min-w-0 flex-col gap-4 rounded-2xl border border-[#e2e8f0] bg-white p-4 sm:p-6"
        >
          <div>
            <h2 className="text-base font-semibold text-[#0f172a]">Your accounts</h2>
            <p className="mt-1 text-xs text-[#64748b]">
              Choose an account to open its live view or finish signing in.
            </p>
          </div>

          {error && (
            <div
              role="alert"
              className="rounded-xl border border-[#ec4899]/30 bg-[#ec4899]/5 px-3.5 py-2 text-xs text-[#0f172a]"
            >
              {error}
            </div>
          )}

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {BROWSER_TABS.map((item) => {
              const isSocial = item.id !== 'google';
              const connected = isSocial && connectedPlatforms.includes(item.id);
              const statusLabel = isSocial
                ? connected
                  ? 'Connected'
                  : 'Not connected'
                : 'Account sign-in';

              return (
                <div
                  key={item.id}
                  className="flex flex-col justify-between gap-4 rounded-2xl border border-[#e2e8f0] bg-[#f8fafc] p-4 transition-colors hover:border-[#06b6d4]"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex items-center gap-3">
                      <div className="flex size-10 shrink-0 items-center justify-center rounded-xl border border-[#e2e8f0] bg-white text-[#0f172a]">
                        {renderPlatformIcon(item.id)}
                      </div>
                      <div>
                        <h3 className="text-sm font-semibold text-[#0f172a]">{item.label}</h3>
                        <p className="mt-0.5 text-xs text-[#64748b]">{item.description}</p>
                      </div>
                    </div>

                    <span
                      className={`inline-flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] font-medium ${
                        connected
                          ? 'bg-[#06b6d4]/10 text-[#0f172a]'
                          : 'bg-[#e2e8f0]/70 text-[#475569]'
                      }`}
                    >
                      {connected && (
                        <span
                          className="size-1.5 rounded-full bg-[#06b6d4]"
                          aria-hidden="true"
                        />
                      )}
                      {statusLabel}
                    </span>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => handleOpenCard(item.id)}
                      className="inline-flex min-h-9 cursor-pointer items-center gap-1.5 rounded-xl bg-[#0f172a] px-3.5 text-xs font-semibold text-white transition-colors hover:bg-[#1e293b] disabled:opacity-50"
                    >
                      {connected || !isSocial ? 'Open live view' : 'Connect'}
                      <ArrowRight className="size-3.5" aria-hidden="true" />
                    </button>

                    {connected && isSocial && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() =>
                          void handleLogoutSocial(item.id as Exclude<BrowserTab, 'google'>)
                        }
                        className="inline-flex min-h-9 cursor-pointer items-center gap-1.5 rounded-xl border border-[#e2e8f0] bg-white px-3 text-xs font-medium text-[#475569] transition-colors hover:border-[#ec4899]/50 hover:text-[#ec4899] disabled:opacity-50"
                      >
                        <LogOut className="size-3.5" aria-hidden="true" />
                        Log out
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      ) : (
        <section
          aria-label="Live Browser Canvas"
          className="flex min-h-0 min-w-0 flex-1 flex-col gap-2"
        >
          {accessBlocked && isSocialTab && (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#06b6d4]/40 bg-[#06b6d4]/10 px-3.5 py-2.5 text-xs text-[#0f172a]">
              <span>
                {activeTabLabel} temporarily declined this view. Try reloading below.
              </span>
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleReloadActiveTab()}
                className="inline-flex min-h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg bg-[#0f172a] px-3 text-xs font-semibold text-white hover:bg-[#1e293b] disabled:opacity-50"
              >
                <RotateCw className="size-3.5" aria-hidden="true" />
                Reload
              </button>
            </div>
          )}
          {error && (
            <div
              role="alert"
              className="rounded-xl border border-[#ec4899]/30 bg-[#ec4899]/5 px-3.5 py-2 text-xs text-[#0f172a]"
            >
              {error}
            </div>
          )}
          <LiveBrowserViewport
            profileKey={profileKey}
            interactive={isInteractive}
            viewportWidth={resolvedViewport.width}
            viewportHeight={resolvedViewport.height}
            focusKeyboardSignal={keyboardSignal}
            onRequestControl={() => void handleTakeControl()}
            loadingLabel={`Opening ${activeTabLabel}...`}
            onState={handleStreamState}
            className="flex-1"
          />
        </section>
      )}
    </div>
  );
}
