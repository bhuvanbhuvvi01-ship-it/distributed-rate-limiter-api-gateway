import { and, eq, isNull } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import type { Database } from '../db/client.js';
import { apiKeys, plans, routes, tenants, type Plan, type Route, type Tenant } from '../db/schema.js';
import { hashApiKey } from '../lib/api-key.js';

export const INVALIDATION_CHANNEL = 'gk:config:invalidate';

export interface ResolvedKey {
  keyId: string;
  tenant: Pick<Tenant, 'id' | 'name' | 'slug' | 'status'>;
  plan: Pick<Plan, 'id' | 'name' | 'algorithm' | 'limit' | 'windowSeconds' | 'burst'>;
  expiresAt: Date | null;
}

interface Entry<T> {
  value: T;
  expires: number;
}

/**
 * Hot-path configuration cache. Every gateway instance keeps resolved API keys and the
 * route table in memory, so the data plane does no database round trip per request.
 * Admin writes publish on a Redis channel; every instance drops its cache immediately,
 * and a short TTL bounds staleness even if a message is missed.
 */
export class ConfigCache {
  private keys = new Map<string, Entry<ResolvedKey | null>>();
  private routeTable: Entry<Route[]> | undefined;
  private subscriber: Redis | undefined;

  constructor(
    private readonly db: Database,
    private readonly ttlMs: number,
  ) {}

  /** Subscribes to invalidation broadcasts using a dedicated connection. */
  async listen(redis: Redis): Promise<void> {
    // Subscriber connections must queue commands until connected and retry forever.
    this.subscriber = redis.duplicate({ enableOfflineQueue: true, maxRetriesPerRequest: null });
    this.subscriber.on('error', () => undefined);
    this.subscriber.on('message', () => this.clear());
    await this.subscriber.subscribe(INVALIDATION_CHANNEL);
  }

  async close(): Promise<void> {
    await this.subscriber?.quit().catch(() => undefined);
  }

  clear(): void {
    this.keys.clear();
    this.routeTable = undefined;
  }

  async resolveKey(plaintext: string): Promise<ResolvedKey | null> {
    const hash = hashApiKey(plaintext);
    const hit = this.keys.get(hash);
    if (hit && hit.expires > Date.now()) return hit.value;

    const [row] = await this.db
      .select({
        keyId: apiKeys.id,
        expiresAt: apiKeys.expiresAt,
        tenant: { id: tenants.id, name: tenants.name, slug: tenants.slug, status: tenants.status },
        plan: {
          id: plans.id,
          name: plans.name,
          algorithm: plans.algorithm,
          limit: plans.limit,
          windowSeconds: plans.windowSeconds,
          burst: plans.burst,
        },
      })
      .from(apiKeys)
      .innerJoin(tenants, eq(apiKeys.tenantId, tenants.id))
      .innerJoin(plans, eq(tenants.planId, plans.id))
      .where(and(eq(apiKeys.hash, hash), isNull(apiKeys.revokedAt)));

    const value = row ?? null;
    this.keys.set(hash, { value, expires: Date.now() + this.ttlMs });
    if (this.keys.size > 10_000) this.keys.delete(this.keys.keys().next().value as string);
    return value;
  }

  async routeTableSnapshot(): Promise<Route[]> {
    if (this.routeTable && this.routeTable.expires > Date.now()) return this.routeTable.value;
    const rows = await this.db.select().from(routes).where(eq(routes.isActive, true));
    // Longest prefix first so /orders/admin beats /orders.
    rows.sort((a, b) => b.pathPrefix.length - a.pathPrefix.length);
    this.routeTable = { value: rows, expires: Date.now() + this.ttlMs };
    return rows;
  }

  async matchRoute(path: string): Promise<Route | undefined> {
    const table = await this.routeTableSnapshot();
    return table.find((r) => path === r.pathPrefix || path.startsWith(r.pathPrefix.endsWith('/') ? r.pathPrefix : `${r.pathPrefix}/`));
  }
}

/** Tells every gateway instance (including this one) to drop cached config. */
export async function publishInvalidation(redis: Redis, cache?: ConfigCache): Promise<void> {
  cache?.clear();
  await redis.publish(INVALIDATION_CHANNEL, String(Date.now()));
}
