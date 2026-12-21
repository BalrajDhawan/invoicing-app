# syntax=docker/dockerfile:1
# One image for every role: APP_ROLE=all (web + API, optional in-process worker), api, worker, web.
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

FROM deps AS build
COPY . .
ENV NEXT_TELEMETRY_DISABLED=1
# The web app rewrites /api/* to the API on localhost (same container), see apps/web/next.config.ts
ARG API_INTERNAL_URL=http://localhost:4000
ENV API_INTERNAL_URL=${API_INTERNAL_URL}
RUN npm run build -w @inv/web

FROM node:22-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 APP_ROLE=all PORT=3000 API_PORT=4000
COPY --from=build /app /app
RUN mkdir -p /app/storage && chown -R node:node /app/storage
USER node
EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=3s --start-period=40s CMD node -e "const p=process.env.APP_ROLE==='worker'?(process.env.WORKER_METRICS_PORT||9464):process.env.API_PORT;fetch('http://127.0.0.1:'+p+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "scripts/start-all.mjs"]
