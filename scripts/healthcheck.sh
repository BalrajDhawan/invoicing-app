#!/usr/bin/env bash
# Container health check without spawning node: raw HTTP over bash's /dev/tcp.
if [ "${APP_ROLE:-all}" = "worker" ]; then port="${WORKER_METRICS_PORT:-9464}"; else port="${API_PORT:-4000}"; fi
exec 3<>"/dev/tcp/127.0.0.1/$port" || exit 1
printf 'GET /health HTTP/1.0\r\nHost: localhost\r\n\r\n' >&3
head -n1 <&3 | grep -q ' 200 '
