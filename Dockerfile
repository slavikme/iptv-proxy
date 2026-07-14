# syntax=docker/dockerfile:1

FROM node:22-alpine AS base
WORKDIR /app

# Production deps only
FROM base AS deps
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

FROM base AS runtime
ENV NODE_ENV=production \
    IPTV_HOST=0.0.0.0 \
    IPTV_PORT=8787 \
    IPTV_DATA_DIR=/data \
    PUID=1000 \
    PGID=1000

# su-exec: drop from root to PUID:PGID at runtime
RUN apk add --no-cache su-exec \
  && mkdir -p /data

COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY bin ./bin
COPY src ./src
COPY examples ./examples
COPY docker/entrypoint.sh /entrypoint.sh

# App is world-readable so any PUID can run it; /data is chowned at start.
# CLI on PATH so `docker compose exec iptv-proxy iptv-proxy …` works
RUN chmod +x /entrypoint.sh \
  && ln -sf /entrypoint.sh /usr/local/bin/iptv-proxy \
  && chmod -R a+rX /app

# Start as root so entrypoint can chown volumes and su-exec to PUID:PGID
USER root

EXPOSE 8787

VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.IPTV_PORT||8787)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["/entrypoint.sh"]
CMD ["serve"]
