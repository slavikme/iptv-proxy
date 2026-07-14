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
    IPTV_PLAYLIST=/playlist/playlist.m3u8 \
    IPTV_DATA_DIR=/data

# Non-root user
RUN addgroup -S iptv && adduser -S iptv -G iptv \
  && mkdir -p /data /playlist \
  && chown -R iptv:iptv /data /playlist /app

COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY bin ./bin
COPY src ./src
COPY docker/entrypoint.sh /entrypoint.sh

# Install CLI on PATH so `docker compose exec iptv-proxy iptv-proxy …` works
# (docker exec does not re-run ENTRYPOINT)
RUN chmod +x /entrypoint.sh \
  && ln -sf /entrypoint.sh /usr/local/bin/iptv-proxy \
  && chown -R iptv:iptv /app

USER iptv

EXPOSE 8787

VOLUME ["/data", "/playlist"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.IPTV_PORT||8787)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["/entrypoint.sh"]
CMD ["serve"]
