import 'dotenv/config';
import { spawnSync } from 'node:child_process';

// Local-only SQLite schema synchronization. Shared PostgreSQL migrations are deliberate.
if (process.env.DATABASE_URL?.trim()) {
  process.exit(0);
}

const result = spawnSync('pnpm exec drizzle-kit push', {
  stdio: 'inherit',
  env: process.env,
  shell: true,
});

if (result.error) {
  console.error('SQLite schema setup failed:', result.error.message);
  process.exit(1);
}

if (result.status !== 0) {
  console.error('SQLite schema setup failed. Run pnpm --filter @utomator/backend db:push.');
  process.exit(result.status ?? 1);
}
