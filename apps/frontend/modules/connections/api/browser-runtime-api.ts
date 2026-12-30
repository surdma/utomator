export type ProfileMode =
  | 'cold'
  | 'launching'
  | 'headless'
  | 'watching'
  | 'interactive-hitl'
  | 'evicting';

export type HitlReason =
  | 'auth-wall'
  | 'two-factor'
  | 'captcha'
  | 'checkpoint-input'
  | 'checkpoint-approval'
  | 'user-control';

export interface FormFieldDescriptor {
  name: string;
  label: string;
  kind: 'email' | 'password' | 'otp' | 'text';
  required: boolean;
  selector?: string;
  vaultHandle?: string;
}

export interface PendingFormRequest {
  id: string;
  profileKey: string;
  reason: HitlReason;
  message: string;
  fields: FormFieldDescriptor[];
  createdAt: string;
}

export interface ProfileSnapshot {
  profileKey: string;
  mode: ProfileMode;
  viewerCount: number;
  pinnedByRun: boolean;
  streaming: boolean;
  currentUrl?: string;
  hitlReason?: HitlReason;
  hitlMessage?: string;
  pendingForm?: PendingFormRequest;
  lastActivityAt: string;
  launchedAt?: string;
}

export interface PoolSnapshot {
  activeCount: number;
  maxActiveProfiles: number;
  idleTtlMs: number;
  evictions: number;
  coldProfiles: string[];
  memory: {
    rssMb: number;
    heapUsedMb: number;
    freeMemRatio: number;
    underPressure: boolean;
    pressureReason?: string;
  };
  profiles: ProfileSnapshot[];
}

export interface FrameResponse {
  profileKey: string;
  mode: ProfileMode;
  frame?: string;
  currentUrl?: string;
  hitlReason?: HitlReason;
  hitlMessage?: string;
  pendingForm?: PendingFormRequest;
}

export interface CredentialMetadata {
  handle: string;
  profileKey: string;
  label: string;
  fieldNames: string[];
  updatedAt: string;
  hasValue: true;
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, {
    cache: 'no-store',
    ...init,
    headers: {
      ...(init?.body ? { 'content-type': 'application/json' } : {}),
      ...(init?.headers || {}),
    },
  });
  const data = (await response.json().catch(() => ({}))) as T & { error?: string };
  if (!response.ok) {
    throw new Error(data.error || `Request failed (${response.status})`);
  }
  return data;
}

export const browserRuntimeApi = {
  getPool: () => requestJson<PoolSnapshot>('/api/browser/pool'),
  acquire: (profileKey: string) =>
    requestJson<ProfileSnapshot>(`/api/browser/profiles/${encodeURIComponent(profileKey)}/acquire`, {
      method: 'POST',
    }),
  activate: (profileKey: string) =>
    requestJson<ProfileSnapshot>(`/api/browser/profiles/${encodeURIComponent(profileKey)}/activate`, {
      method: 'POST',
    }),
  takeControl: (profileKey: string) =>
    requestJson<ProfileSnapshot>(`/api/browser/profiles/${encodeURIComponent(profileKey)}/control`, {
      method: 'POST',
    }),
  returnHeadless: (profileKey: string) =>
    requestJson<ProfileSnapshot>(`/api/browser/profiles/${encodeURIComponent(profileKey)}/headless`, {
      method: 'POST',
    }),
  hibernate: (profileKey: string) =>
    requestJson<{ ok: boolean; profileKey: string; mode: 'cold' }>(
      `/api/browser/profiles/${encodeURIComponent(profileKey)}/hibernate`,
      { method: 'POST' },
    ),
  navigate: (profileKey: string, url: string) =>
    requestJson<ProfileSnapshot>(`/api/browser/profiles/${encodeURIComponent(profileKey)}/navigate`, {
      method: 'POST',
      body: JSON.stringify({ url }),
    }),
  getFrame: (profileKey: string) =>
    requestJson<FrameResponse>(`/api/browser/profiles/${encodeURIComponent(profileKey)}/frame`),
  sendInput: (profileKey: string, payload: Record<string, unknown>) =>
    requestJson<{ ok: boolean }>(`/api/browser/profiles/${encodeURIComponent(profileKey)}/input`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  triggerHitl: (
    profileKey: string,
    payload: { reason: HitlReason; message: string; fields?: FormFieldDescriptor[] },
  ) =>
    requestJson<ProfileSnapshot>(
      `/api/browser/profiles/${encodeURIComponent(profileKey)}/hitl/trigger`,
      { method: 'POST', body: JSON.stringify(payload) },
    ),
  resolveHitl: (profileKey: string) =>
    requestJson<ProfileSnapshot>(
      `/api/browser/profiles/${encodeURIComponent(profileKey)}/hitl/resolve`,
      { method: 'POST' },
    ),
  submitForm: (
    profileKey: string,
    payload: {
      values?: Record<string, string>;
      vaultHandle?: string;
      saveToVault?: { handle: string; label?: string };
      submit?: boolean;
    },
  ) =>
    requestJson<ProfileSnapshot>(
      `/api/browser/profiles/${encodeURIComponent(profileKey)}/form/submit`,
      { method: 'POST', body: JSON.stringify(payload) },
    ),
  listVault: (profileKey?: string) =>
    requestJson<{ credentials: CredentialMetadata[] }>(
      profileKey
        ? `/api/browser/vault?profileKey=${encodeURIComponent(profileKey)}`
        : '/api/browser/vault',
    ),
  saveVault: (payload: {
    handle: string;
    profileKey: string;
    label: string;
    fields: Record<string, string>;
  }) =>
    requestJson<CredentialMetadata>('/api/browser/vault', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  deleteVault: (handle: string) =>
    requestJson<{ ok: boolean }>(`/api/browser/vault/${encodeURIComponent(handle)}`, {
      method: 'DELETE',
    }),
};
