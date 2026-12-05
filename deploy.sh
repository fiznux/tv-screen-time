#!/usr/bin/env bash
set -euo pipefail

mkdir -p proxy

# Detect currently live blue/green slot
if [ -n "$(docker ps -q -f name=^tv-screen-time-blue$)" ]; then
  LIVE="server-blue"
  TARGET="server-green"
elif [ -n "$(docker ps -q -f name=^tv-screen-time-green$)" ]; then
  LIVE="server-green"
  TARGET="server-blue"
else
  LIVE=""
  TARGET="server-blue"
fi

echo "==> Ensuring PostgreSQL and Redis are running and healthy..."
docker compose up -d postgres redis
for i in $(seq 1 30); do
  if docker compose exec -T postgres pg_isready -U postgres -d screentime >/dev/null 2>&1 && \
     docker compose exec -T redis redis-cli ping >/dev/null 2>&1; then
    break
  fi
  sleep 1
done

echo "==> Active slot: ${LIVE:-none} | Deploying slot: ${TARGET}"
docker compose build "$TARGET"

echo "==> Starting ${TARGET}..."
docker compose up -d --no-deps "$TARGET"

echo "==> Waiting for ${TARGET} /health..."
HEALTHY=0
for i in $(seq 1 30); do
  if docker compose exec -T "$TARGET" wget -qO- http://127.0.0.1:8080/health >/dev/null 2>&1; then
    HEALTHY=1
    break
  fi
  sleep 1
done

if [ "$HEALTHY" -ne 1 ]; then
  echo "!! ${TARGET} failed healthcheck; keeping ${LIVE:-previous} live."
  docker compose logs --tail=40 "$TARGET" || true
  docker compose stop -t 5 "$TARGET" >/dev/null 2>&1 || true
  docker compose rm -f "$TARGET" >/dev/null 2>&1 || true
  exit 1
fi

# One-time migration: remove legacy single container if still holding port 8080
if [ -n "$(docker ps -aq -f name=^tv-screen-time-server$)" ]; then
  echo "==> Removing legacy tv-screen-time-server container..."
  docker stop -t 10 tv-screen-time-server >/dev/null 2>&1 || true
  docker rm -f tv-screen-time-server >/dev/null 2>&1 || true
fi

# Switch proxy upstream atomically and reload without dropping connections
printf 'set $backend "http://%s:8080";\n' "$TARGET" > proxy/upstream.inc.tmp
mv proxy/upstream.inc.tmp proxy/upstream.inc

if [ -n "$(docker ps -q -f name=^tv-screen-time-proxy$)" ]; then
  echo "==> Reloading proxy to ${TARGET}..."
  docker compose exec -T proxy nginx -t
  docker compose exec -T proxy nginx -s reload
else
  echo "==> Starting proxy..."
  docker compose up -d --no-deps proxy
fi

docker compose up -d --no-deps cloudflared

if [ -n "$LIVE" ]; then
  echo "==> Draining and stopping old slot (${LIVE})..."
  docker compose stop -t 10 "$LIVE"
  docker compose rm -f "$LIVE"
fi

echo "==> Pruning unused Docker images..."
docker image prune -f >/dev/null 2>&1 || true

echo "==> Container status:"
docker compose ps
