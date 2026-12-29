#!/usr/bin/env bash
# Rebuild and redeploy Cherry Studio Web, then remove the previous image once the new container
# passes its health check. Only the image previously used by this container is removed; other
# containers and their images on the host are never touched.
set -euo pipefail

cd "$(dirname "$0")/.."

CONTAINER="${CSW_CONTAINER:-cherry-studio-web}"
SERVICE="${CSW_SERVICE:-cherry-studio-web}"
HEALTH_TIMEOUT="${CSW_HEALTH_TIMEOUT:-90}"

old_image=""
if docker inspect "$CONTAINER" >/dev/null 2>&1; then
  old_image="$(docker inspect -f '{{.Image}}' "$CONTAINER" 2>/dev/null || true)"
fi
if [ -n "$old_image" ]; then
  echo "[deploy] current image: $old_image"
fi

echo "[deploy] building..."
docker compose build

echo "[deploy] starting..."
# Always recreate so compose / extra_hosts changes take effect even when the image ID is unchanged.
docker compose up -d --force-recreate

has_health="$(docker inspect -f '{{if .State.Health}}yes{{else}}no{{end}}' "$CONTAINER" 2>/dev/null || echo no)"
echo "[deploy] waiting for container health..."
healthy=0
deadline=$(( $(date +%s) + HEALTH_TIMEOUT ))
while [ "$(date +%s)" -le "$deadline" ]; do
  status="$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$CONTAINER" 2>/dev/null || echo missing)"
  if [ "$has_health" = "yes" ] && [ "$status" = "healthy" ]; then
    healthy=1
    break
  fi
  if [ "$has_health" = "no" ] && [ "$status" = "running" ]; then
    healthy=1
    break
  fi
  if [ "$status" = "unhealthy" ] || [ "$status" = "exited" ] || [ "$status" = "dead" ]; then
    echo "[deploy] container entered state: $status" >&2
    break
  fi
  sleep 2
done

if [ "$healthy" -ne 1 ]; then
  echo "[deploy] new container is not healthy; keeping previous image${old_image:+ $old_image} for rollback" >&2
  docker compose logs --tail=40 "$SERVICE" || true
  exit 1
fi

new_image="$(docker inspect -f '{{.Image}}' "$CONTAINER")"
echo "[deploy] healthy, running image: $new_image"

if [ -n "$old_image" ] && [ "$old_image" != "$new_image" ]; then
  if docker image inspect "$old_image" >/dev/null 2>&1; then
    if docker image rm "$old_image" >/dev/null 2>&1; then
      echo "[deploy] removed previous image: $old_image"
    else
      echo "[deploy] warning: could not remove previous image $old_image (it may still be in use)" >&2
    fi
  else
    echo "[deploy] previous image $old_image no longer exists"
  fi
fi

echo "[deploy] done"
