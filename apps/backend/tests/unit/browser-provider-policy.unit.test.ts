import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  openScratch,
  resolveDisplayLaunchPolicy,
  resolveLaunchChannel,
  scratchDirectory,
} from '../../src/infrastructure/browser/provider.js';

async function sourceFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await sourceFiles(full)));
    else if (entry.name.endsWith('.ts')) files.push(full);
  }
  return files;
}

describe('browser launch policy', () => {
  it('gives every scratch profile its own directory', () => {
    expect(scratchDirectory('connect')).not.toBe(scratchDirectory('run'));
    expect(typeof openScratch).toBe('function');
  });

  it('launches persistent contexts only from the infrastructure provider', async () => {
    const files = await sourceFiles(path.resolve('src'));
    const launchers = [];
    for (const file of files) {
      const source = await readFile(file, 'utf8');
      if (source.includes('chromium.launchPersistentContext') || source.includes('chromium.launch(')) {
        launchers.push(path.relative(path.resolve('src'), file).replaceAll('\\', '/'));
      }
    }
    expect(launchers).toEqual(['infrastructure/browser/provider.ts']);
  });

  it('prefers genuine chrome channel whenever Chrome is installed and never returns undefined for installed Chrome', () => {
    expect(resolveLaunchChannel('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe')).toBe('chrome');
    expect(resolveLaunchChannel('/usr/bin/google-chrome')).toBe('chrome');
    expect(resolveLaunchChannel(undefined)).toBeUndefined();
    expect(resolveLaunchChannel('')).toBeUndefined();
  });

  it('resolves headed off-screen Chrome on desktop and Xvfb Linux, headless in tests/CI', () => {
    const win = resolveDisplayLaunchPolicy({
      env: {},
      platform: 'win32',
      chromePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    });
    expect(win.headless).toBe(false);
    expect(win.channel).toBe('chrome');
    expect(win.extraArgs).toContain('--window-position=10000,10000');
    expect(win.extraArgs).toContain('--window-size=1366,850');

    const mac = resolveDisplayLaunchPolicy({
      env: {},
      platform: 'darwin',
      chromePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    });
    expect(mac.headless).toBe(false);
    expect(mac.channel).toBe('chrome');

    const linuxXvfb = resolveDisplayLaunchPolicy({
      env: { DISPLAY: ':99' },
      platform: 'linux',
      chromePath: '/usr/bin/google-chrome',
    });
    expect(linuxXvfb.headless).toBe(false);
    expect(linuxXvfb.channel).toBe('chrome');

    const linuxHeadless = resolveDisplayLaunchPolicy({
      env: {},
      platform: 'linux',
      chromePath: '/usr/bin/google-chrome',
    });
    expect(linuxHeadless.headless).toBe(true);

    const forced = resolveDisplayLaunchPolicy({
      env: { UTOMATOR_BROWSER_HEADLESS: 'true' },
      platform: 'win32',
      chromePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    });
    expect(forced.headless).toBe(true);

    const inVitest = resolveDisplayLaunchPolicy({
      env: { VITEST: 'true' },
      platform: 'win32',
      chromePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    });
    expect(inVitest.headless).toBe(true);

    const noChrome = resolveDisplayLaunchPolicy({
      env: {},
      platform: 'win32',
      chromePath: undefined,
    });
    expect(noChrome.headless).toBe(true);
    expect(noChrome.channel).toBeUndefined();
  });
});
