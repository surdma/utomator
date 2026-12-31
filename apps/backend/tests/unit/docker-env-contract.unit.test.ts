import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, test } from 'vitest';
import { loadVaultMasterKey } from '../../src/infrastructure/connect/session-vault.js';

const repoRoot = resolve(import.meta.dirname, '../../../..');

describe('Per-app Docker, per-app .env, and cleaned script contract', () => {
  test('each app owns its own Dockerfile and .env.example; legacy root .env and docker/ are gone', () => {
    for (const required of [
      'apps/frontend/Dockerfile',
      'apps/frontend/.env.example',
      'apps/backend/Dockerfile',
      'apps/backend/.env.example',
      'apps/engine/Dockerfile',
      'apps/engine/.env.example',
      'apps/engine/package.json',
      'apps/engine/server.mjs',
    ]) {
      expect(existsSync(resolve(repoRoot, required))).toBe(true);
    }

    for (const removed of [
      'docker',
      'apps/browser-worker',
      '.env',
      '.env.example',
      '.env.docker.example',
      'apps/backend/.env.hosted.example',
    ]) {
      expect(existsSync(resolve(repoRoot, removed))).toBe(false);
    }
  });

  test('docker-compose.yml links per-app Dockerfiles and env_files with loopback VNC and no local DB/Redis', () => {
    const compose = readFileSync(resolve(repoRoot, 'docker-compose.yml'), 'utf8');

    expect(compose).toContain('apps/frontend/Dockerfile');
    expect(compose).toContain('apps/backend/Dockerfile');
    expect(compose).toContain('./apps/engine');
    expect(compose).toContain('./apps/frontend/.env');
    expect(compose).toContain('./apps/backend/.env');
    expect(compose).toContain('./apps/engine/.env');
    expect(compose).toContain('127.0.0.1:5900:5900');

    expect(compose).not.toMatch(/^\s{2}postgres:/m);
    expect(compose).not.toMatch(/^\s{2}redis:/m);
    expect(compose).not.toMatch(/image:\s*postgres:/i);
    expect(compose).not.toMatch(/image:\s*redis:/i);
  });

  test('redundant package.json scripts are removed', () => {
    const rootPkg = JSON.parse(readFileSync(resolve(repoRoot, 'package.json'), 'utf8'));
    const fePkg = JSON.parse(readFileSync(resolve(repoRoot, 'apps/frontend/package.json'), 'utf8'));
    const bePkg = JSON.parse(readFileSync(resolve(repoRoot, 'apps/backend/package.json'), 'utf8'));

    for (const bad of ['build:all', 'lint:all', 'typecheck:all', 'test:all', 'biome:check', 'biome:fix', 'biome:unsafe-fix']) {
      expect(bad in rootPkg.scripts).toBe(false);
    }
    for (const bad of ['biome:check', 'biome:fix', 'biome:unsafe-fix', 'doctor']) {
      expect(bad in fePkg.scripts).toBe(false);
    }
    for (const bad of ['start:hosted', 'db:ensure', 'db:check', 'db:studio']) {
      expect(bad in bePkg.scripts).toBe(false);
    }
    expect(rootPkg.scripts['docker:up']).toBe('docker compose up -d --build');
    expect(rootPkg.scripts['docker:down']).toBe('docker compose down');
  });

  test('.dockerignore blocks all live .env files while allowing templates', () => {
    const dockerignore = readFileSync(resolve(repoRoot, '.dockerignore'), 'utf8');
    expect(dockerignore).toContain('**/.env');
    expect(dockerignore).toContain('!**/.env.example');
    expect(dockerignore).toContain('apps/backend/.runtime');
    expect(dockerignore).toContain('apps/frontend/.next');
  });

  test('loadVaultMasterKey accepts a valid 64-hex key and rejects non-hex placeholders', () => {
    const hexKey = randomBytes(32).toString('hex');
    const parsed = loadVaultMasterKey({ UTOMATOR_SESSION_ENCRYPTION_KEY: hexKey });
    expect(parsed).toBeInstanceOf(Buffer);
    expect(parsed?.length).toBe(32);

    expect(() =>
      loadVaultMasterKey({ UTOMATOR_SESSION_ENCRYPTION_KEY: 'replace-with-32-byte-base64-key' }),
    ).toThrow(/Invalid UTOMATOR_SESSION_ENCRYPTION_KEY/);
  });
});
