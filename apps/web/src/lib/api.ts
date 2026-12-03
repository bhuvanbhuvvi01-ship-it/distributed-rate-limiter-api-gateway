export type Role = 'ADMIN' | 'OPERATOR' | 'VIEWER';
export type Algorithm = 'TOKEN_BUCKET' | 'SLIDING_WINDOW' | 'FIXED_WINDOW';
export type Outcome = 'allowed' | 'throttled' | 'rejected' | 'error';

export interface User {
  id: string;
  email: string;
  name: string;
  role: Role;
  createdAt: string;
}

export interface Plan {
  id: string;
  name: string;
  algorithm: Algorithm;
  limit: number;
  windowSeconds: number;
  burst: number | null;
  tenantCount?: number;
}

export interface TenantSummary {
  id: string;
  name: string;
  slug: string;
  status: 'ACTIVE' | 'SUSPENDED';
  createdAt: string;
  plan: Pick<Plan, 'id' | 'name' | 'algorithm' | 'limit' | 'windowSeconds'>;
  activeKeys: number;
  lastMinute: { allowed: number; throttled: number };
}

export interface ApiKeyInfo {
  id: string;
  name: string;
  prefix: string;
  lastUsedAt: string | null;
  expiresAt: string | null;
  revokedAt: string | null;
  createdAt: string;
}

export interface SeriesPoint {
  t: number;
  allowed: number;
  throttled: number;
  rejected: number;
  error: number;
  avgLatencyMs: number | null;
}

export interface TenantDetail {
  tenant: { id: string; name: string; slug: string; status: 'ACTIVE' | 'SUSPENDED'; createdAt: string; plan: Plan };
  keys: ApiKeyInfo[];
  series: SeriesPoint[];
}

export interface GatewayRoute {
  id: string;
  name: string;
  pathPrefix: string;
  upstreamUrl: string;
  stripPrefix: boolean;
  cost: number;
  timeoutMs: number;
  isActive: boolean;
}

export interface RequestRecord {
  id: string;
  time: string;
  method: string;
  path: string;
  status: number;
  outcome: Outcome;
  latencyMs: number;
  tenantName?: string;
  routeName?: string;
  remaining?: number;
}

export interface Overview {
  totals: {
    requestsLastMinute: number;
    allowed: number;
    throttled: number;
    rejected: number;
    errors: number;
    throttleRate: number;
    currentRps: number;
    avgLatencyMs: number | null;
  };
  series: SeriesPoint[];
  topTenants: { id: string; name: string; allowed: number; throttled: number }[];
  recent: RequestRecord[];
}

export interface SimulationResult {
  requests: number;
  durationMs: number;
  allowed: number;
  throttled: number;
  firstThrottledRequest: number | null;
  statuses: Record<string, number>;
}

/** Dispatched on window when a call reports a missing or expired session. */
export const UNAUTHORIZED_EVENT = 'gk:unauthorized';

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public details?: { path: string; message: string }[],
  ) {
    super(message);
  }
}

/** Fetch wrapper for the admin API. The session rides in an httpOnly cookie on the same origin. */
export async function api<T>(path: string, init: RequestInit & { json?: unknown } = {}): Promise<T> {
  const { json, ...rest } = init;
  const res = await fetch(`/admin/api${path}`, {
    ...rest,
    credentials: 'same-origin',
    headers: { ...(json !== undefined ? { 'content-type': 'application/json' } : {}), ...rest.headers },
    body: json !== undefined ? JSON.stringify(json) : rest.body,
  });
  if (res.status === 204) return undefined as T;
  const data = (await res.json().catch(() => ({}))) as {
    error?: { code: string; message: string; details?: { path: string; message: string }[] };
  };
  if (!res.ok) {
    const err = data.error ?? { code: 'HTTP_ERROR', message: `Request failed (${res.status})` };
    const detail = err.details?.[0];
    const message = detail ? `${detail.path ? `${detail.path}: ` : ''}${detail.message}` : err.message;
    if (res.status === 401 && typeof window !== 'undefined' && !path.startsWith('/auth/')) {
      window.dispatchEvent(new Event(UNAUTHORIZED_EVENT));
    }
    throw new ApiError(res.status, err.code, message, err.details);
  }
  return data as T;
}
