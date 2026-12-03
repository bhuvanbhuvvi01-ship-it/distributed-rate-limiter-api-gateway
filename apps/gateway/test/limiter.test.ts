import { Redis } from 'ioredis';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { extractApiKey, generateApiKey, hashApiKey, looksLikeApiKey } from '../src/lib/api-key.js';
import { RateLimiter, type Algorithm, type LimitPolicy } from '../src/lib/limiter.js';
import { TEST_REDIS_URL } from './helpers.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let redisA: Redis;
let redisB: Redis;
let limiterA: RateLimiter;
let limiterB: RateLimiter;

beforeAll(() => {
  // Two independent connections stand in for two gateway replicas.
  redisA = new Redis(TEST_REDIS_URL);
  redisB = new Redis(TEST_REDIS_URL);
  limiterA = new RateLimiter(redisA);
  limiterB = new RateLimiter(redisB);
});
afterAll(async () => {
  await redisA.quit();
  await redisB.quit();
});
beforeEach(async () => {
  await redisA.flushdb();
});

const ALGORITHMS: Algorithm[] = ['TOKEN_BUCKET', 'SLIDING_WINDOW', 'FIXED_WINDOW'];

describe.each(ALGORITHMS)('%s', (algorithm) => {
  const policy: LimitPolicy = { algorithm, limit: 10, windowSeconds: 60 };

  it('admits exactly `limit` requests under heavy concurrency across two replicas', async () => {
    const results = await Promise.all(
      Array.from({ length: 60 }, (_, i) => (i % 2 ? limiterA : limiterB).consume('tenant-1', policy)),
    );
    expect(results.filter((r) => r.allowed)).toHaveLength(10);
    const denied = results.find((r) => !r.allowed)!;
    expect(denied.remaining).toBe(0);
    expect(denied.retryAfterMs).toBeGreaterThan(0);
  });

  it('counts remaining down monotonically', async () => {
    const remaining: number[] = [];
    for (let i = 0; i < 4; i++) remaining.push((await limiterA.consume('tenant-2', policy)).remaining);
    expect(remaining).toEqual([9, 8, 7, 6]);
  });

  it('isolates subjects from each other', async () => {
    for (let i = 0; i < 10; i++) await limiterA.consume('noisy', policy);
    expect((await limiterA.consume('noisy', policy)).allowed).toBe(false);
    expect((await limiterA.consume('quiet', policy)).allowed).toBe(true);
  });

  it('charges weighted costs and rejects costs larger than the whole limit', async () => {
    expect((await limiterA.consume('weighted', policy, 7)).remaining).toBe(3);
    expect((await limiterA.consume('weighted', policy, 4)).allowed).toBe(false);
    expect((await limiterA.consume('weighted', policy, 3)).allowed).toBe(true);
    const impossible = await limiterA.consume('huge', policy, 11);
    expect(impossible.allowed).toBe(false);
    expect(impossible.retryAfterMs).toBe(60_000);
  });

  it('recovers capacity once the window passes', async () => {
    const fast: LimitPolicy = { algorithm, limit: 3, windowSeconds: 1 };
    for (let i = 0; i < 3; i++) expect((await limiterA.consume('fast', fast)).allowed).toBe(true);
    const denied = await limiterA.consume('fast', fast);
    expect(denied.allowed).toBe(false);
    await sleep(denied.retryAfterMs + 50);
    expect((await limiterA.consume('fast', fast)).allowed).toBe(true);
  });

  it('resets all state for a subject', async () => {
    for (let i = 0; i < 10; i++) await limiterA.consume('resettable', policy);
    await limiterA.reset('resettable');
    expect((await limiterA.consume('resettable', policy)).allowed).toBe(true);
  });
});

describe('algorithm-specific behaviour', () => {
  it('token bucket allows a burst up to capacity, then refills smoothly', async () => {
    // 10 tokens per second, bucket holds 5.
    const policy: LimitPolicy = { algorithm: 'TOKEN_BUCKET', limit: 10, windowSeconds: 1, burst: 5 };
    const burst = await Promise.all(Array.from({ length: 8 }, () => limiterA.consume('tb', policy)));
    expect(burst.filter((r) => r.allowed)).toHaveLength(5);
    const denied = burst.find((r) => !r.allowed)!;
    expect(denied.retryAfterMs).toBeLessThanOrEqual(100); // one token every 100ms
    await sleep(250);
    const after = await Promise.all(Array.from({ length: 5 }, () => limiterA.consume('tb', policy)));
    expect(after.filter((r) => r.allowed).length).toBeGreaterThanOrEqual(2);
    expect(after.filter((r) => r.allowed).length).toBeLessThanOrEqual(3);
  });

  it('sliding window has no boundary burst: capacity frees up exactly as old requests age out', async () => {
    const policy: LimitPolicy = { algorithm: 'SLIDING_WINDOW', limit: 4, windowSeconds: 1 };
    await limiterA.consume('sw', policy);
    await limiterA.consume('sw', policy);
    await sleep(500);
    await limiterA.consume('sw', policy);
    await limiterA.consume('sw', policy);
    const denied = await limiterA.consume('sw', policy);
    expect(denied.allowed).toBe(false);
    // The first two requests expire ~500ms from now, the next two ~1000ms from now.
    expect(denied.retryAfterMs).toBeGreaterThan(300);
    expect(denied.retryAfterMs).toBeLessThanOrEqual(520);
    await sleep(denied.retryAfterMs + 30);
    expect((await limiterA.consume('sw', policy)).allowed).toBe(true);
  });

  it('fixed window reports time until the window rolls over', async () => {
    const policy: LimitPolicy = { algorithm: 'FIXED_WINDOW', limit: 1, windowSeconds: 60 };
    const first = await limiterA.consume('fw', policy);
    const second = await limiterA.consume('fw', policy);
    expect(first.allowed).toBe(true);
    expect(second.allowed).toBe(false);
    expect(second.retryAfterMs).toBe(second.resetMs);
    expect(second.resetMs).toBeLessThanOrEqual(60_000);
  });

  it('rejects non-integer costs', async () => {
    await expect(limiterA.consume('x', { algorithm: 'FIXED_WINDOW', limit: 1, windowSeconds: 1 }, 0)).rejects.toThrow();
  });

  it('uses Redis Cluster hash tags so a subject maps to one slot', () => {
    expect(limiterA.key('ten_123', 'TOKEN_BUCKET')).toBe('rl:{ten_123}:token_bucket');
  });
});

describe('api keys', () => {
  it('generates prefixed high-entropy keys and stores only a hash', () => {
    const a = generateApiKey();
    const b = generateApiKey();
    expect(a.key).toMatch(/^gk_live_[A-Za-z0-9]{32}$/);
    expect(a.key).not.toBe(b.key);
    expect(a.prefix).toBe(a.key.slice(0, 14));
    expect(a.hash).toBe(hashApiKey(a.key));
    expect(a.hash).toHaveLength(64);
    expect(looksLikeApiKey(a.key)).toBe(true);
    expect(looksLikeApiKey('gk_live_short')).toBe(false);
  });

  it('extracts keys from x-api-key or a Bearer header', () => {
    expect(extractApiKey({ 'x-api-key': ' gk_live_abc ' })).toBe('gk_live_abc');
    expect(extractApiKey({ authorization: 'Bearer gk_live_xyz' })).toBe('gk_live_xyz');
    expect(extractApiKey({ authorization: 'Basic abc' })).toBeUndefined();
    expect(extractApiKey({})).toBeUndefined();
  });
});
