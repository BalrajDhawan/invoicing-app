# syntax=docker/dockerfile:1
# One image for every role (APP_ROLE=all | api | worker | web). The runtime stage holds only compiled
# JavaScript, the standalone Next.js server and production dependencies.

# ---------- full install (dev deps needed to build) ----------
FROM node:22-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY packages/core/package.json packages/core/
COPY apps/api/package.json apps/api/
COPY apps/worker/package.json apps/worker/
COPY apps/web/package.json apps/web/
# Optional build secret "npm_ca": extra CA bundle for builds behind a TLS-inspecting proxy. Not needed normally.
RUN --mount=type=secret,id=npm_ca,required=false \
    if [ -f /run/secrets/npm_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/npm_ca; fi; \
    npm ci --no-audit --no-fund

# ---------- build: server bundles + standalone Next.js ----------
FROM deps AS build
COPY . .
ENV NEXT_TELEMETRY_DISABLED=1
# The web app rewrites /api/* to the API on localhost (same container), see apps/web/next.config.ts
ARG API_INTERNAL_URL=http://localhost:4000
ENV API_INTERNAL_URL=${API_INTERNAL_URL}
RUN npm run build:server && npm run build -w @inv/web \
 && cp -r apps/web/.next/static apps/web/.next/standalone/apps/web/.next/static \
 && if [ -d apps/web/public ]; then cp -r apps/web/public apps/web/.next/standalone/apps/web/public; fi

# ---------- production dependencies of the API / worker only ----------
FROM node:22-bookworm-slim AS prod-deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY packages/core/package.json packages/core/
COPY apps/api/package.json apps/api/
COPY apps/worker/package.json apps/worker/
COPY apps/web/package.json apps/web/
RUN --mount=type=secret,id=npm_ca,required=false \
    if [ -f /run/secrets/npm_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/npm_ca; fi; \
    npm ci --omit=dev --no-audit --no-fund -w @inv/api -w @inv/worker -w @inv/core -w @inv/shared

# ---------- runtime ----------
FROM node:22-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 APP_ROLE=all PORT=3000 API_PORT=4000 FONT_DIR=/app/dist/fonts/
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/apps/web/.next/standalone ./web
COPY scripts/start.sh scripts/healthcheck.sh ./scripts/
RUN mkdir -p /app/storage && chown -R node:node /app/storage
USER node
EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=3s --start-period=40s CMD ["bash", "scripts/healthcheck.sh"]
CMD ["bash", "scripts/start.sh"]
