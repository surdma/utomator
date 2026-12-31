'use client';

import { ArrowLeft, ArrowRight, CheckCircle2, Keyboard } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { AppMark } from '@/components/logo';
import { LinkedInIcon, TwitterIcon } from '@/components/svgs';
import {
  authClient,
  claimGoogleHandoff,
  pollGoogleHandoffStatus,
  startGoogleHandoff,
  type WorkspaceSession,
} from '../api/auth-client';
import { browserRuntimeApi } from '../api/browser-runtime-api';
import { resolveViewportPreset } from '../model/viewport-preset';
import LiveBrowserViewport, { type LiveStreamState } from './live-browser-viewport';

function GoogleMark() {
  return (
    <svg viewBox="0 0 24 24" className="size-[18px] shrink-0" aria-hidden="true">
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

type SocialPlatform = 'linkedin' | 'x' | 'instagram';

const SOCIAL_PLATFORMS = [
  {
    id: 'linkedin' as const,
    name: 'LinkedIn',
    description: 'Profile updates, posts, and audience growth.',
    icon: LinkedInIcon,
  },
  {
    id: 'x' as const,
    name: 'X',
    description: 'Posts, threads, and daily engagement.',
    icon: TwitterIcon,
  },
  {
    id: 'instagram' as const,
    name: 'Instagram',
    description: 'Content publishing and creator workflows.',
    icon: InstagramGlyph,
  },
];

export default function WorkspaceEntryGate({
  session,
  onAuthenticated,
  onPlatformSelected,
}: {
  session: WorkspaceSession;
  onAuthenticated: () => Promise<void>;
  onPlatformSelected: (platform: SocialPlatform) => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [waitingForGoogle, setWaitingForGoogle] = useState(false);
  const [error, setError] = useState('');
  const [keyboardSignal, setKeyboardSignal] = useState(0);
  const [windowWidth, setWindowWidth] = useState<number>(() =>
    typeof window !== 'undefined' ? window.innerWidth : 1280,
  );
  const adaptiveViewport = resolveViewportPreset(windowWidth);

  useEffect(() => {
    const onResize = () => setWindowWidth(window.innerWidth);
    onResize();
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  // Stage 2: Optional in-app Google sign-in (with non-blocking Skip for now)
  const [googleOpened, setGoogleOpened] = useState(false);
  const [skippingGoogle, setSkippingGoogle] = useState(false);
  const [googleConfirmed, setGoogleConfirmed] = useState(false);
  const [confirmingGoogle, setConfirmingGoogle] = useState(false);
  const googleAutoConfirmedRef = useRef(false);

  // Stage 3: In-app login for first social account (1 per platform)
  const [activeSocial, setActiveSocial] = useState<SocialPlatform | null>(null);
  const [openingSocial, setOpeningSocial] = useState<SocialPlatform | null>(null);
  const [confirmingSocial, setConfirmingSocial] = useState(false);
  const [detectedSignedIn, setDetectedSignedIn] = useState(false);
  const autoConfirmedRef = useRef<string | null>(null);
  const handoffTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => {
    return () => {
      if (handoffTimerRef.current) clearInterval(handoffTimerRef.current);
    };
  }, []);

  // Automatically open in-app Google sign-in when entering Stage 2
  useEffect(() => {
    if (session.onboardingStage !== 'google-browser-signin') return;
    const profileKey = session.chromeProfileKey;
    if (!profileKey || googleOpened) return;
    setGoogleOpened(true);
    setError('');
    void browserRuntimeApi
      .openGoogleLogin(profileKey, {
        emailHint: session.user?.email,
        userId: session.user?.id,
        interactive: true,
        viewportPreset: adaptiveViewport.preset,
      })
      .catch((err) => {
        setError(err instanceof Error ? err.message : 'Unable to open Google sign-in');
      });
  }, [
    session.onboardingStage,
    session.chromeProfileKey,
    session.user?.email,
    session.user?.id,
    googleOpened,
  ]);

  async function handleGoogleSignIn() {
    if (!session.googleConfigured) {
      setError('Google sign-in is not configured yet.');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const handoff = await startGoogleHandoff();
      const callbackURL = `${window.location.origin}${handoff.callbackURL}`;

      setWaitingForGoogle(true);
      if (handoffTimerRef.current) clearInterval(handoffTimerRef.current);
      handoffTimerRef.current = setInterval(() => {
        void pollGoogleHandoffStatus(handoff.handoffId)
          .then(async (status) => {
            if (status === 'ready') {
              if (handoffTimerRef.current) clearInterval(handoffTimerRef.current);
              handoffTimerRef.current = null;
              await claimGoogleHandoff(handoff.handoffId, handoff.verifier);
              setWaitingForGoogle(false);
              setBusy(false);
              await onAuthenticated();
            } else if (status === 'expired') {
              if (handoffTimerRef.current) clearInterval(handoffTimerRef.current);
              handoffTimerRef.current = null;
              setWaitingForGoogle(false);
              setBusy(false);
            }
          })
          .catch(() => undefined);
      }, 1500);

      await authClient.signIn.google(callbackURL);
    } catch (err) {
      if (handoffTimerRef.current) clearInterval(handoffTimerRef.current);
      handoffTimerRef.current = null;
      setWaitingForGoogle(false);
      setError(err instanceof Error ? err.message : 'Unable to sign in with Google');
      setBusy(false);
    }
  }

  function cancelGoogleWait() {
    if (handoffTimerRef.current) clearInterval(handoffTimerRef.current);
    handoffTimerRef.current = null;
    setWaitingForGoogle(false);
    setBusy(false);
  }

  async function handleSkipGoogleBrowser() {
    const profileKey = session.chromeProfileKey;
    if (!profileKey || skippingGoogle) return;
    setSkippingGoogle(true);
    setError('');
    try {
      await browserRuntimeApi.skipGoogleLogin(profileKey, session.user?.id);
      await onAuthenticated();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to skip right now');
    } finally {
      setSkippingGoogle(false);
    }
  }

  async function handleConfirmGoogleBrowser() {
    const profileKey = session.chromeProfileKey;
    if (!profileKey || confirmingGoogle) return;
    setConfirmingGoogle(true);
    setError('');
    try {
      await browserRuntimeApi.confirmGoogleLogin(profileKey, session.user?.id, true);
      setGoogleConfirmed(true);
      await onAuthenticated();
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : 'Please finish signing in to your Google account below first.',
      );
      googleAutoConfirmedRef.current = false;
    } finally {
      setConfirmingGoogle(false);
    }
  }

  const handleGoogleStreamState = (state: LiveStreamState) => {
    if (state.googleBrowserSignedIn && !googleAutoConfirmedRef.current) {
      googleAutoConfirmedRef.current = true;
      setGoogleConfirmed(true);
      void handleConfirmGoogleBrowser();
    }
  };

  async function handleOpenSocialLogin(platform: SocialPlatform) {
    const profileKey = session.chromeProfileKey;
    if (!profileKey) return;
    setOpeningSocial(platform);
    setDetectedSignedIn(false);
    autoConfirmedRef.current = null;
    setError('');
    try {
      await browserRuntimeApi.openPlatform(profileKey, platform, true, {
        userId: session.user?.id,
        viewportPreset: adaptiveViewport.preset,
      });
      setActiveSocial(platform);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not open sign-in page');
    } finally {
      setOpeningSocial(null);
    }
  }

  async function handleConfirmSocial(platform: SocialPlatform) {
    const profileKey = session.chromeProfileKey;
    if (!profileKey || confirmingSocial) return;
    setConfirmingSocial(true);
    setError('');
    try {
      await browserRuntimeApi.confirmPlatform(profileKey, platform, session.user?.id, true);
      await onPlatformSelected(platform);
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : 'Please finish signing in in the view below first.',
      );
      autoConfirmedRef.current = null;
    } finally {
      setConfirmingSocial(false);
    }
  }

  const handleSocialStreamState = (state: LiveStreamState) => {
    if (!activeSocial) return;
    if (state.detectedPlatforms.includes(activeSocial)) {
      setDetectedSignedIn(true);
      if (autoConfirmedRef.current !== activeSocial) {
        autoConfirmedRef.current = activeSocial;
        void handleConfirmSocial(activeSocial);
      }
    }
  };

  // Stage 1: Google-only sign-in screen
  if (session.onboardingStage === 'google-auth' || !session.authenticated) {
    return (
      <div className="flex min-h-dvh flex-col items-center justify-center bg-[#f5f7f8] px-4 py-12 text-[#0f172a]">
        <div className="w-full max-w-[380px]">
          <div className="mb-7 flex flex-col items-center text-center">
            <AppMark className="size-11" />
            <h1 className="mt-4 text-[26px] font-semibold leading-8 tracking-[-0.025em] text-[#0f172a]">
              Welcome to Utomator
            </h1>
            <p className="mt-1.5 text-sm text-[#64748b]">
              Sign in with Google to access your workspace.
            </p>
          </div>

          <div className="rounded-2xl border border-[#e2e8f0] bg-white p-7 shadow-[0_1px_2px_rgba(15,23,42,0.04)]">
            {waitingForGoogle && (
              <div className="mb-4 flex items-center justify-between gap-3 rounded-xl border border-[#06b6d4]/40 bg-[#06b6d4]/10 px-3.5 py-2.5 text-xs text-[#0f172a]">
                <span>
                  Finish signing in with Google in your browser — you&apos;ll continue here automatically.
                </span>
                <button
                  type="button"
                  onClick={cancelGoogleWait}
                  className="shrink-0 cursor-pointer font-semibold text-[#0f172a] underline-offset-2 hover:underline"
                >
                  Cancel
                </button>
              </div>
            )}

            {error && (
              <div
                role="alert"
                className="mb-4 rounded-xl border border-[#ec4899]/30 bg-[#ec4899]/5 px-3.5 py-2.5 text-xs leading-5 text-[#0f172a]"
              >
                {error}
              </div>
            )}

            <button
              type="button"
              disabled={busy}
              onClick={() => void handleGoogleSignIn()}
              className="flex min-h-12 w-full cursor-pointer items-center justify-center gap-2.5 rounded-xl bg-[#0f172a] px-4 text-sm font-medium text-white transition-colors duration-150 hover:bg-[#1e293b] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#06b6d4] disabled:cursor-not-allowed disabled:opacity-50"
            >
              <span className="flex size-6 items-center justify-center rounded-md bg-white">
                <GoogleMark />
              </span>
              Continue with Google
            </button>
          </div>
        </div>
      </div>
    );
  }

  // Stage 2: Optional in-app Google sign-in with prominent non-blocking Skip for now
  if (session.onboardingStage === 'google-browser-signin' && session.chromeProfileKey) {
    return (
      <div className="flex min-h-dvh flex-col bg-[#f5f7f8] px-3 py-4 text-[#0f172a] sm:px-6 sm:py-6">
        <div className="mx-auto flex w-full max-w-5xl flex-1 flex-col gap-3 sm:gap-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <AppMark className="size-9 shrink-0" />
              <div>
                <h1 className="text-base font-semibold leading-tight text-[#0f172a] sm:text-lg">
                  Sign in to your Google account
                </h1>
                <p className="text-xs text-[#64748b]">
                  Optional — sign in below or skip to connect your social accounts directly.
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {googleConfirmed && (
                <span className="inline-flex items-center gap-1.5 rounded-full border border-[#06b6d4]/40 bg-[#06b6d4]/10 px-3 py-1.5 text-xs font-medium text-[#0f172a]">
                  <CheckCircle2 className="size-3.5 text-[#06b6d4]" aria-hidden="true" />
                  Signed in
                </span>
              )}
              <button
                type="button"
                aria-label="Open keyboard"
                onClick={() => setKeyboardSignal((n) => n + 1)}
                className="inline-flex min-h-10 cursor-pointer items-center gap-1.5 rounded-xl border border-[#e2e8f0] bg-white px-3 text-xs font-medium text-[#475569] hover:bg-[#f8fafc] hover:text-[#0f172a]"
              >
                <Keyboard className="size-4" aria-hidden="true" />
                <span className="hidden sm:inline">Keyboard</span>
              </button>
              <button
                type="button"
                disabled={skippingGoogle}
                onClick={() => void handleSkipGoogleBrowser()}
                className="min-h-10 cursor-pointer rounded-xl border border-[#e2e8f0] bg-white px-3.5 text-xs font-medium text-[#475569] hover:bg-[#f8fafc] hover:text-[#0f172a] disabled:opacity-50"
              >
                {skippingGoogle ? 'Skipping...' : 'Skip for now'}
              </button>
              <button
                type="button"
                disabled={confirmingGoogle}
                onClick={() => void handleConfirmGoogleBrowser()}
                className="min-h-10 cursor-pointer rounded-xl bg-[#0f172a] px-4 text-xs font-semibold text-white transition-colors hover:bg-[#1e293b] disabled:opacity-50"
              >
                {confirmingGoogle ? 'Checking...' : 'Continue'}
              </button>
            </div>
          </div>

          {error && (
            <div
              role="alert"
              className="rounded-xl border border-[#ec4899]/30 bg-[#ec4899]/5 px-4 py-2.5 text-xs text-[#0f172a]"
            >
              {error}
            </div>
          )}

          <LiveBrowserViewport
            profileKey={session.chromeProfileKey}
            interactive
            viewportWidth={adaptiveViewport.width}
            viewportHeight={adaptiveViewport.height}
            focusKeyboardSignal={keyboardSignal}
            loadingLabel="Opening Google sign-in..."
            onState={handleGoogleStreamState}
            className="flex-1"
          />
        </div>
      </div>
    );
  }

  // Stage 3b: 100% in-app login for the chosen social platform (works on phone & desktop)
  if (activeSocial && session.chromeProfileKey) {
    const label = SOCIAL_PLATFORMS.find((p) => p.id === activeSocial)?.name ?? activeSocial;
    return (
      <div className="flex min-h-dvh flex-col bg-[#f5f7f8] px-3 py-4 text-[#0f172a] sm:px-6 sm:py-6">
        <div className="mx-auto flex w-full max-w-5xl flex-1 flex-col gap-3 sm:gap-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <button
                type="button"
                onClick={() => {
                  if (session.chromeProfileKey) {
                    void browserRuntimeApi
                      .returnHeadless(session.chromeProfileKey)
                      .catch(() => undefined);
                  }
                  setActiveSocial(null);
                  setDetectedSignedIn(false);
                  setError('');
                }}
                className="inline-flex min-h-10 cursor-pointer items-center gap-1.5 rounded-xl border border-[#e2e8f0] bg-white px-3 text-xs font-medium text-[#475569] hover:bg-[#f8fafc] hover:text-[#0f172a]"
              >
                <ArrowLeft className="size-3.5" aria-hidden="true" />
                Back
              </button>
              <div>
                <h1 className="text-base font-semibold leading-tight text-[#0f172a] sm:text-lg">
                  Sign in to {label}
                </h1>
                <p className="text-xs text-[#64748b]">
                  Sign in directly below — you can connect more platforms later.
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {detectedSignedIn && (
                <span className="inline-flex items-center gap-1.5 rounded-full border border-[#06b6d4]/40 bg-[#06b6d4]/10 px-3 py-1.5 text-xs font-medium text-[#0f172a]">
                  <CheckCircle2 className="size-3.5 text-[#06b6d4]" aria-hidden="true" />
                  Signed in! Continuing...
                </span>
              )}
              <button
                type="button"
                aria-label="Open keyboard"
                onClick={() => setKeyboardSignal((n) => n + 1)}
                className="inline-flex min-h-10 cursor-pointer items-center gap-1.5 rounded-xl border border-[#e2e8f0] bg-white px-3 text-xs font-medium text-[#475569] hover:bg-[#f8fafc] hover:text-[#0f172a]"
              >
                <Keyboard className="size-4" aria-hidden="true" />
                <span className="hidden sm:inline">Keyboard</span>
              </button>
              <button
                type="button"
                disabled={confirmingSocial}
                onClick={() => void handleConfirmSocial(activeSocial)}
                className="min-h-10 cursor-pointer rounded-xl bg-[#0f172a] px-4 text-xs font-semibold text-white transition-colors hover:bg-[#1e293b] disabled:opacity-50"
              >
                {confirmingSocial ? 'Verifying...' : "I'm signed in"}
              </button>
            </div>
          </div>

          {error && (
            <div
              role="alert"
              className="rounded-xl border border-[#ec4899]/30 bg-[#ec4899]/5 px-4 py-2.5 text-xs text-[#0f172a]"
            >
              {error}
            </div>
          )}

          <LiveBrowserViewport
            profileKey={session.chromeProfileKey}
            interactive
            viewportWidth={adaptiveViewport.width}
            viewportHeight={adaptiveViewport.height}
            focusKeyboardSignal={keyboardSignal}
            loadingLabel={`Opening ${label}...`}
            onState={handleSocialStreamState}
            className="flex-1"
          />
        </div>
      </div>
    );
  }

  // Stage 3a: Choose first social platform (1 account per platform)
  return (
    <div className="flex min-h-dvh flex-col items-center justify-center bg-[#f5f7f8] px-4 py-12 text-[#0f172a]">
      <div className="w-full max-w-xl">
        <div className="mb-8 flex flex-col items-center text-center">
          <AppMark className="size-10" />
          <h1 className="mt-4 text-[26px] font-semibold leading-8 tracking-[-0.025em] text-[#0f172a]">
            Connect your first account
          </h1>
          <p className="mt-1.5 max-w-md text-sm text-[#64748b]">
            Choose a platform to start with. You can connect one account per platform and manage them all together.
          </p>
        </div>

        {error && (
          <div
            role="alert"
            className="mb-4 rounded-xl border border-[#ec4899]/30 bg-[#ec4899]/5 px-4 py-3 text-xs text-[#0f172a]"
          >
            {error}
          </div>
        )}

        <div className="grid gap-3 sm:grid-cols-3">
          {SOCIAL_PLATFORMS.map((item) => {
            const Icon = item.icon;
            const isOpening = openingSocial === item.id;
            return (
              <button
                key={item.id}
                type="button"
                disabled={Boolean(openingSocial)}
                onClick={() => void handleOpenSocialLogin(item.id)}
                className="group flex flex-col justify-between rounded-2xl border border-[#e2e8f0] bg-white p-5 text-left transition-all duration-150 hover:border-[#06b6d4] hover:shadow-[0_8px_32px_rgba(0,0,0,0.06)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#06b6d4] disabled:cursor-not-allowed disabled:opacity-50"
              >
                <div>
                  <div className="flex size-10 items-center justify-center rounded-xl bg-[#f1f5f9] text-[#0f172a]">
                    <Icon className="size-5" />
                  </div>
                  <h2 className="mt-4 text-sm font-semibold text-[#0f172a]">{item.name}</h2>
                  <p className="mt-1 text-xs leading-5 text-[#64748b]">{item.description}</p>
                </div>
                <span className="mt-5 inline-flex items-center gap-1 text-xs font-medium text-[#0f172a] transition-colors group-hover:text-[#06b6d4]">
                  {isOpening ? 'Opening...' : 'Connect'}
                  <ArrowRight className="size-3.5" aria-hidden="true" />
                </span>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
