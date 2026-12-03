import { createHash, randomBytes } from 'node:crypto';

const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
export const KEY_PREFIX = 'gk_live_';
const PREFIX_DISPLAY_LENGTH = KEY_PREFIX.length + 6;

/** 32 base62 chars ≈ 190 bits of entropy. */
export function generateApiKey(): { key: string; prefix: string; hash: string } {
  const bytes = randomBytes(32);
  let body = '';
  for (const b of bytes) body += BASE62[b % 62];
  const key = `${KEY_PREFIX}${body}`;
  return { key, prefix: key.slice(0, PREFIX_DISPLAY_LENGTH), hash: hashApiKey(key) };
}

/**
 * Keys are high-entropy random strings, so a fast hash is sufficient (no brute-force
 * risk) and keeps per-request lookup cheap. Only the hash is ever stored.
 */
export function hashApiKey(key: string): string {
  return createHash('sha256').update(key, 'utf8').digest('hex');
}

export function looksLikeApiKey(value: string): boolean {
  return value.startsWith(KEY_PREFIX) && value.length === KEY_PREFIX.length + 32 && /^[A-Za-z0-9_]+$/.test(value);
}

/** Extracts a key from `x-api-key` or `Authorization: Bearer <key>`. */
export function extractApiKey(headers: Record<string, string | string[] | undefined>): string | undefined {
  const header = headers['x-api-key'];
  const direct = Array.isArray(header) ? header[0] : header;
  if (direct) return direct.trim();
  const auth = headers.authorization;
  const value = Array.isArray(auth) ? auth[0] : auth;
  const match = value?.match(/^Bearer\s+(\S+)$/i);
  return match?.[1];
}
