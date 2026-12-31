import { createHash, randomBytes } from 'node:crypto';
import { createClient } from '@libsql/client';
import { betterAuth } from 'better-auth';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { drizzle as sqliteDrizzle } from 'drizzle-orm/libsql';
import { drizzle as postgresDrizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as pgSchema from '../db/schema-postgres.js';
import * as sqliteSchema from '../db/schema-sqlite.js';

export function googleOAuthConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.GOOGLE_CLIENT_ID?.trim() && env.GOOGLE_CLIENT_SECRET?.trim());
}

function resolveAuthSecret(env: NodeJS.ProcessEnv): string {
  const configured = env.BETTER_AUTH_SECRET?.trim();
  if (configured && configured.length >= 32) return configured;
  if (env.NODE_ENV === 'production' && env.UTOMATOR_INTERNAL_OWNER_ID) {
    throw new Error('BETTER_AUTH_SECRET (min 32 chars) is required in hosted production');
  }
  // Stable deterministic dev secret derived from workspace key or random fallback
  const seed = env.UTOMATOR_SESSION_ENCRYPTION_KEY?.trim() || 'utomator-dev-better-auth-secret-v1';
  return createHash('sha256').update(seed).digest('hex') || randomBytes(32).toString('hex');
}

export function createBetterAuth(env: NodeJS.ProcessEnv = process.env) {
  const pgUrl = env.DATABASE_URL?.trim();
  const sqliteUrl = env.DB_FILE_NAME?.trim() || 'file:local.db';
  const baseURL = env.BETTER_AUTH_URL?.trim() || 'http://localhost:3000';
  const googleReady = googleOAuthConfigured(env);

  let db: unknown;
  let provider: 'sqlite' | 'pg';
  let schema: Record<string, unknown>;
  let close: () => Promise<void>;

  if (pgUrl) {
    const sql = postgres(pgUrl, { max: 4 });
    db = postgresDrizzle({ client: sql });
    provider = 'pg';
    schema = {
      user: pgSchema.user,
      session: pgSchema.session,
      account: pgSchema.account,
      verification: pgSchema.verification,
    };
    close = async () => {
      await sql.end({ timeout: 5 });
    };
  } else {
    const client = createClient({ url: sqliteUrl });
    db = sqliteDrizzle({ client });
    provider = 'sqlite';
    schema = {
      user: sqliteSchema.user,
      session: sqliteSchema.session,
      account: sqliteSchema.account,
      verification: sqliteSchema.verification,
    };
    close = async () => {
      client.close();
    };
  }

  const auth = betterAuth({
    appName: 'Utomator',
    baseURL,
    basePath: '/api/auth',
    secret: resolveAuthSecret(env),
    database: drizzleAdapter(db as Parameters<typeof drizzleAdapter>[0], {
      provider,
      schema,
    }),
    trustedOrigins: [
      'http://127.0.0.1:3000',
      'http://localhost:3000',
      baseURL,
    ],
    emailAndPassword: {
      enabled: false,
    },
    // Allow cross-browser Google OAuth callbacks (e.g. embedded browser -> system Chrome -> PKCE handoff).
    // State + PKCE verifier remain validated server-side in the database `verification` table.
    account: {
      storeStateStrategy: 'database',
      skipStateCookieCheck: true,
    },
    ...(googleReady
      ? {
          socialProviders: {
            google: {
              clientId: env.GOOGLE_CLIENT_ID!.trim(),
              clientSecret: env.GOOGLE_CLIENT_SECRET!.trim(),
              accessType: 'offline',
              prompt: 'select_account consent',
            },
          },
        }
      : {}),
  });

  return { auth, close, googleConfigured: googleReady };
}

export type UtomatorAuth = ReturnType<typeof createBetterAuth>['auth'];
