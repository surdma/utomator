import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, test } from 'vitest';
import {
  AUTOMATION_RUNS_QUEUE,
  AutomationQueueService,
  resolveRedisConnectionOptions,
  SESSION_SYNC_QUEUE,
  type AutomationRunJob,
  type SessionSyncJob,
} from '../../src/infrastructure/queue/automation-queue.js';

describe('AutomationQueueService (memory fallback)', () => {
  test('uses hyphenated BullMQ-safe queue names and exposes healthy memory metrics', async () => {
    expect(AUTOMATION_RUNS_QUEUE).toBe('utomator-automation-runs');
    expect(SESSION_SYNC_QUEUE).toBe('utomator-session-sync');
    expect(AUTOMATION_RUNS_QUEUE).not.toContain(':');
    expect(SESSION_SYNC_QUEUE).not.toContain(':');

    const queue = new AutomationQueueService({ concurrency: 2 });
    try {
      const metrics = await queue.metrics();
      expect(metrics.mode).toBe('memory');
      expect(metrics.connected).toBe(true);
      expect(metrics.queues.automationRuns).toEqual({
        waiting: 0,
        active: 0,
        completed: 0,
        failed: 0,
        delayed: 0,
      });
      expect(metrics.queues.sessionSync).toEqual({
        waiting: 0,
        active: 0,
        completed: 0,
        failed: 0,
        delayed: 0,
      });
    } finally {
      await queue.close();
    }
  });

  test('enforces bounded concurrency across parallel automation-runs jobs', async () => {
    let activeNow = 0;
    let maxObserved = 0;
    const completedIds: string[] = [];

    const queue = new AutomationQueueService({
      concurrency: 2,
      onAutomationRun: async (job: AutomationRunJob) => {
        activeNow += 1;
        maxObserved = Math.max(maxObserved, activeNow);
        await new Promise((resolve) => setTimeout(resolve, 30));
        completedIds.push(job.runId);
        activeNow -= 1;
      },
    });

    try {
      await Promise.all([
        queue.enqueueAutomationRun({ runId: 'r1', profileKey: 'u1', platform: 'linkedin' }),
        queue.enqueueAutomationRun({ runId: 'r2', profileKey: 'u2', platform: 'x' }),
        queue.enqueueAutomationRun({ runId: 'r3', profileKey: 'u3', platform: 'instagram' }),
        queue.enqueueAutomationRun({ runId: 'r4', profileKey: 'u4', platform: 'linkedin' }),
      ]);

      // Wait briefly for all queued jobs to drain
      const deadline = Date.now() + 2000;
      while (completedIds.length < 4 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 15));
      }

      expect(completedIds).toHaveLength(4);
      expect(maxObserved).toBeLessThanOrEqual(2);
      const metrics = await queue.metrics();
      expect(metrics.queues.automationRuns.completed).toBe(4);
      expect(metrics.queues.automationRuns.active).toBe(0);
    } finally {
      await queue.close();
    }
  });

  test('retries failing jobs and executes session-sync jobs cleanly', async () => {
    let attempts = 0;
    const syncEvents: SessionSyncJob[] = [];

    const queue = new AutomationQueueService({
      concurrency: 2,
      onAutomationRun: async () => {
        attempts += 1;
        if (attempts < 2) {
          throw new Error('transient network failure');
        }
      },
      onSessionSync: async (job) => {
        syncEvents.push(job);
      },
    });

    try {
      await queue.enqueueAutomationRun(
        { runId: 'retry-1', profileKey: 'u1', platform: 'x' },
        { attempts: 2, backoffMs: 10 },
      );
      await queue.enqueueSessionSync({ profileKey: 'u1', reason: 'evict' });

      const deadline = Date.now() + 2000;
      while ((attempts < 2 || syncEvents.length < 1) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 15));
      }

      expect(attempts).toBe(2);
      expect(syncEvents).toEqual([{ profileKey: 'u1', reason: 'evict' }]);
      const metrics = await queue.metrics();
      expect(metrics.queues.automationRuns.completed).toBeGreaterThanOrEqual(1);
      expect(metrics.queues.sessionSync.completed).toBe(1);
    } finally {
      await queue.close();
    }
  });

  test('enables TLS options automatically for rediss:// external Redis URLs', () => {
    expect(resolveRedisConnectionOptions('redis://user:pass@host:6379')).toEqual({
      maxRetriesPerRequest: null,
      enableReadyCheck: false,
    });
    expect(resolveRedisConnectionOptions('rediss://default:pass@upstash.io:6379')).toEqual({
      maxRetriesPerRequest: null,
      enableReadyCheck: false,
      tls: {},
    });
  });

  test('docker-compose.yml excludes local postgres/redis images and links per-app env_files', () => {
    const composePath = resolve(import.meta.dirname, '../../../../docker-compose.yml');
    const compose = readFileSync(composePath, 'utf8');
    expect(compose).toMatch(/^\s{2}frontend:/m);
    expect(compose).toMatch(/^\s{2}backend:/m);
    expect(compose).toMatch(/^\s{2}engine:/m);
    expect(compose).not.toMatch(/^\s{2}postgres:/m);
    expect(compose).not.toMatch(/^\s{2}redis:/m);
    expect(compose).not.toMatch(/image:\s*postgres:/i);
    expect(compose).not.toMatch(/image:\s*redis:/i);
    expect(compose).toContain('./apps/frontend/.env');
    expect(compose).toContain('./apps/backend/.env');
    expect(compose).toContain('./apps/engine/.env');
  });
});
