#!/usr/bin/env sh
# Build multi-arch image and push to Docker Hub.
#
# Prerequisites:
#   docker login
#   docker buildx (Docker Desktop includes this)
#
# Usage:
#   sh scripts/docker-publish.sh
#   IMAGE=slavikme/iptv-proxy TAG=1.0.0 sh scripts/docker-publish.sh
#   PLATFORMS=linux/amd64 sh scripts/docker-publish.sh

set -e

IMAGE="${IMAGE:-slavikme/iptv-proxy}"
TAG="${TAG:-latest}"
PLATFORMS="${PLATFORMS:-linux/amd64,linux/arm64}"
VERSION="$(node -p "require('./package.json').version" 2>/dev/null || echo "0.0.0")"

ROOT="$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

echo "==> Image:     ${IMAGE}:${TAG}"
echo "==> Version:   ${VERSION}"
echo "==> Platforms: ${PLATFORMS}"

if ! docker info >/dev/null 2>&1; then
  echo "error: Docker is not running" >&2
  exit 1
fi

# Ensure buildx builder exists
if ! docker buildx inspect iptv-proxy-builder >/dev/null 2>&1; then
  echo "==> Creating buildx builder"
  docker buildx create --name iptv-proxy-builder --use
else
  docker buildx use iptv-proxy-builder
fi
docker buildx inspect --bootstrap >/dev/null

TAGS="-t ${IMAGE}:${TAG}"
if [ "$TAG" = "latest" ]; then
  TAGS="$TAGS -t ${IMAGE}:${VERSION}"
fi

echo "==> Building and pushing"
# shellcheck disable=SC2086
docker buildx build \
  --platform "$PLATFORMS" \
  $TAGS \
  --push \
  --provenance=false \
  .

echo "==> Done: docker pull ${IMAGE}:${TAG}"
