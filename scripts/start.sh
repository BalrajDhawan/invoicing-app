#!/usr/bin/env bash
# Container entrypoint. Runs compiled JavaScript (no tsx, no npm wrappers) to keep memory low.
#   APP_ROLE=all     Next.js (standalone) on $PORT + API on $API_PORT. WORKER_IN_PROCESS=true adds the worker
#                    loops to the API process (single-service hosting only; PDFs still render on a worker thread).
#   APP_ROLE=api | worker | web   one process each (production layout).
# SEED_ON_START=true runs migrations + the idempotent seed first.
set -uo pipefail
ROLE="${APP_ROLE:-all}"
API_PORT="${API_PORT:-4000}"
PORT="${PORT:-3000}"
API_HEAP="--max-old-space-size=${API_HEAP_MB:-192}"
WEB_HEAP="--max-old-space-size=${WEB_HEAP_MB:-128}"
WORKER_HEAP="--max-old-space-size=${WORKER_HEAP_MB:-256}"
WEB_SERVER="web/apps/web/server.js"

if [ "${SEED_ON_START:-false}" = "true" ]; then
  node "$API_HEAP" dist/migrate.js && node "$API_HEAP" dist/seed.js || echo "[start] seed failed (continuing)"
fi

case "$ROLE" in
  worker) exec node "$WORKER_HEAP" dist/worker.js ;;
  api) exec node "$API_HEAP" dist/api.js ;;
  web) HOSTNAME=0.0.0.0 exec node "$WEB_HEAP" "$WEB_SERVER" ;;
  all)
    API_HOST="${API_HOST:-127.0.0.1}" API_PORT="$API_PORT" node "$API_HEAP" dist/api.js &
    API_PID=$!
    for _ in $(seq 1 120); do
      (exec 3<>"/dev/tcp/127.0.0.1/$API_PORT") 2>/dev/null && break
      sleep 0.5
    done
    HOSTNAME=0.0.0.0 PORT="$PORT" node "$WEB_HEAP" "$WEB_SERVER" &
    WEB_PID=$!
    trap 'kill -TERM "$API_PID" "$WEB_PID" 2>/dev/null' TERM INT
    # If either process dies, stop the other and exit non-zero so the platform restarts the container.
    wait -n
    kill -TERM "$API_PID" "$WEB_PID" 2>/dev/null
    wait
    exit 1
    ;;
  *) echo "unknown APP_ROLE=$ROLE"; exit 2 ;;
esac
