/**
 * Seeds a demo gateway: operators for every role, three plans (one per algorithm),
 * four tenants, API keys and routes to the demo upstream.
 *
 *   SEED_PASSWORD=... npm run seed
 *
 * Demo API keys are printed once; only their hashes are stored.
 */
import bcrypt from 'bcryptjs';
import { sql } from 'drizzle-orm';
import { Redis } from 'ioredis';
import { createDb } from '../db/client.js';
import { runMigrations } from '../db/migrate.js';
import { apiKeys, plans, routes, tenants, users } from '../db/schema.js';
import { generateApiKey } from '../lib/api-key.js';

const databaseUrl = process.env.DATABASE_URL;
const password = process.env.SEED_PASSWORD;
const upstream = (process.env.UPSTREAM_URL ?? 'http://localhost:9000').replace(/\/$/, '');
if (!databaseUrl || !password) {
  console.error('DATABASE_URL and SEED_PASSWORD are required');
  process.exit(1);
}

async function main() {
  await runMigrations(databaseUrl!);
  const { db, pool } = createDb(databaseUrl!);
  await db.execute(sql`TRUNCATE api_keys, tenants, plans, routes, users RESTART IDENTITY CASCADE`);

  const passwordHash = await bcrypt.hash(password!, 12);
  await db.insert(users).values([
    { email: 'admin@gatekeeper.dev', name: 'Ada Admin', role: 'ADMIN', passwordHash },
    { email: 'ops@gatekeeper.dev', name: 'Omar Operator', role: 'OPERATOR', passwordHash },
    { email: 'viewer@gatekeeper.dev', name: 'Vera Viewer', role: 'VIEWER', passwordHash },
  ]);

  const [free, pro, enterprise] = await db
    .insert(plans)
    .values([
      { name: 'Free', algorithm: 'FIXED_WINDOW', limit: 20, windowSeconds: 60 },
      { name: 'Pro', algorithm: 'SLIDING_WINDOW', limit: 300, windowSeconds: 60 },
      { name: 'Enterprise', algorithm: 'TOKEN_BUCKET', limit: 3000, windowSeconds: 60, burst: 500 },
    ])
    .returning();

  const tenantRows = await db
    .insert(tenants)
    .values([
      { name: 'Acme Corp', slug: 'acme', planId: pro!.id },
      { name: 'Globex', slug: 'globex', planId: free!.id },
      { name: 'Initech', slug: 'initech', planId: enterprise!.id },
      { name: 'Umbrella Labs', slug: 'umbrella', planId: free!.id, status: 'SUSPENDED' },
    ])
    .returning();

  const printed: string[] = [];
  for (const t of tenantRows) {
    for (const name of ['Production', 'Staging']) {
      const { key, prefix, hash } = generateApiKey();
      await db.insert(apiKeys).values({ tenantId: t.id, name, prefix, hash });
      if (name === 'Production') printed.push(`  ${t.name.padEnd(14)} ${key}`);
    }
  }

  await db.insert(routes).values([
    { name: 'Orders service', pathPrefix: '/v1/orders', upstreamUrl: `${upstream}/orders`, stripPrefix: true },
    { name: 'Users service', pathPrefix: '/v1/users', upstreamUrl: `${upstream}/users`, stripPrefix: true },
    { name: 'Inventory (expensive)', pathPrefix: '/v1/inventory', upstreamUrl: `${upstream}/inventory`, stripPrefix: true, cost: 5 },
    { name: 'Slow report', pathPrefix: '/v1/reports', upstreamUrl: `${upstream}/slow`, stripPrefix: true, timeoutMs: 1500 },
  ]);

  // Plans changed: clear any limiter state left from a previous run.
  if (process.env.REDIS_URL) {
    const redis = new Redis(process.env.REDIS_URL);
    const stale = await redis.keys('rl:*');
    if (stale.length) await redis.del(...stale);
    await redis.publish('gk:config:invalidate', 'seed');
    await redis.quit();
  }

  console.log('Seeded 3 operators, 3 plans, 4 tenants, 8 API keys and 4 routes.');
  console.log(`Sign in as admin@gatekeeper.dev, ops@gatekeeper.dev or viewer@gatekeeper.dev with SEED_PASSWORD.`);
  console.log('Demo production keys (shown once — copy them now):');
  console.log(printed.join('\n'));
  await pool.end();
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
