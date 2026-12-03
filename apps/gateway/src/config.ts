import { z } from 'zod';

const bool = z.enum(['true', 'false', '1', '0']).transform((v) => v === 'true' || v === '1');

const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  DATABASE_URL: z.string().url(),
  REDIS_URL: z.string().url(),
  JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 characters'),
  PORT: z.coerce.number().int().positive().default(8080),
  CORS_ORIGINS: z.string().default('http://localhost:5173'),
  /** Rate limit applied to the admin API itself, per client IP. */
  ADMIN_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().positive().default(600),
  /** How long resolved API keys/routes are cached in-process (invalidated via Redis pub/sub). */
  CONFIG_CACHE_TTL_MS: z.coerce.number().int().min(0).max(300_000).default(30_000),
  /** If Redis is unreachable: true = let traffic through, false = reject with 503. */
  FAIL_OPEN: bool.default(true),
  /** Allow routes pointing at private/loopback networks (needed for docker-compose demos). */
  ALLOW_PRIVATE_UPSTREAMS: bool.default(false),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
});

export type Config = z.infer<typeof EnvSchema>;

let cached: Config | undefined;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  if (cached && env === process.env) return cached;
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    const details = parsed.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid environment configuration:\n${details}`);
  }
  if (env === process.env) cached = parsed.data;
  return parsed.data;
}
