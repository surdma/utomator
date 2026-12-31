import { type Job, Queue, Worker } from 'bullmq';
import { Redis } from 'ioredis';

/**
 * Durable BullMQ + Redis queue service protecting Utomator against traffic spikes.
 *
 * Uses hyphenated queue names (BullMQ v5 forbids colons).
 * When `REDIS_URL` is unset (local `pnpm dev` and unit tests), transparently falls
 * back to a bounded-concurrency in-memory queue with matching retry/backoff semantics
 * and identical telemetry shape.
 */

export const AUTOMATION_RUNS_QUEUE = 'utomator-automation-runs';
export const SESSION_SYNC_QUEUE = 'utomator-session-sync';

export interface AutomationRunJob {
  runId: string;
  profileKey: string;
  platform: 'linkedin' | 'x' | 'instagram' | string;
  action?: string;
  payload?: Record<string, unknown>;
}

export interface SessionSyncJob {
  profileKey: string;
  reason: 'stop' | 'evict' | 'manual' | string;
}

export interface QueueCounts {
  waiting: number;
  active: number;
  completed: number;
  failed: number;
  delayed: number;
}

export interface QueueMetrics {
  mode: 'redis' | 'memory';
  connected: boolean;
  queues: {
    automationRuns: QueueCounts;
    sessionSync: QueueCounts;
  };
}

export interface EnqueueOptions {
  attempts?: number;
  backoffMs?: number;
  delayMs?: number;
  jobId?: string;
}

export interface AutomationQueueServiceOptions {
  redisUrl?: string;
  concurrency?: number;
  onAutomationRun?: (job: AutomationRunJob) => Promise<void>;
  onSessionSync?: (job: SessionSyncJob) => Promise<void>;
}

/**
 * Build ioredis connection options suitable for BullMQ workers and queues.
 * Automatically enables TLS when connecting to managed cloud Redis (`rediss://`).
 */
export function resolveRedisConnectionOptions(redisUrl: string): {
  maxRetriesPerRequest: null;
  enableReadyCheck: false;
  tls?: Record<string, never>;
} {
  const usesTls = redisUrl.trim().toLowerCase().startsWith('rediss://');
  return {
    maxRetriesPerRequest: null,
    enableReadyCheck: false,
    ...(usesTls ? { tls: {} } : {}),
  };
}

interface MemoryTask<T> {
  payload: T;
  attemptsRemaining: number;
  backoffMs: number;
  attemptIndex: number;
  delayed: boolean;
}

class MemoryQueueRunner<T> {
  private readonly queue: Array<MemoryTask<T>> = [];
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private active = 0;
  private completed = 0;
  private failed = 0;
  private delayed = 0;
  private closed = false;

  constructor(
    private readonly concurrency: number,
    private readonly handler: (payload: T) => Promise<void>,
  ) {}

  enqueue(payload: T, options: EnqueueOptions = {}): void {
    if (this.closed) return;
    const task: MemoryTask<T> = {
      payload,
      attemptsRemaining: Math.max(1, options.attempts ?? 3),
      backoffMs: Math.max(0, options.backoffMs ?? 2000),
      attemptIndex: 0,
      delayed: false,
    };
    const delayMs = Math.max(0, options.delayMs ?? 0);
    if (delayMs > 0) {
      this.schedule(task, delayMs);
      return;
    }
    this.queue.push(task);
    this.pump();
  }

  private schedule(task: MemoryTask<T>, delayMs: number): void {
    if (this.closed) return;
    task.delayed = true;
    this.delayed += 1;
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      if (this.closed) return;
      task.delayed = false;
      this.delayed = Math.max(0, this.delayed - 1);
      this.queue.push(task);
      this.pump();
    }, delayMs);
    timer.unref?.();
    this.timers.add(timer);
  }

  private pump(): void {
    while (!this.closed && this.active < this.concurrency && this.queue.length > 0) {
      const task = this.queue.shift()!;
      this.active += 1;
      task.attemptIndex += 1;
      task.attemptsRemaining -= 1;

      void this.handler(task.payload)
        .then(() => {
          this.completed += 1;
        })
        .catch(() => {
          if (task.attemptsRemaining > 0 && !this.closed) {
            const backoff = task.backoffMs * 2 ** Math.max(0, task.attemptIndex - 1);
            if (backoff > 0) {
              this.schedule(task, backoff);
            } else {
              this.queue.push(task);
            }
          } else {
            this.failed += 1;
          }
        })
        .finally(() => {
          this.active = Math.max(0, this.active - 1);
          if (!this.closed) this.pump();
        });
    }
  }

  counts(): QueueCounts {
    return {
      waiting: this.queue.length,
      active: this.active,
      completed: this.completed,
      failed: this.failed,
      delayed: this.delayed,
    };
  }

  close(): void {
    this.closed = true;
    for (const timer of this.timers) {
      clearTimeout(timer);
    }
    this.timers.clear();
    this.queue.length = 0;
    this.delayed = 0;
  }
}

export class AutomationQueueService {
  private readonly mode: 'redis' | 'memory';
  private readonly concurrency: number;
  private readonly onAutomationRun: (job: AutomationRunJob) => Promise<void>;
  private readonly onSessionSync: (job: SessionSyncJob) => Promise<void>;

  private redis?: Redis;
  private workerRedis?: Redis;
  private runsQueue?: Queue<AutomationRunJob>;
  private syncQueue?: Queue<SessionSyncJob>;
  private runsWorker?: Worker<AutomationRunJob>;
  private syncWorker?: Worker<SessionSyncJob>;

  private memoryRuns?: MemoryQueueRunner<AutomationRunJob>;
  private memorySync?: MemoryQueueRunner<SessionSyncJob>;

  constructor(options: AutomationQueueServiceOptions = {}) {
    const rawConcurrency = options.concurrency ?? Number(process.env.UTOMATOR_QUEUE_CONCURRENCY || 4);
    this.concurrency =
      Number.isInteger(rawConcurrency) && rawConcurrency > 0 ? rawConcurrency : 4;
    this.onAutomationRun = options.onAutomationRun ?? (async () => undefined);
    this.onSessionSync = options.onSessionSync ?? (async () => undefined);

    const redisUrl = options.redisUrl?.trim();
    if (redisUrl) {
      this.mode = 'redis';
      const redisOptions = resolveRedisConnectionOptions(redisUrl);
      this.redis = new Redis(redisUrl, redisOptions);
      this.workerRedis = new Redis(redisUrl, redisOptions);
      const defaultJobOptions = {
        attempts: 3,
        backoff: { type: 'exponential' as const, delay: 2000 },
        removeOnComplete: { count: 200 },
        removeOnFail: { count: 500 },
      };
      this.runsQueue = new Queue<AutomationRunJob>(AUTOMATION_RUNS_QUEUE, {
        connection: this.redis,
        defaultJobOptions,
      });
      this.syncQueue = new Queue<SessionSyncJob>(SESSION_SYNC_QUEUE, {
        connection: this.redis,
        defaultJobOptions,
      });
      this.runsWorker = new Worker<AutomationRunJob>(
        AUTOMATION_RUNS_QUEUE,
        async (job: Job<AutomationRunJob>) => {
          await this.onAutomationRun(job.data);
        },
        {
          connection: this.workerRedis,
          concurrency: this.concurrency,
          limiter: { max: 20, duration: 1000 },
        },
      );
      this.syncWorker = new Worker<SessionSyncJob>(
        SESSION_SYNC_QUEUE,
        async (job: Job<SessionSyncJob>) => {
          await this.onSessionSync(job.data);
        },
        {
          connection: this.workerRedis,
          concurrency: Math.max(2, this.concurrency),
        },
      );
    } else {
      this.mode = 'memory';
      this.memoryRuns = new MemoryQueueRunner<AutomationRunJob>(
        this.concurrency,
        this.onAutomationRun,
      );
      this.memorySync = new MemoryQueueRunner<SessionSyncJob>(
        Math.max(2, this.concurrency),
        this.onSessionSync,
      );
    }
  }

  async enqueueAutomationRun(payload: AutomationRunJob, options: EnqueueOptions = {}): Promise<void> {
    if (this.mode === 'redis' && this.runsQueue) {
      await this.runsQueue.add('run', payload, {
        attempts: options.attempts ?? 3,
        backoff: { type: 'exponential', delay: options.backoffMs ?? 2000 },
        ...(options.delayMs ? { delay: options.delayMs } : {}),
        ...(options.jobId ? { jobId: options.jobId } : {}),
      });
      return;
    }
    this.memoryRuns?.enqueue(payload, options);
  }

  async enqueueSessionSync(payload: SessionSyncJob, options: EnqueueOptions = {}): Promise<void> {
    if (this.mode === 'redis' && this.syncQueue) {
      await this.syncQueue.add('sync', payload, {
        attempts: options.attempts ?? 3,
        backoff: { type: 'exponential', delay: options.backoffMs ?? 2000 },
        ...(options.delayMs ? { delay: options.delayMs } : {}),
        ...(options.jobId ? { jobId: options.jobId } : {}),
      });
      return;
    }
    this.memorySync?.enqueue(payload, options);
  }

  async metrics(): Promise<QueueMetrics> {
    if (this.mode === 'redis' && this.runsQueue && this.syncQueue) {
      const readCounts = async (q: Queue): Promise<QueueCounts> => {
        const c = await q.getJobCounts('waiting', 'active', 'completed', 'failed', 'delayed');
        return {
          waiting: c.waiting ?? 0,
          active: c.active ?? 0,
          completed: c.completed ?? 0,
          failed: c.failed ?? 0,
          delayed: c.delayed ?? 0,
        };
      };
      try {
        const [automationRuns, sessionSync] = await Promise.all([
          readCounts(this.runsQueue),
          readCounts(this.syncQueue),
        ]);
        return {
          mode: 'redis',
          connected: this.redis?.status === 'ready',
          queues: { automationRuns, sessionSync },
        };
      } catch {
        return {
          mode: 'redis',
          connected: false,
          queues: {
            automationRuns: { waiting: 0, active: 0, completed: 0, failed: 0, delayed: 0 },
            sessionSync: { waiting: 0, active: 0, completed: 0, failed: 0, delayed: 0 },
          },
        };
      }
    }

    return {
      mode: 'memory',
      connected: true,
      queues: {
        automationRuns: this.memoryRuns?.counts() ?? {
          waiting: 0,
          active: 0,
          completed: 0,
          failed: 0,
          delayed: 0,
        },
        sessionSync: this.memorySync?.counts() ?? {
          waiting: 0,
          active: 0,
          completed: 0,
          failed: 0,
          delayed: 0,
        },
      },
    };
  }

  async close(): Promise<void> {
    this.memoryRuns?.close();
    this.memorySync?.close();
    await Promise.all([
      this.runsWorker?.close().catch(() => undefined),
      this.syncWorker?.close().catch(() => undefined),
    ]);
    await Promise.all([
      this.runsQueue?.close().catch(() => undefined),
      this.syncQueue?.close().catch(() => undefined),
    ]);
    await Promise.all([
      this.redis?.quit().catch(() => undefined),
      this.workerRedis?.quit().catch(() => undefined),
    ]);
  }
}
