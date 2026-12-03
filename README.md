# Gatekeeper: Distributed Rate Limiter & API Gateway

**A multi-tenant API gateway that enforces exact rate limits across any number of replicas.** Tenants call your APIs with keys you issue. Gatekeeper authenticates every request, charges it against the tenant's plan using atomic Redis Lua scripts (token bucket, sliding window or fixed window), proxies allowed traffic to the right upstream, and streams it all to a live dashboard.

![CI](https://github.com/bhuvanbhuvvi01-ship-it/distributed-rate-limiter-api-gateway/actions/workflows/ci.yml/badge.svg)
![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178C6?logo=typescript&logoColor=white)
![Node.js](https://img.shields.io/badge/Node.js-22-339933?logo=nodedotjs&logoColor=white)
![Fastify](https://img.shields.io/badge/Fastify-5-000000?logo=fastify&logoColor=white)
![Redis](https://img.shields.io/badge/Redis-7_·_Lua-DC382D?logo=redis&logoColor=white)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-16-4169E1?logo=postgresql&logoColor=white)
![React](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=black)
![Vite](https://img.shields.io/badge/Vite-8-646CFF?logo=vite&logoColor=white)
![Tailwind CSS](https://img.shields.io/badge/Tailwind_CSS-4-06B6D4?logo=tailwindcss&logoColor=white)
![Docker](https://img.shields.io/badge/Docker-Compose-2496ED?logo=docker&logoColor=white)
![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)

![Live traffic dashboard](docs/screenshots/overview.png)

---

## Why it exists

A rate limiter that lives in one process's memory stops being correct when you run a second replica: each instance counts separately, so a "100 requests/minute" plan quietly becomes 300 with three pods. Gatekeeper keeps all limiter state in Redis and does the check-and-update **inside one Lua script**, so the limit holds exactly no matter how many gateway instances share the traffic. That property is covered by a test that hammers two independent connections concurrently.

| Concern | How Gatekeeper handles it |
| --- | --- |
| Limits drift with more replicas | All state is in Redis, and each decision is one atomic `EVALSHA`. There is no read-then-write race. |
| Clock skew between pods | Scripts read time with Redis `TIME`, so every replica agrees on "now" |
| Different traffic shapes | Per-plan choice of **token bucket** (bursty), **sliding window log** (exact) or **fixed window** (cheapest) |
| Expensive endpoints | Routes have a **cost**, so `/v1/inventory` can consume 5 units per call |
| Leaked keys | Keys are stored as SHA-256 hashes and shown once. Revocation takes effect immediately on every replica through Redis pub/sub cache invalidation. |
| Redis outage | Configurable **fail-open** (serve traffic, flagged `x-ratelimit-degraded`) or **fail-closed** (`503`) |
| Clients need to back off | IETF `RateLimit-Limit/Remaining/Reset/Policy` headers plus `Retry-After` on every `429` |
| Redis Cluster | Keys use `{tenant}` hash tags, so a tenant's limiter state lives in one slot |

## Features

- **Data plane (proxy):**
  - API-key authentication via `x-api-key` or `Authorization: Bearer`.
  - Per-tenant limits shared across all of that tenant's keys.
  - Longest-prefix routing with optional prefix stripping, and per-route timeouts and costs.
  - Hop-by-hop, credential and cookie headers are stripped. `x-request-id`, `x-forwarded-*` and `x-gateway-tenant` are added.
  - Clean `401`, `403`, `404`, `429`, `502` and `504` error contracts.
- **Rate-limit engine:** three Lua algorithms with weighted costs. Each decision returns allowed, remaining, retry-after and reset times.
- **Control plane (`/admin/api`):**
  - Manage plans, tenants (activate or suspend, change plan, reset counters), API keys (issue, expire, revoke) and routes.
  - Operator accounts with RBAC (`ADMIN`, `OPERATOR`, `VIEWER`).
  - Zod validation on every input.
  - Rate-limited by the gateway's own limiter: per IP on the admin API, with brute-force protection on sign-in.
- **Live observability:**
  - Per-second counters in Redis, aggregated across replicas.
  - A Server-Sent Events stream drives the dashboard with no polling.
  - Top tenants, a live request feed, and five-minute per-tenant traffic charts.
- **Traffic simulator:** fire up to 500 requests through the real pipeline from the browser (key auth, limiter, upstream) and see exactly where throttling begins.
- **Hot-path performance:** resolved keys and the route table are cached in process. Admin changes broadcast an invalidation message, so there's no database round trip per proxied request.
- **SSRF protection:** route upstreams can't target loopback, private, link-local or cloud-metadata addresses unless you explicitly allow it.
- **Dashboard:** React 19 with Vite. Responsive, with dark, light and system themes, skeletons, empty and error states, and toasts.

| Traffic simulator | Tenant detail & key management |
| --- | --- |
| ![Simulator](docs/screenshots/simulator.png) | ![Tenant](docs/screenshots/tenant.png) |

## Architecture

```mermaid
flowchart LR
    subgraph Clients
        C1[Tenant A apps]
        C2[Tenant B apps]
    end

    subgraph Gatekeeper["Gatekeeper (N stateless replicas)"]
        direction TB
        AUTH["1 · API key auth<br/>(in-memory cache)"]
        RL["2 · Rate limit<br/>EVALSHA Lua"]
        PX["3 · Proxy to upstream<br/>timeouts · header hygiene"]
        MET["4 · Metrics<br/>per-second counters"]
        ADMIN["/admin/api<br/>JWT + RBAC · SSE stream"]
        AUTH --> RL --> PX --> MET
    end

    subgraph State
        RD[("Redis<br/>limiter state · metrics<br/>pub/sub invalidation")]
        PG[("PostgreSQL<br/>plans · tenants<br/>key hashes · routes")]
    end

    subgraph Upstreams
        U1[Orders service]
        U2[Users service]
        U3[Inventory service]
    end

    WEB["React dashboard<br/>(nginx, same-origin)"]

    C1 & C2 -->|x-api-key| AUTH
    AUTH -. cache miss .-> PG
    RL <--> RD
    PX --> U1 & U2 & U3
    MET --> RD
    WEB --> ADMIN
    ADMIN --> PG
    ADMIN -->|publish invalidate| RD
    RD -->|subscribe| AUTH
```

### Request lifecycle

```mermaid
sequenceDiagram
    participant Client
    participant GW as Gateway replica
    participant R as Redis
    participant Up as Upstream
    Client->>GW: GET /v1/orders (x-api-key)
    GW->>GW: match route · resolve key (cache) · tenant active?
    GW->>R: EVALSHA limiter(tenant, plan, cost)
    R-->>GW: {allowed, remaining, retryAfter, reset}
    alt over limit
        GW-->>Client: 429 + RateLimit-* + Retry-After
    else allowed
        GW->>Up: forward (tenant headers, no credentials)
        Up-->>GW: response
        GW-->>Client: response + RateLimit-* headers
    end
    GW-)R: record metrics (async)
```

### The algorithms

| Algorithm | Redis structure | Behaviour | Best for |
| --- | --- | --- | --- |
| **Token bucket** | Hash `{tokens, ts}` | Refills continuously at `limit / window` and bursts up to `burst` capacity. Retry time is exactly how long the missing tokens take to refill. | APIs that should tolerate short spikes |
| **Sliding window log** | Sorted set of timestamps | Counts the exact trailing window with no edge bursts. A denied request learns precisely when enough old entries expire. | Strict contractual limits |
| **Fixed window** | One counter per window | Cheapest option (`GET`/`INCRBY`), but allows up to 2× the limit across a window boundary | Very high limits, coarse quotas |

Every script is atomic, reads the Redis clock, sets its own TTLs (so idle tenants cost no memory), and rejects costs larger than the whole limit outright instead of returning a misleading retry time. See [`apps/gateway/src/lib/limiter.ts`](apps/gateway/src/lib/limiter.ts).

### Design decisions

- **Exactness over approximation by default.** The sliding window uses a log rather than the two-counter approximation, because plans are customer-facing contracts. Its memory grows with the limit, so plans using it are capped at 100k requests per window, and very large quotas should use the token bucket.
- **Config reads never hit Postgres on the hot path.** Keys and routes are cached per replica. Writes publish `gk:config:invalidate`, every replica drops its cache, and a short TTL bounds staleness if a message is ever missed. A test proves that revoking a key on replica A blocks it on replica B.
- **Limits are per tenant, not per key.** Customers can't multiply their quota by minting more keys.
- **Metrics live in Redis, not process memory,** so the dashboard shows fleet-wide totals no matter which replica serves the SSE stream.
- **Fail-open is a policy, not an accident.** Redis errors are caught explicitly and the choice is the `FAIL_OPEN` environment variable. Both paths are tested.

## Tech stack

| Layer | Choice |
| --- | --- |
| Gateway | Node.js 22, Fastify 5, TypeScript, ioredis (Lua via `defineCommand`/`EVALSHA`), Zod 4, @fastify/jwt |
| Data | Redis 7 for limiter state, metrics and pub/sub; PostgreSQL 16 with Drizzle ORM and SQL migrations |
| Dashboard | React 19, Vite 8, React Router 7, Tailwind CSS 4, Server-Sent Events, sonner, lucide-react |
| Testing | Vitest. 60 tests: limiter algorithms against real Redis (including cross-replica concurrency), admin API, proxy behaviour, and web components |
| Delivery | Multi-stage Dockerfiles (non-root Node and unprivileged nginx), Docker Compose, GitHub Actions |

## Quickstart

### Option A: Docker Compose

```bash
git clone https://github.com/bhuvanbhuvvi01-ship-it/distributed-rate-limiter-api-gateway.git
cd distributed-rate-limiter-api-gateway
cp .env.example .env
# Edit .env: set JWT_SECRET (openssl rand -hex 32), POSTGRES_PASSWORD and SEED_PASSWORD

docker compose up --build -d
docker compose --profile seed run --rm seed     # prints demo API keys once
```

| Service | URL |
| --- | --- |
| Dashboard | http://localhost:3000 |
| Gateway (data plane + `/admin/api`) | http://localhost:8080 |
| Demo upstream | http://localhost:9000 |

Sign in as `admin@gatekeeper.dev`, `ops@gatekeeper.dev` or `viewer@gatekeeper.dev` using your `SEED_PASSWORD`. The seed creates three plans (Free: fixed window 20/min; Pro: sliding window 300/min; Enterprise: token bucket 3000/min with a burst of 500), four tenants (one suspended), API keys, and four routes, including an expensive one (cost 5) and a slow one (1.5s timeout).

### Option B: Run locally

Requires Node.js 22+, PostgreSQL 16 and Redis 7 (for example `docker compose up -d postgres redis`).

```bash
npm install
cp .env.example .env
npm run db:migrate
npm run seed                 # prints demo API keys

npm run dev:upstream         # demo services on :9000
npm run dev:gateway          # gateway on :8080
npm run dev:web              # dashboard on :5173 (proxies /admin/api)
```

### Try it

```bash
KEY=gk_live_...   # a key printed by the seed

curl -i -H "x-api-key: $KEY" http://localhost:8080/v1/orders
# HTTP/1.1 200 OK
# ratelimit-limit: 20
# ratelimit-remaining: 19
# ratelimit-reset: 41
# ratelimit-policy: 20;w=60

npm run loadtest -- $KEY /v1/orders 30 20   # 30 req/s for 20s; watch the dashboard
```

Or open **Simulator** in the dashboard, pick a tenant, click **Issue key**, and run a burst.

## Testing & quality

```bash
npm run lint        # ESLint (typescript-eslint, react-hooks)
npm run typecheck   # tsc across gateway and dashboard
npm test            # Vitest: needs Postgres + Redis (TEST_DATABASE_URL / TEST_REDIS_URL)
npm run build       # gateway tsc build + Vite production build
```

**Limiter tests, for each of the three algorithms:**

- Exactly `limit` admits out of 60 concurrent calls spread across two Redis connections.
- Remaining counts go down monotonically.
- Tenants are isolated from each other.
- Weighted costs, and costs larger than the whole limit.
- Recovery after the window passes, and state reset.

There are also algorithm-specific tests: token-bucket burst and refill, sliding-window precision with no edge burst, and fixed-window reset timing.

**Proxy tests** cover:

- Key extraction, and immediate revocation and expiry.
- Suspended tenants, and forwarding with prefix stripping, query and body.
- Header hygiene in both directions, and longest-prefix routing.
- 502, 504 and 5xx passthrough.
- 429 with standard headers, one shared budget per tenant, route costs, and live plan changes.
- **Two replicas enforcing one limit and syncing revocations.**
- Fail-open and fail-closed.
- Metrics and the simulator.

**Admin tests** cover auth, brute-force limiting, RBAC, validation, counts, plan-in-use protection, one-time key secrets and SSRF blocking.

CI runs everything against PostgreSQL and Redis service containers, builds both Docker images, and validates the nginx config inside the web image.

## Gateway API

### Data plane

Any path that matches a configured route prefix is proxied. Send the key as `x-api-key: gk_live_…` or `Authorization: Bearer gk_live_…`.

| Status | Code | Meaning |
| --- | --- | --- |
| `401` | `MISSING_API_KEY` / `INVALID_API_KEY` | No key, or the key is unknown, revoked or expired |
| `403` | `TENANT_SUSPENDED` | The tenant is suspended |
| `404` | `ROUTE_NOT_FOUND` | No route prefix matches |
| `429` | `RATE_LIMITED` | Plan exhausted; see `Retry-After` and `RateLimit-*` |
| `502` / `504` | `UPSTREAM_UNAVAILABLE` / `UPSTREAM_TIMEOUT` | The upstream is down or slower than the route's timeout |
| `503` | `RATE_LIMITER_UNAVAILABLE` | Redis is down and `FAIL_OPEN=false` |

Every error body has the shape `{ "error": { "code", "message", "requestId" } }`.

### Control plane: `/admin/api`

Authenticate with the session cookie or `Authorization: Bearer <jwt>`.

| Method | Path | Min. role | Description |
| --- | --- | --- | --- |
| `POST` | `/auth/register` · `/auth/login` · `/auth/logout` | public | Session management (the first user becomes `ADMIN`) |
| `GET` | `/auth/me` | viewer | Current operator |
| `GET` / `PATCH` | `/users` · `/users/:id/role` | admin | List operators and change roles (the last admin is protected) |
| `GET` | `/plans` | viewer | Plans with tenant counts |
| `POST` / `PATCH` | `/plans` · `/plans/:id` | operator | Create or edit `{name, algorithm, limit, windowSeconds, burst?}` (applies live) |
| `DELETE` | `/plans/:id` | admin | Delete an unused plan (`409` if tenants use it) |
| `GET` | `/tenants` · `/tenants/:id` | viewer | Tenants with last-minute usage; detail includes keys and a 5-minute series |
| `POST` / `PATCH` | `/tenants` · `/tenants/:id` | operator | Create, or change `name`, `planId` or `status` |
| `POST` | `/tenants/:id/reset-limits` | operator | Clear the tenant's limiter state |
| `DELETE` | `/tenants/:id` | admin | Delete a tenant and its keys |
| `POST` | `/tenants/:id/keys` | operator | Issue a key `{name, expiresInDays?}`; returns `secret` **once** |
| `POST` | `/keys/:id/revoke` | operator | Revoke a key on every replica immediately |
| `GET` / `POST` / `PATCH` / `DELETE` | `/routes` · `/routes/:id` | viewer (read) · operator (write) | Manage routes `{name, pathPrefix, upstreamUrl, stripPrefix, cost, timeoutMs, isActive}` |
| `GET` | `/metrics/overview?seconds=120` | viewer | Totals, per-second series, top tenants, recent requests |
| `GET` | `/metrics/stream?seconds=120` | viewer | Server-Sent Events: a `snapshot` event every second |
| `POST` | `/simulate` | operator | `{apiKey, path, method, requests ≤ 500, concurrency ≤ 50}` runs through the real pipeline |
| `GET` | `/health` | public | Checks PostgreSQL and Redis |

## Environment variables

| Variable | Default | Description |
| --- | --- | --- |
| `DATABASE_URL` | **required** | PostgreSQL connection string |
| `REDIS_URL` | **required** | Redis connection string |
| `JWT_SECRET` | **required** | At least 32 characters; signs operator sessions |
| `PORT` | `8080` | Gateway port (data plane and admin API) |
| `CORS_ORIGINS` | `http://localhost:5173` | Allowed origins for the admin API |
| `ADMIN_RATE_LIMIT_PER_MINUTE` | `600` | Admin API requests per IP per minute |
| `CONFIG_CACHE_TTL_MS` | `30000` | Upper bound on how long cached keys and routes may be stale |
| `FAIL_OPEN` | `true` | Behaviour when Redis is unreachable (`true` serves traffic, `false` returns 503) |
| `ALLOW_PRIVATE_UPSTREAMS` | `false` | Allow routes to private or loopback addresses (local and demo use only) |
| `LOG_LEVEL` | `info` | Pino log level |
| `SEED_PASSWORD` | required for seed | Password for the demo operators |
| `UPSTREAM_URL` | `http://localhost:9000` | Demo upstream used by seeded routes |
| `GATEWAY_URL` | `http://localhost:8080` | Where the Vite dev server proxies `/admin/api` |
| `POSTGRES_PASSWORD` | required (compose) | Password for the bundled Postgres container |
| `TEST_DATABASE_URL` / `TEST_REDIS_URL` | local defaults | Wiped and reused by the test suites |

## Project structure

```
apps/
  gateway/
    drizzle/                SQL migrations
    src/
      lib/limiter.ts        token bucket / sliding window / fixed window Lua + RateLimiter
      lib/api-key.ts        key generation, hashing, extraction
      routes/proxy.ts       data plane: auth → limit → forward → metrics
      routes/*.ts           admin API: auth, users, plans, tenants, keys, routes, metrics (SSE), simulate
      services/             config cache with pub/sub invalidation, Redis metrics
      upstream.ts           demo upstream microservice
      scripts/              seed, load test
    test/                   limiter, admin, proxy suites
  web/
    src/pages/              live traffic, tenants, tenant detail, plans, routes, simulator, team
    src/components/         shell, SVG traffic chart, UI primitives
    nginx.conf              static hosting + same-origin /admin/api proxy (SSE-aware)
docker-compose.yml          postgres, redis, migrate, gateway, upstream, web (+ seed profile)
.github/workflows/ci.yml    lint → typecheck → test → build → docker images → nginx -t
```

## Roadmap ideas

- Per-route and per-endpoint limits layered on top of tenant plans
- Monthly quotas with usage-based billing export
- Prometheus `/metrics` endpoint and OpenTelemetry traces

## License

[MIT](LICENSE)
