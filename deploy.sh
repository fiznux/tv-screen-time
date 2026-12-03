#!/usr/bin/env bash
set -euo pipefail

echo "==> Building and starting tv-screen-time containers..."
docker compose up -d --build --remove-orphans

echo "==> Pruning unused Docker images..."
docker image prune -f >/dev/null 2>&1 || true

echo "==> Container status:"
docker compose ps
