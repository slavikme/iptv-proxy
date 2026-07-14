# iptv-proxy

HLS proxy for IPTV streams with a channel catalog, shareable links, access control, and optional Telegram control.

Runs on **Node.js 18+** (Windows, macOS, Linux) or **Docker**.

## Features

- Managed channel catalog (import M3U, add/edit channels, soft-delete)
- Shareable stream URLs: `/v/<shortId>/<slug>.m3u8`
- HLS playlist/segment proxy with URL rewriting (clients never see upstream URLs)
- One shared origin connection per channel for all viewers
- Client limits, expiry, revoke, connection monitor, and history
- CLI and optional Telegram bot for day-to-day ops
- Admin API protected by optional secret (`/v/*` streams remain public)

## Quick start

### Node.js

```bash
git clone https://github.com/slavikme/iptv-proxy.git
cd iptv-proxy
npm install
cp .env.example .env
# edit .env — set IPTV_PUBLIC_URL if clients are not on localhost

npm start
# → http://localhost:8787
```

### Docker

```bash
docker pull slavikme/iptv-proxy:latest
cp .env.example .env
# edit .env — IPTV_PUBLIC_URL, PUID/PGID, secrets as needed
docker compose up -d
```

Image: [hub.docker.com/r/slavikme/iptv-proxy](https://hub.docker.com/r/slavikme/iptv-proxy)

| Path | Role |
|------|------|
| Host `DATA_DIR` (default `./data`) | Persist catalog, links, history |
| Container `/data` | Always `IPTV_DATA_DIR` inside the image |

## Configuration

Copy `.env.example` to `.env`. Main options:

| Variable | Default | Description |
|----------|---------|-------------|
| `IPTV_HOST` | `0.0.0.0` | Bind address |
| `IPTV_PORT` | `8787` | Listen port (container) |
| `HOST_PORT` | `8787` | Host port when using Compose |
| `DATA_DIR` | `./data` | Host path mounted at `/data` (Compose only) |
| `IPTV_DATA_DIR` | `./data` (Node) / `/data` (Docker) | Catalog, links, and history |
| `PUID` / `PGID` | `1000` | Docker: process uid/gid and ownership of `/data` (`GUID` = alias for `PGID`) |
| `IPTV_PUBLIC_URL` | _(empty)_ | Public base URL for share links and HLS rewrites |
| `IPTV_ADMIN_SECRET` | _(empty)_ | Protects `/health` and `/api/*` |
| `TELEGRAM_BOT_TOKEN` | | Telegram bot token |
| `TELEGRAM_ALLOWED_IDS` | | Comma-separated user/chat IDs allowed to control the bot |
| `TELEGRAM_NOTIFY_ON_START` | `true` | Notify allowed chats when the bot starts |

Precedence: **CLI flags → environment → `data/config.json` → defaults**.

Set `IPTV_PUBLIC_URL` to the URL clients actually open (including port). Without it, rewrites use the request `Host` header.

Advanced knobs (timeouts, origin cache, optional seed playlist, user-agent) are documented as comments in `.env.example` and implemented in `src/config.js`.

## Usage

### Import channels and create a share link

```bash
# CLI (local install)
npx iptv-proxy import examples/sample-playlist.m3u8
npx iptv-proxy channels
npx iptv-proxy create <channel-id-or-slug> --expires 24h

# Docker
docker compose exec iptv-proxy iptv-proxy import /app/examples/sample-playlist.m3u8
docker compose exec iptv-proxy iptv-proxy create <channel-id-or-slug> --expires 24h
```

Stream URL:

```text
http://<host>/v/<shortId>/<slug>.m3u8
```

### CLI overview

| Command | Description |
|---------|-------------|
| `serve` | Start the HTTP proxy |
| `import <file>` | Merge an M3U playlist into the catalog (dedupe by URL) |
| `channels` | List channels |
| `channel-add` / `channel-edit` / `channel-rm` | Manage channels |
| `create <channel>` | Create a share link |
| `links` / `info` / `url` / `revoke` | Manage links |
| `monitor` / `origin` / `stats` | Live ops |

Run `iptv-proxy --help` or `iptv-proxy <command> --help` for full options.

### Telegram

With `TELEGRAM_BOT_TOKEN` and `TELEGRAM_ALLOWED_IDS` set:

- Send an `.m3u` / `.m3u8` file to import channels
- Use bot commands for channels, links, monitor, and create

Only IDs listed in `TELEGRAM_ALLOWED_IDS` can control the bot.

## Project layout

```text
bin/           CLI entrypoint
src/           Server, HLS proxy, catalog, admin API, Telegram
examples/      Sample playlist and channel data
data/          Runtime state (gitignored) — channels, links, history
docker/        Container entrypoint
scripts/       Image publish helper
```

## Development

```bash
npm install
npm start                 # serve
npm run cli -- channels   # run any CLI command
docker compose up -d --build   # local image rebuild
```

Requirements: Node.js ≥ 18. No native addons.

### Publishing the Docker image

```bash
docker login
npm run docker:publish    # multi-arch push (latest + package version)
```

## License

[MIT](LICENSE)
