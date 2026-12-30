/**
 * Pure domain model for multi-user on-demand browser profiles,
 * headless <-> interactive UI transitions, HITL form prompts, and pool eviction.
 *
 * Strictly framework-free: no Fastify, Drizzle, Playwright, or filesystem imports.
 */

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

export type FormFieldKind = 'email' | 'password' | 'otp' | 'text';

export interface FormFieldDescriptor {
  name: string;
  label: string;
  kind: FormFieldKind;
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

export interface EvictionCandidate {
  profileKey: string;
  mode: ProfileMode;
  pinnedByRun: boolean;
  lastActivityAt: number;
}

export interface MemorySample {
  rssMb: number;
  freeMemRatio: number;
}

export interface MemoryLimits {
  maxRssMb: number;
  minFreeMemRatio: number;
}

export interface MemoryPressureResult {
  underPressure: boolean;
  reason?: 'rss-limit' | 'system-memory-low';
}

export interface CredentialMetadata {
  handle: string;
  profileKey: string;
  label: string;
  fieldNames: string[];
  updatedAt: string;
  hasValue: true;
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
    pressureReason?: 'rss-limit' | 'system-memory-low';
  };
  profiles: ProfileSnapshot[];
}

const PROFILE_KEY_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,79}$/;

export function validateProfileKey(raw: string): string {
  const key = typeof raw === 'string' ? raw.trim() : '';
  if (!key || !PROFILE_KEY_PATTERN.test(key) || key.includes('..')) {
    throw new Error('Invalid browser profile key');
  }
  return key;
}

/**
 * Pick the least-recently-used evictable profile.
 * Watching, interactive-HITL, and run-pinned profiles are NEVER auto-evicted.
 */
export function selectEvictionCandidate(
  profiles: ReadonlyArray<EvictionCandidate>,
): string | null {
  let oldest: EvictionCandidate | null = null;
  for (const profile of profiles) {
    if (profile.mode !== 'headless' || profile.pinnedByRun) continue;
    if (!oldest || profile.lastActivityAt < oldest.lastActivityAt) {
      oldest = profile;
    }
  }
  return oldest ? oldest.profileKey : null;
}

export function checkMemoryPressure(
  sample: MemorySample,
  limits: MemoryLimits,
): MemoryPressureResult {
  if (limits.maxRssMb > 0 && sample.rssMb >= limits.maxRssMb) {
    return { underPressure: true, reason: 'rss-limit' };
  }
  if (limits.minFreeMemRatio > 0 && sample.freeMemRatio <= limits.minFreeMemRatio) {
    return { underPressure: true, reason: 'system-memory-low' };
  }
  return { underPressure: false };
}

export function nextModeAfterViewerDetach(
  remainingViewers: number,
  hitlActive: boolean,
): ProfileMode {
  if (hitlActive) return 'interactive-hitl';
  if (remainingViewers > 0) return 'watching';
  return 'headless';
}

export function nextModeAfterHitlResolve(remainingViewers: number): ProfileMode {
  return remainingViewers > 0 ? 'watching' : 'headless';
}
