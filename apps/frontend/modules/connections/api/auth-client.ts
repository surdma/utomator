'use client';

export type OnboardingStage =
  | 'google-auth'
  | 'google-browser-signin'
  | 'social-connect'
  | 'ready';

export interface WorkspaceSession {
  authenticated: boolean;
  user: {
    id: string;
    name: string;
    email: string;
    image: string | null;
  } | null;
  chromeProfileKey: string | null;
  googleConfigured: boolean;
  googleBrowserSignedIn: boolean;
  googleBrowserDeferred?: boolean;
  connectedPlatforms: string[];
  onboardingComplete: boolean;
  onboardingStage: OnboardingStage;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i] ?? 0);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export interface GoogleHandoffHandle {
  handoffId: string;
  verifier: string;
  callbackURL: string;
}

/**
 * Create a single-use PKCE handoff session so embedded webviews (which may eject
 * accounts.google.com into the OS browser) can automatically claim the signed-in session.
 */
export async function startGoogleHandoff(): Promise<GoogleHandoffHandle> {
  const random = new Uint8Array(32);
  crypto.getRandomValues(random);
  const verifier = bytesToBase64Url(random);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  const challenge = bytesToBase64Url(new Uint8Array(digest));

  const response = await fetch('/api/auth/google-handoff/start', {
    method: 'POST',
    credentials: 'include',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ challenge }),
  });
  const data = (await response.json().catch(() => ({}))) as {
    handoffId?: string;
    callbackURL?: string;
    error?: string;
  };
  if (!response.ok || !data.handoffId || !data.callbackURL) {
    throw new Error(data.error || 'Could not start Google sign-in');
  }

  document.cookie = `utomator_handoff_origin=${encodeURIComponent(data.handoffId)}; Path=/; SameSite=Lax; Max-Age=300`;
  return {
    handoffId: data.handoffId,
    verifier,
    callbackURL: data.callbackURL,
  };
}

export async function pollGoogleHandoffStatus(
  handoffId: string,
): Promise<'pending' | 'ready' | 'expired'> {
  const response = await fetch(
    `/api/auth/google-handoff/${encodeURIComponent(handoffId)}/status`,
    { cache: 'no-store', credentials: 'include' },
  );
  if (!response.ok) return 'expired';
  const data = (await response.json().catch(() => ({}))) as {
    status?: 'pending' | 'ready' | 'expired';
  };
  return data.status ?? 'expired';
}

export async function claimGoogleHandoff(
  handoffId: string,
  verifier: string,
): Promise<{ ok: boolean }> {
  const response = await fetch(
    `/api/auth/google-handoff/${encodeURIComponent(handoffId)}/claim`,
    {
      method: 'POST',
      credentials: 'include',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ verifier }),
    },
  );
  if (!response.ok) {
    const data = (await response.json().catch(() => ({}))) as { error?: string };
    throw new Error(data.error || 'Could not complete sign-in');
  }
  return { ok: true };
}

async function postAuth(path: string, body?: Record<string, unknown>) {
  const response = await fetch(`/api/auth${path}`, {
    method: 'POST',
    credentials: 'include',
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = (await response.json().catch(() => ({}))) as {
    url?: string;
    redirect?: boolean;
    message?: string;
    error?: string;
  };
  if (!response.ok) {
    return {
      data: null,
      error: { message: data.message || data.error || `Auth request failed (${response.status})` },
    };
  }
  return { data, error: null };
}

/**
 * Google-only Better Auth client targeting /api/auth/*.
 */
export const authClient = {
  signIn: {
    google: async (callbackURL: string) => {
      const result = await postAuth('/sign-in/social', {
        provider: 'google',
        callbackURL,
      });
      if (result.error) throw new Error(result.error.message);
      if (result.data?.url && typeof window !== 'undefined') {
        window.location.href = result.data.url;
      }
      return result;
    },
  },
  signOut: () => postAuth('/sign-out', {}),
};

export async function fetchWorkspaceSession(): Promise<WorkspaceSession> {
  const response = await fetch('/api/auth/workspace-session', {
    cache: 'no-store',
    credentials: 'include',
  });
  if (!response.ok) {
    return {
      authenticated: false,
      user: null,
      chromeProfileKey: null,
      googleConfigured: false,
      googleBrowserSignedIn: false,
      googleBrowserDeferred: false,
      connectedPlatforms: [],
      onboardingComplete: false,
      onboardingStage: 'google-auth',
    };
  }
  return (await response.json()) as WorkspaceSession;
}
