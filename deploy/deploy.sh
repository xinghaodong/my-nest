#!/usr/bin/env bash
# The only command the GitHub Actions deploy key may run (forced command
# in ~deploy/.ssh/authorized_keys). Pulls fresh images and recreates
# only the containers whose image changed; mysql/redis/node untouched.
set -Eeuo pipefail
exec 9>/tmp/app-deploy.lock
flock 9
cd /opt/app
echo "==> [$(date '+%F %T')] pulling images"
docker compose pull web api
echo "==> recreating changed containers"
docker compose up -d
docker image prune -f >/dev/null
docker compose ps
echo "==> deploy done"
