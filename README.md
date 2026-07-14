# iptv-proxy

Cross-platform **IPTV HLS proxy** with a managed channel catalog, shareable links, access control, connection monitoring, CLI, and optional Telegram control.

Works on **Windows, macOS, and Linux** with Node.js 18+ (no native addons).

## What it does

1. Keeps channels in a local catalog (`data/channels.json`) — import via Telegram/CLI/API or add manually  
2. Creates **share URLs** like `http://host/v/<shortId>/<slug>.m3u8`  
3. Proxies HLS (playlists + segments), rewriting URLs so clients never see the upstream  
4. **One origin connection per channel** across all share-links and clients  
5. Revoke, limit clients, set expiry; inspect history and live connections  

## Privacy / public git

**Do not commit runtime or provider data.** Defaults are gitignored:

| Path | Contains | Commit? |
|------|----------|---------|
| `data/` | Channel URLs, share tokens, history | **No** |
| `.env` | Bot tokens, secrets, public URL | **No** |
| `playlist.m3u8` / `*.m3u8` | Often provider credentials in URLs | **No** |
| `examples/` | Fake sample only | Yes |
| `src/m3u.js` | M3U **parser code** (not your playlist) | Yes |

Before `git init` / push: copy `.env.example` → `.env` (fill privately). Keep real playlists and `data/` only on your machine.

## Install

```bash
cd iptv-proxy
npm install
cp .env.example .env
# edit .env (IPTV_PUBLIC_URL, Telegram, etc.)
```

## Channel catalog (the “DB”)

Channels live in **`data/channels.json`** (not a long-lived copy of the M3U file).

| Action | How |
|--------|-----|
| Import M3U | Telegram: send `.m3u`/`.m3u8` · CLI: `iptv-proxy import file.m3u8` · API: `POST /api/channels/import` |
| Add one | CLI `channel-add` · Telegram `/chadd` · API `POST /api/channels` |
| Edit / delete | CLI `channel-edit` / `channel-rm` · Telegram `/chedit` `/chdel` |

Import **dedupes by URL**, skips duplicates, and **restores** soft-deleted channels if the same URL appears again.

`src/m3u.js` only **parses** upload text into rows; it does not store your provider playlist.

## Docker

```bash
cp .env.example .env
# set IPTV_PUBLIC_URL if clients are remote
docker compose up -d --build

# Import channels (example file has fake URLs only)
docker compose exec iptv-proxy iptv-proxy import /app/examples/sample-playlist.m3u8

docker compose exec iptv-proxy iptv-proxy channels
docker compose exec iptv-proxy iptv-proxy create example-channel-hd --expires 24h
docker compose logs -f iptv-proxy
```

Share URL shape: `http://localhost:8787/v/<shortId>/<slug>.m3u8`

Volume: **`./data` → `/data`** (catalog, links, history). No playlist file mount required.

### Environment (main)

| Variable | Default | Description |
|----------|---------|-------------|
| `IPTV_HOST` / `HOST` | `0.0.0.0` | Bind address |
| `IPTV_PORT` / `PORT` | `8787` | Listen port inside container |
| `HOST_PORT` | `8787` | Host port (`HOST_PORT:IPTV_PORT`) |
| `IPTV_PUBLIC_URL` | _(empty)_ | Public base for share links / rewrites |
| `IPTV_DATA_DIR` / `DATA_DIR` | `./data` or `/data` | Catalog + links + history |
| `IPTV_PLAYLIST` | _(empty)_ | Optional path to seed **empty** catalog once |
| `IPTV_ADMIN_SECRET` | _(empty)_ | Protect `/health` + `/api/*` (streams under `/v/` stay public) |
| `TELEGRAM_BOT_TOKEN` | _(empty)_ | BotFather token |
| `TELEGRAM_ALLOWED_IDS` | _(empty)_ | Comma-separated user/chat IDs |

Precedence: **CLI flags > environment > `data/config.json` > defaults**.

## Telegram

When `TELEGRAM_BOT_TOKEN` and `TELEGRAM_ALLOWED_IDS` are set:

- Upload **`.m3u` / `.m3u8`** to import into the catalog  
- `/channels`, `/chadd`, `/create`, `/links`, `/monitor`, …  

Only listed chat/user IDs can control the bot.

## CLI (common)

```bash
iptv-proxy import examples/sample-playlist.m3u8
iptv-proxy channels --search demo
iptv-proxy channel-add --url "http://..." --title "My CH" --slug my-ch
iptv-proxy create my-ch --expires 24h
iptv-proxy serve --public-url http://192.168.1.10:8787
iptv-proxy links
iptv-proxy url <shortId>
```

| Command | Description |
|---------|-------------|
| `serve` | Start proxy |
| `import <file>` | Merge M3U into catalog |
| `channels` | List catalog |
| `channel-add` / `channel-edit` / `channel-rm` | Manage channels |
| `create <channel>` | Create share link (id, slug, or name) |
| `links` / `info` / `url` / `revoke` / … | Link management |
| `monitor` / `origin` / `stats` | Live ops |

## Stream URL

```text
http://<host>/v/<shortId>/<channel-slug>.m3u8
```

Upstream URLs stay on the server; players only see your proxy paths.

## Shared origin

One origin “user” per channel entry URL: serial fetch, coalesce, short cache.  
Stats: `GET /api/origin` (admin) or CLI `origin`.

## License

See repository license file if present; otherwise use at your own risk.
