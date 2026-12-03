import type { Redis } from 'ioredis';

/**
 * Distributed rate limiting with atomic Redis Lua scripts.
 *
 * Every algorithm runs entirely inside Redis, reads the clock with `TIME`
 * (so gateway instances with skewed clocks still agree), and checks and
 * updates state in a single atomic step: no race between "read count" and
 * "write count", no matter how many gateway replicas share the Redis.
 *
 * Keys use a `{tenant}` hash tag so a tenant's keys land in one Redis Cluster slot.
 *
 * Every script returns: { allowed (0|1), remaining, retryAfterMs, resetMs }.
 */

export type Algorithm = 'TOKEN_BUCKET' | 'SLIDING_WINDOW' | 'FIXED_WINDOW';

export interface LimitPolicy {
  algorithm: Algorithm;
  /** Requests allowed per window (refill amount per window for the token bucket). */
  limit: number;
  windowSeconds: number;
  /** Token bucket capacity: how much burst is tolerated. Defaults to `limit`. */
  burst?: number | null;
}

export interface LimitDecision {
  allowed: boolean;
  limit: number;
  remaining: number;
  /** ms until a request of this cost could succeed (0 when allowed). */
  retryAfterMs: number;
  /** ms until the limiter is fully reset (window rolls over / bucket refills). */
  resetMs: number;
}

const NOW_MS = `
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
`;

/** Token bucket: smooth refill at limit/window, bursts up to capacity. */
export const TOKEN_BUCKET_LUA = `
${NOW_MS}
local key = KEYS[1]
local capacity = tonumber(ARGV[1])
local refill_per_ms = tonumber(ARGV[2])
local cost = tonumber(ARGV[3])

local state = redis.call('HMGET', key, 'tokens', 'ts')
local tokens = tonumber(state[1])
local ts = tonumber(state[2])
if tokens == nil then
  tokens = capacity
  ts = now
end

local elapsed = math.max(0, now - ts)
tokens = math.min(capacity, tokens + elapsed * refill_per_ms)

local allowed = 0
local retry = 0
if cost <= tokens then
  tokens = tokens - cost
  allowed = 1
elseif cost > capacity then
  retry = -1
else
  retry = math.ceil((cost - tokens) / refill_per_ms)
end

redis.call('HSET', key, 'tokens', tostring(tokens), 'ts', now)
local full_in = math.ceil((capacity - tokens) / refill_per_ms)
redis.call('PEXPIRE', key, full_in + 1000)
return { allowed, math.floor(tokens), retry, full_in }
`;

/**
 * Sliding window log: exact. Stores one sorted-set member per unit of cost,
 * scored by arrival time, and evicts members older than the window.
 */
export const SLIDING_WINDOW_LUA = `
${NOW_MS}
local key = KEYS[1]
local limit = tonumber(ARGV[1])
local window = tonumber(ARGV[2])
local cost = tonumber(ARGV[3])
local id = ARGV[4]

redis.call('ZREMRANGEBYSCORE', key, '-inf', now - window)
local count = redis.call('ZCARD', key)

if cost > limit then
  return { 0, math.max(0, limit - count), -1, window }
end

if count + cost <= limit then
  for i = 1, cost do
    redis.call('ZADD', key, now, id .. ':' .. i)
  end
  redis.call('PEXPIRE', key, window)
  local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
  local reset = tonumber(oldest[2]) + window - now
  return { 1, limit - count - cost, 0, reset }
end

-- Denied: wait until enough of the oldest entries expire to make room for 'cost'.
local need = count + cost - limit
local nth = redis.call('ZRANGE', key, need - 1, need - 1, 'WITHSCORES')
local retry = math.max(1, tonumber(nth[2]) + window - now)
local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
local reset = tonumber(oldest[2]) + window - now
return { 0, math.max(0, limit - count), retry, reset }
`;

/** Fixed window counter: cheapest; allows up to 2x burst at window edges. */
export const FIXED_WINDOW_LUA = `
${NOW_MS}
local limit = tonumber(ARGV[1])
local window = tonumber(ARGV[2])
local cost = tonumber(ARGV[3])
local bucket = math.floor(now / window)
local key = KEYS[1] .. ':' .. bucket
local reset = (bucket + 1) * window - now

local current = tonumber(redis.call('GET', key) or '0')
if current + cost > limit then
  local retry = reset
  if cost > limit then retry = -1 end
  return { 0, math.max(0, limit - current), retry, reset }
end
current = redis.call('INCRBY', key, cost)
if current == cost then
  redis.call('PEXPIRE', key, window + 1000)
end
return { 1, limit - current, 0, reset }
`;

type LimiterRedis = Redis & {
  rlTokenBucket(key: string, capacity: number, refillPerMs: number, cost: number): Promise<number[]>;
  rlSlidingWindow(key: string, limit: number, windowMs: number, cost: number, id: string): Promise<number[]>;
  rlFixedWindow(key: string, limit: number, windowMs: number, cost: number): Promise<number[]>;
};

/** Registers the scripts once per connection; ioredis then uses EVALSHA with EVAL fallback. */
function withScripts(redis: Redis): LimiterRedis {
  const r = redis as LimiterRedis;
  if (typeof r.rlTokenBucket !== 'function') {
    redis.defineCommand('rlTokenBucket', { numberOfKeys: 1, lua: TOKEN_BUCKET_LUA });
    redis.defineCommand('rlSlidingWindow', { numberOfKeys: 1, lua: SLIDING_WINDOW_LUA });
    redis.defineCommand('rlFixedWindow', { numberOfKeys: 1, lua: FIXED_WINDOW_LUA });
  }
  return r;
}

let seq = 0;
function uniqueId(): string {
  seq = (seq + 1) % Number.MAX_SAFE_INTEGER;
  return `${process.pid}-${Date.now().toString(36)}-${seq.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export class RateLimiter {
  private readonly redis: LimiterRedis;

  constructor(
    redis: Redis,
    private readonly prefix = 'rl',
  ) {
    this.redis = withScripts(redis);
  }

  /** Builds a cluster-friendly key: all of a subject's limiter state shares one hash slot. */
  key(subject: string, algorithm: Algorithm): string {
    return `${this.prefix}:{${subject}}:${algorithm.toLowerCase()}`;
  }

  async consume(subject: string, policy: LimitPolicy, cost = 1): Promise<LimitDecision> {
    if (!Number.isInteger(cost) || cost < 1) throw new Error('cost must be a positive integer');
    const windowMs = policy.windowSeconds * 1000;
    const key = this.key(subject, policy.algorithm);
    let raw: number[];
    let limit = policy.limit;
    switch (policy.algorithm) {
      case 'TOKEN_BUCKET': {
        const capacity = policy.burst ?? policy.limit;
        limit = capacity;
        raw = await this.redis.rlTokenBucket(key, capacity, policy.limit / windowMs, cost);
        break;
      }
      case 'SLIDING_WINDOW':
        raw = await this.redis.rlSlidingWindow(key, policy.limit, windowMs, cost, uniqueId());
        break;
      case 'FIXED_WINDOW':
        raw = await this.redis.rlFixedWindow(key, policy.limit, windowMs, cost);
        break;
    }
    const [allowed, remaining, retry, reset] = raw.map(Number) as [number, number, number, number];
    return {
      allowed: allowed === 1,
      limit,
      remaining: Math.max(0, remaining),
      // -1 means the request can never fit (cost exceeds the whole limit).
      retryAfterMs: retry < 0 ? windowMs : retry,
      resetMs: Math.max(0, reset),
    };
  }

  /** Clears all limiter state for a subject (e.g. after an operator resets a tenant). */
  async reset(subject: string): Promise<void> {
    const keys = await this.redis.keys(`${this.prefix}:{${subject}}:*`);
    if (keys.length) await this.redis.del(...keys);
  }
}
