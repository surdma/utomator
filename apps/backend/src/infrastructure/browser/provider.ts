import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { type Browser, type BrowserContext, type CDPSession, chromium, type Page } from 'playwright';
import { runtimePath } from '../runtime/paths.js';

/**
 * Centralized browser provider.
 *
 * This module owns every way the engine obtains a browser: the single
 * launch-policy function, the scratch-profile lifecycle, the loopback CDP
 * attach transport, and the shared screencast plumbing. It is the ONLY file in
 * the backend allowed to import Playwright's `chromium`.
 *
 * It is a factory, not a singleton browser: sign-in/verify sessions are
 * short-lived while workflow run sessions live for the whole run. Sharing one
 * instance would serialize independent work; sharing launch policy is what
 * keeps the paths consistent.
 */

export const DEFAULT_VIEWPORT = { width: 1366, height: 850 } as const;

export type BrowserConnection = 'existing-chrome' | 'persistent-profile' | 'vault-restored' | undefined;

export type LaunchOptions = {
  viewport?: { width: number; height: number };
  userAgent?: string;
  locale?: string;
  timezoneId?: string;
  deviceScaleFactor?: number;
};

/**
 * Launch a headless persistent context under `dir`. The directory is created
 * on demand with owner-only permissions. Callers own disposal semantics:
 * a persistent operator profile lives across runs, a scratch profile is
 * disposable (see `openScratch`).
 */
export const LEAN_CHROMIUM_ARGS = [
  '--disable-gpu',
  '--disable-dev-shm-usage',
  '--disable-background-networking',
  '--disable-default-apps',
  '--disable-extensions',
  '--no-first-run',
  '--disk-cache-size=33554432',
] as const;

export function resolveLaunchChannel(installedChromePath: string | undefined): 'chrome' | undefined {
  return installedChromePath?.trim() ? 'chrome' : undefined;
}

export type DisplayLaunchPolicy = {
  headless: boolean;
  channel: 'chrome' | undefined;
  extraArgs: string[];
};

/**
 * Choose whether to run Chrome headed (off-screen on desktop, Xvfb on Linux with DISPLAY)
 * or headless (CI, tests, containers without Chrome/DISPLAY).
 * Headed genuine Chrome prevents headless-only HTTP 403 blocks on sites like X.
 */
export function resolveDisplayLaunchPolicy(options?: {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  chromePath?: string | undefined;
}): DisplayLaunchPolicy {
  const env = options?.env ?? process.env;
  const platform = options?.platform ?? process.platform;
  const chromePath =
    options && 'chromePath' in options ? options.chromePath : findInstalledChromeExecutable();
  const channel = resolveLaunchChannel(chromePath);

  if (
    env.UTOMATOR_BROWSER_HEADLESS === 'true' ||
    env.NODE_ENV === 'test' ||
    env.VITEST === 'true' ||
    !channel
  ) {
    return { headless: true, channel, extraArgs: [] };
  }

  const canRunHeaded =
    platform === 'win32' ||
    platform === 'darwin' ||
    (platform === 'linux' && Boolean(env.DISPLAY?.trim()));

  if (canRunHeaded) {
    return {
      headless: false,
      channel,
      extraArgs: [
        '--window-position=10000,10000',
        '--window-size=1366,850',
        '--disable-backgrounding-occluded-windows',
        '--disable-renderer-backgrounding',
        '--disable-infobars',
      ],
    };
  }

  return { headless: true, channel, extraArgs: [] };
}

/**
 * On Windows, close any lingering native (non-Playwright) Chrome window holding `--user-data-dir=<dir>`
 * so Chrome flushes SQLite cookies to disk and Playwright `channel: 'chrome'` can open the profile cleanly.
 */
async function closeNativeChromeForProfileDir(dir: string): Promise<void> {
  if (process.platform !== 'win32') return;
  await new Promise<void>((resolve) => {
    execFile(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        [
          '$target = $env:UTOMATOR_TARGET_DIR',
          'if (-not $target) { exit 0 }',
          '$procs = Get-CimInstance Win32_Process -Filter "Name=\'chrome.exe\'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -and $_.CommandLine.IndexOf($target, [System.StringComparison]::OrdinalIgnoreCase) -ge 0 -and $_.CommandLine -notlike "*--remote-debugging-pipe*" -and $_.CommandLine -notlike "*--type=*" }',
          'foreach ($p in $procs) { $gp = Get-Process -Id $p.ProcessId -ErrorAction SilentlyContinue; if ($gp) { $gp.CloseMainWindow() | Out-Null } }',
          '$deadline = (Get-Date).AddMilliseconds(2500)',
          'while ((Get-Date) -lt $deadline) {',
          '  $still = Get-CimInstance Win32_Process -Filter "Name=\'chrome.exe\'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -and $_.CommandLine.IndexOf($target, [System.StringComparison]::OrdinalIgnoreCase) -ge 0 -and $_.CommandLine -notlike "*--remote-debugging-pipe*" -and $_.CommandLine -notlike "*--type=*" }',
          '  if (-not $still) { break }',
          '  Start-Sleep -Milliseconds 150',
          '}',
        ].join('; '),
      ],
      { env: { ...process.env, UTOMATOR_TARGET_DIR: dir } },
      () => resolve(),
    );
  });
}

export async function launchPersistent(
  dir: string,
  options: LaunchOptions = {},
): Promise<BrowserContext> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const policy = resolveDisplayLaunchPolicy();
  const args = policy.headless
    ? [...LEAN_CHROMIUM_ARGS]
    : [
        ...LEAN_CHROMIUM_ARGS.filter((arg) => arg !== '--disable-gpu'),
        ...policy.extraArgs,
      ];
  const baseOptions = {
    headless: policy.headless,
    args,
    viewport: options.viewport ?? { ...DEFAULT_VIEWPORT },
    acceptDownloads: false,
    ...(options.userAgent ? { userAgent: options.userAgent } : {}),
    ...(options.locale ? { locale: options.locale } : {}),
    ...(options.timezoneId ? { timezoneId: options.timezoneId } : {}),
    ...(typeof options.deviceScaleFactor === 'number'
      ? { deviceScaleFactor: options.deviceScaleFactor }
      : {}),
  };
  if (!policy.channel) {
    return chromium.launchPersistentContext(dir, baseOptions);
  }
  try {
    // Always use genuine installed Google Chrome when available so Windows App-Bound
    // Encrypted cookies created during native sign-in remain readable in headless mode.
    return await chromium.launchPersistentContext(dir, { ...baseOptions, channel: policy.channel });
  } catch {
    await closeNativeChromeForProfileDir(dir);
    await new Promise((resolve) => setTimeout(resolve, 500));
    try {
      return await chromium.launchPersistentContext(dir, {
        ...baseOptions,
        channel: policy.channel,
      });
    } catch {
      throw new Error(
        'Close the open Chrome window for this workspace so Live Browser can take over.',
      );
    }
  }
}

/**
 * Locate a genuine locally installed Google Chrome executable without Playwright or WebDriver.
 */
export function findInstalledChromeExecutable(): string | undefined {
  const candidates: string[] = [];
  if (process.platform === 'win32') {
    candidates.push(
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    );
    if (process.env.LOCALAPPDATA) {
      candidates.push(join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe'));
    }
  } else if (process.platform === 'darwin') {
    candidates.push('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
  } else {
    candidates.push('/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium-browser');
  }
  return candidates.find((candidate) => existsSync(candidate));
}

export function scratchDirectory(label: string): string {
  return runtimePath('chrome', 'scratch', label);
}

/** Throwaway scratch profile: created here, deleted by `dispose`. */
export async function openScratch(
  label: string,
  options: LaunchOptions = {},
): Promise<{ dir: string; context: BrowserContext; dispose: () => Promise<void> }> {
  const dir = scratchDirectory(label);
  const context = await launchPersistent(dir, options);
  return {
    dir,
    context,
    dispose: () => context.close().then(() => rm(dir, { recursive: true, force: true }).catch(() => {})),
  };
}

// Prefer Chrome that is already running with a local debugging endpoint.
// A normal Chrome window cannot be attached unless remote debugging was enabled.
const localCdpUrl = 'http://127.0.0.1:9222';

// An attached browser belongs to the desktop user, not to one automation run.
// Keep ONE CDP transport for the engine lifetime; never issue Browser.close to
// an external Chrome process. Each run owns and closes only its own tab.
let attachedBrowser: Browser | undefined;
let attachedAttempt: Promise<Browser> | undefined;
async function attachChrome(endpoint: string): Promise<Browser> {
  if (attachedBrowser?.isConnected()) return attachedBrowser;
  if (!attachedAttempt) {
    attachedAttempt = chromium
      .connectOverCDP(endpoint, { timeout: 6000 })
      .then((browser) => {
        attachedBrowser = browser;
        browser.on('disconnected', () => {
          if (attachedBrowser === browser) attachedBrowser = undefined;
          attachedAttempt = undefined;
        });
        return browser;
      })
      .catch((error) => {
        attachedAttempt = undefined;
        throw error;
      });
  }
  return attachedAttempt;
}

async function discoverRunningChrome(): Promise<string | undefined> {
  try {
    const response = await fetch(`${localCdpUrl}/json/version`, {
      signal: AbortSignal.timeout(800),
    });
    if (!response.ok) return undefined;
    const metadata = (await response.json()) as {
      webSocketDebuggerUrl?: unknown;
    };
    return typeof metadata.webSocketDebuggerUrl === 'string' ? localCdpUrl : undefined;
  } catch {
    // Nothing is listening on the debugging port; use our persisted Chrome profile.
    return undefined;
  }
}

/** CDP endpoints must be loopback HTTP(S); parse and validate in one place. */
export function assertLoopbackCdp(cdpUrl: string): URL {
  const cdp = new URL(cdpUrl);
  if (
    !['127.0.0.1', 'localhost', '[::1]'].includes(cdp.hostname) ||
    !['http:', 'https:'].includes(cdp.protocol)
  )
    throw new Error('CDP must use loopback');
  return cdp;
}

export { attachChrome, discoverRunningChrome };

/** Validated screencast frame handed to `startScreencast` consumers. */
export type ScreencastFramePayload = {
  data: string;
  sessionId: number;
};

/**
 * Shared screencast plumbing: subscribe to CDP screencast frames, deliver
 * validated frames to `onFrame`, and ack so the browser keeps producing.
 * Stale frames self-replace; nothing here buffers or re-encodes content.
 */
export async function startScreencast(
  cdp: CDPSession,
  options: { quality?: number; maxWidth?: number; maxHeight?: number } = {},
  onFrame: (frame: ScreencastFramePayload) => void,
): Promise<void> {
  cdp.on('Page.screencastFrame', (frame: unknown) => {
    const shot = frame as { data?: unknown; sessionId?: unknown };
    if (typeof shot.data !== 'string' || typeof shot.sessionId !== 'number') return;
    try {
      onFrame({ data: shot.data, sessionId: shot.sessionId });
    } catch {
      /* a slow or failing frame consumer must not break streaming */
    }
    void cdp
      .send('Page.screencastFrameAck', { sessionId: shot.sessionId } as never)
      .catch(() => undefined);
  });
  await cdp.send('Page.startScreencast', {
    format: 'jpeg',
    quality: options.quality ?? 60,
    everyNthFrame: 1,
    maxWidth: options.maxWidth ?? 1280,
    maxHeight: options.maxHeight ?? 800,
  } as never);
}

/** Stop CDP screencast frame encoding so headless sessions incur zero streaming overhead. */
export async function stopScreencast(cdp: CDPSession): Promise<void> {
  await cdp.send('Page.stopScreencast' as never).catch(() => undefined);
}

/** Stop screencast and detach the CDP session cleanly. */
export async function detachCdp(cdp: CDPSession): Promise<void> {
  await stopScreencast(cdp);
  await cdp.detach().catch(() => undefined);
}

/**
 * The browser surface connector sign-in/sync uses through dependency
 * injection. Real sessions also carry `beginView`/`frame`/`relay` for streamed
 * sign-in; those calls narrow to the concrete session, so optional test ports
 * (open/close/currentPage only) stay valid.
 */
export interface BrowserPort {
  open(platform: string, accountId?: string): Promise<Page>;
  close(): Promise<void>;
  readonly currentPage: Page | undefined;
}
