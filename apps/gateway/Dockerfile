# syntax=docker/dockerfile:1.7
# One image runs every backend process: gateway (default), demo upstream, migrate, seed.
# Build from the repository root:  docker build -f apps/gateway/Dockerfile .

ARG NODE_VERSION=22-alpine

# ---- deps: full install (incl. dev deps) for compiling TypeScript ----
FROM node:${NODE_VERSION} AS deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/gateway/package.json apps/gateway/
COPY apps/web/package.json apps/web/
RUN npm ci --workspace apps/gateway --include-workspace-root=false --no-audit --no-fund

# ---- build: compile to dist/ ----
FROM deps AS build
COPY apps/gateway apps/gateway
RUN npm run build --workspace apps/gateway

# ---- prod-deps: runtime dependencies only ----
FROM node:${NODE_VERSION} AS prod-deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/gateway/package.json apps/gateway/
COPY apps/web/package.json apps/web/
RUN npm ci --workspace apps/gateway --include-workspace-root=false --omit=dev --no-audit --no-fund

# ---- runner: minimal, non-root ----
FROM node:${NODE_VERSION} AS runner
ENV NODE_ENV=production
WORKDIR /app
COPY --from=prod-deps --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/apps/gateway/dist ./apps/gateway/dist
COPY --chown=node:node apps/gateway/drizzle ./apps/gateway/drizzle
COPY --chown=node:node apps/gateway/package.json ./apps/gateway/package.json
WORKDIR /app/apps/gateway
USER node
EXPOSE 8080
HEALTHCHECK --interval=15s --timeout=3s --start-period=10s --retries=5 \
  CMD wget -qO- http://127.0.0.1:8080/health >/dev/null || exit 1
CMD ["node", "dist/index.js"]
