import type { Redis } from 'ioredis';

/**
 * Real-time traffic metrics stored in Redis so every gateway replica contributes to the
 * same numbers. One hash per second (`gk:m:<epochSec>`) holds global and per-tenant
 * counters; a capped list keeps the latest requests for the live feed.
 */
export type Outcome = 'allowed' | 'throttled' | 'rejected' | 'error';

export interface RequestRecord {
  id: string;
  time: string;
  method: string;
  path: string;
  status: number;
  outcome: Outcome;
  latencyMs: number;
  tenantId?: string;
  tenantName?: string;
  routeName?: string;
  remaining?: number;
}

export interface SeriesPoint {
  t: number;
  allowed: number;
  throttled: number;
  rejected: number;
  error: number;
  avgLatencyMs: number | null;
}

const PREFIX = 'gk:m:';
const RECENT = 'gk:recent';
const RETENTION_SECONDS = 2 * 60 * 60;
const RECENT_LIMIT = 100;

export class Metrics {
  constructor(private readonly redis: Redis) {}

  async record(r: RequestRecord): Promise<void> {
    const sec = Math.floor(Date.now() / 1000);
    const key = `${PREFIX}${sec}`;
    const p = this.redis.multi();
    p.hincrby(key, r.outcome, 1);
    if (r.outcome === 'allowed' || r.outcome === 'error') {
      p.hincrby(key, 'lat_sum', Math.round(r.latencyMs));
      p.hincrby(key, 'lat_n', 1);
    }
    if (r.tenantId) p.hincrby(key, `t:${r.tenantId}:${r.outcome}`, 1);
    p.expire(key, RETENTION_SECONDS);
    p.lpush(RECENT, JSON.stringify(r));
    p.ltrim(RECENT, 0, RECENT_LIMIT - 1);
    await p.exec();
  }

  /** Per-second series for the last `seconds` seconds, oldest first. */
  async series(seconds: number, tenantId?: string): Promise<SeriesPoint[]> {
    const now = Math.floor(Date.now() / 1000);
    const p = this.redis.pipeline();
    for (let s = now - seconds + 1; s <= now; s++) p.hgetall(`${PREFIX}${s}`);
    const results = (await p.exec()) ?? [];
    return results.map(([, raw], i) => {
      const h = (raw ?? {}) as Record<string, string>;
      const get = (f: string) => Number(h[tenantId ? `t:${tenantId}:${f}` : f] ?? 0);
      const n = Number(h.lat_n ?? 0);
      return {
        t: (now - seconds + 1 + i) * 1000,
        allowed: get('allowed'),
        throttled: get('throttled'),
        rejected: get('rejected'),
        error: get('error'),
        avgLatencyMs: !tenantId && n > 0 ? Math.round(Number(h.lat_sum ?? 0) / n) : null,
      };
    });
  }

  /** Allowed/throttled totals per tenant over the last `seconds` seconds. */
  async tenantTotals(seconds: number): Promise<Map<string, { allowed: number; throttled: number }>> {
    const now = Math.floor(Date.now() / 1000);
    const p = this.redis.pipeline();
    for (let s = now - seconds + 1; s <= now; s++) p.hgetall(`${PREFIX}${s}`);
    const totals = new Map<string, { allowed: number; throttled: number }>();
    for (const [, raw] of (await p.exec()) ?? []) {
      for (const [field, value] of Object.entries((raw ?? {}) as Record<string, string>)) {
        const m = field.match(/^t:(.+):(allowed|throttled)$/);
        if (!m) continue;
        const entry = totals.get(m[1]!) ?? { allowed: 0, throttled: 0 };
        entry[m[2] as 'allowed' | 'throttled'] += Number(value);
        totals.set(m[1]!, entry);
      }
    }
    return totals;
  }

  async recent(limit = 50): Promise<RequestRecord[]> {
    const rows = await this.redis.lrange(RECENT, 0, limit - 1);
    return rows.map((r) => JSON.parse(r) as RequestRecord);
  }
}
