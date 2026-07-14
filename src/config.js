import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = path.resolve(__dirname, '..');

const DEFAULTS = {
  host: '0.0.0.0',
  port: 8787,
  publicBaseUrl: '',
  /** Optional M3U path for one-time empty-catalog seed only (not required). */
  playlistPath: '',
  dataDir: path.join(ROOT_DIR, 'data'),
  userAgent:
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
  fetchTimeoutMs: 20000,
  /** Timeout for media segments (4K TS can be 5–15 MB each) */
  segmentTimeoutMs: 90_000,
  maxBodyRewriteBytes: 8 * 1024 * 1024,
  /** Live viewer idle timeout — HLS players poll often; keep short so ghosts drop fast */
  sessionIdleMs: 30_000,
  /** Shared origin: playlist cache TTL (ms) — short for live HLS */
  playlistCacheMs: 1_500,
  /** Shared origin: segment cache TTL (ms) */
  segmentCacheMs: 60_000,
  /** Max cached bytes per channel (shared across all clients/links) */
  originMaxCacheBytes: 80 * 1024 * 1024,
  /** Max cached resources per channel */
  originMaxCacheEntries: 48,
  /** Drop idle channel sessions after this many ms with no viewers */
  originChannelIdleMs: 120_000,
  /**
   * Protects /health and /api/* (not stream /v/ links).
   * - Empty: only loopback (127.0.0.1) may call admin routes
   * - Set: loopback OR X-Api-Key / Authorization: Bearer
   */
  adminSecret: '',
  telegramBotToken: '',
  telegramAllowedIds: [],
  telegramNotifyOnStart: true,
};

function configPath(dataDir) {
  return path.join(dataDir, 'config.json');
}

function envNumber(...keys) {
  for (const key of keys) {
    const raw = process.env[key];
    if (raw !== undefined && raw !== '') {
      const n = Number(raw);
      if (!Number.isNaN(n)) return n;
    }
  }
  return undefined;
}

function envString(...keys) {
  for (const key of keys) {
    const raw = process.env[key];
    if (raw !== undefined && raw !== '') return raw;
  }
  return undefined;
}

export function ensureDataDir(dataDir = DEFAULTS.dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  return dataDir;
}

/**
 * Config precedence (highest wins):
 *   explicit overrides > environment variables > data/config.json > defaults
 *
 * Supported env vars:
 *   IPTV_HOST / HOST
 *   IPTV_PORT / PORT
 *   IPTV_PUBLIC_URL / PUBLIC_URL
 *   IPTV_PLAYLIST / PLAYLIST_PATH
 *   IPTV_DATA_DIR / DATA_DIR
 *   IPTV_USER_AGENT / USER_AGENT
 *   IPTV_FETCH_TIMEOUT_MS / FETCH_TIMEOUT_MS
 *   IPTV_SEGMENT_TIMEOUT_MS / SEGMENT_TIMEOUT_MS
 *   IPTV_MAX_BODY_REWRITE_BYTES / MAX_BODY_REWRITE_BYTES
 *   IPTV_SESSION_IDLE_MS / SESSION_IDLE_MS
 *   IPTV_PLAYLIST_CACHE_MS / PLAYLIST_CACHE_MS
 *   IPTV_SEGMENT_CACHE_MS / SEGMENT_CACHE_MS
 *   IPTV_ORIGIN_MAX_CACHE_MB / ORIGIN_MAX_CACHE_MB
 *   IPTV_ORIGIN_MAX_CACHE_ENTRIES / ORIGIN_MAX_CACHE_ENTRIES
 *   IPTV_ORIGIN_CHANNEL_IDLE_MS / ORIGIN_CHANNEL_IDLE_MS
 *   IPTV_ADMIN_SECRET / ADMIN_SECRET / IPTV_API_KEY  (protects /api/* and /health)
 *   TELEGRAM_BOT_TOKEN / IPTV_TELEGRAM_BOT_TOKEN
 *   TELEGRAM_ALLOWED_IDS / IPTV_TELEGRAM_ALLOWED_IDS  (comma-separated user/chat ids)
 *   TELEGRAM_NOTIFY_ON_START / IPTV_TELEGRAM_NOTIFY_ON_START  (true/false)
 */
/**
 * Load key=value pairs from a .env file into process.env (does not override
 * variables already set). Lets host CLI pick up IPTV_PUBLIC_URL etc. without
 * docker-compose.
 *
 * On the host (not in Docker), skip container-only absolute paths like /data
 * so CLI keeps using ./data while still reading PUBLIC_URL from the same file.
 */
function loadDotEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return;
  let text;
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch {
    return;
  }
  const inDocker = fs.existsSync('/.dockerenv');
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (!key || process.env[key] !== undefined) continue;
    // Host CLI: ignore docker volume paths from compose .env
    if (
      !inDocker &&
      /^(IPTV_DATA_DIR|DATA_DIR|IPTV_PLAYLIST|PLAYLIST_PATH)$/.test(key) &&
      (val === '/data' || val.startsWith('/data/') || val.startsWith('/playlist'))
    ) {
      continue;
    }
    process.env[key] = val;
  }
}

export function loadConfig(overrides = {}) {
  // Project .env then data/.env — so CLI matches docker-compose values
  loadDotEnvFile(path.join(ROOT_DIR, '.env'));
  const dataDirHintEarly =
    overrides.dataDir ||
    process.env.IPTV_DATA_DIR ||
    process.env.DATA_DIR ||
    DEFAULTS.dataDir;
  loadDotEnvFile(path.join(path.resolve(dataDirHintEarly), '.env'));

  const dataDirHint =
    overrides.dataDir ||
    envString('IPTV_DATA_DIR', 'DATA_DIR') ||
    DEFAULTS.dataDir;
  ensureDataDir(dataDirHint);

  let fileConfig = {};
  const cfgFile = configPath(dataDirHint);
  if (fs.existsSync(cfgFile)) {
    try {
      fileConfig = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
    } catch {
      fileConfig = {};
    }
  }

  const env = {
    host: envString('IPTV_HOST', 'HOST'),
    port: envNumber('IPTV_PORT', 'PORT'),
    publicBaseUrl: envString('IPTV_PUBLIC_URL', 'PUBLIC_URL'),
    playlistPath: envString('IPTV_PLAYLIST', 'PLAYLIST_PATH'),
    dataDir: envString('IPTV_DATA_DIR', 'DATA_DIR'),
    userAgent: envString('IPTV_USER_AGENT', 'USER_AGENT'),
    fetchTimeoutMs: envNumber('IPTV_FETCH_TIMEOUT_MS', 'FETCH_TIMEOUT_MS'),
    segmentTimeoutMs: envNumber('IPTV_SEGMENT_TIMEOUT_MS', 'SEGMENT_TIMEOUT_MS'),
    maxBodyRewriteBytes: envNumber(
      'IPTV_MAX_BODY_REWRITE_BYTES',
      'MAX_BODY_REWRITE_BYTES'
    ),
    sessionIdleMs: envNumber('IPTV_SESSION_IDLE_MS', 'SESSION_IDLE_MS'),
    playlistCacheMs: envNumber('IPTV_PLAYLIST_CACHE_MS', 'PLAYLIST_CACHE_MS'),
    segmentCacheMs: envNumber('IPTV_SEGMENT_CACHE_MS', 'SEGMENT_CACHE_MS'),
    originMaxCacheMb: envNumber('IPTV_ORIGIN_MAX_CACHE_MB', 'ORIGIN_MAX_CACHE_MB'),
    originMaxCacheEntries: envNumber(
      'IPTV_ORIGIN_MAX_CACHE_ENTRIES',
      'ORIGIN_MAX_CACHE_ENTRIES'
    ),
    originChannelIdleMs: envNumber(
      'IPTV_ORIGIN_CHANNEL_IDLE_MS',
      'ORIGIN_CHANNEL_IDLE_MS'
    ),
    adminSecret: envString('IPTV_ADMIN_SECRET', 'ADMIN_SECRET', 'IPTV_API_KEY'),
    telegramBotToken: envString('TELEGRAM_BOT_TOKEN', 'IPTV_TELEGRAM_BOT_TOKEN'),
    telegramAllowedIds: envString('TELEGRAM_ALLOWED_IDS', 'IPTV_TELEGRAM_ALLOWED_IDS'),
    telegramNotifyOnStart: envString(
      'TELEGRAM_NOTIFY_ON_START',
      'IPTV_TELEGRAM_NOTIFY_ON_START'
    ),
  };

  const clean = (obj) =>
    Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined && v !== ''));

  const config = {
    ...DEFAULTS,
    ...clean(fileConfig),
    ...clean(env),
    ...clean(overrides),
  };

  config.playlistPath = config.playlistPath
    ? path.resolve(config.playlistPath)
    : '';
  config.dataDir = path.resolve(config.dataDir);
  config.port = Number(config.port) || DEFAULTS.port;
  config.fetchTimeoutMs = Number(config.fetchTimeoutMs) || DEFAULTS.fetchTimeoutMs;
  config.segmentTimeoutMs =
    Number(config.segmentTimeoutMs) || DEFAULTS.segmentTimeoutMs;
  config.maxBodyRewriteBytes =
    Number(config.maxBodyRewriteBytes) || DEFAULTS.maxBodyRewriteBytes;
  config.sessionIdleMs = Number(config.sessionIdleMs) || DEFAULTS.sessionIdleMs;
  config.playlistCacheMs = Number(config.playlistCacheMs) || DEFAULTS.playlistCacheMs;
  config.segmentCacheMs = Number(config.segmentCacheMs) || DEFAULTS.segmentCacheMs;
  // Allow MB env shorthand → bytes
  if (config.originMaxCacheMb != null && config.originMaxCacheMb !== '') {
    const mb = Number(config.originMaxCacheMb);
    if (!Number.isNaN(mb) && mb > 0) {
      config.originMaxCacheBytes = Math.round(mb * 1024 * 1024);
    }
  }
  config.originMaxCacheBytes =
    Number(config.originMaxCacheBytes) || DEFAULTS.originMaxCacheBytes;
  config.originMaxCacheEntries =
    Number(config.originMaxCacheEntries) || DEFAULTS.originMaxCacheEntries;
  config.originChannelIdleMs =
    Number(config.originChannelIdleMs) || DEFAULTS.originChannelIdleMs;
  config.adminSecret = config.adminSecret ? String(config.adminSecret) : '';
  config.telegramBotToken = config.telegramBotToken || '';
  config.telegramAllowedIds = parseIdList(config.telegramAllowedIds);
  config.telegramNotifyOnStart = parseBool(
    config.telegramNotifyOnStart,
    DEFAULTS.telegramNotifyOnStart
  );
  ensureDataDir(config.dataDir);

  return config;
}

function parseIdList(value) {
  if (Array.isArray(value)) {
    return value.map(String).map((s) => s.trim()).filter(Boolean);
  }
  if (value == null || value === '') return [];
  return String(value)
    .split(/[\s,;]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseBool(value, fallback = false) {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'boolean') return value;
  const s = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(s)) return true;
  if (['0', 'false', 'no', 'off'].includes(s)) return false;
  return fallback;
}

export function saveConfig(partial, dataDir) {
  const config = loadConfig(dataDir ? { dataDir } : {});
  const next = { ...config, ...partial };
  const toSave = {
    host: next.host,
    port: next.port,
    publicBaseUrl: next.publicBaseUrl || '',
    playlistPath: next.playlistPath || '',
    userAgent: next.userAgent,
    fetchTimeoutMs: next.fetchTimeoutMs,
    maxBodyRewriteBytes: next.maxBodyRewriteBytes,
    sessionIdleMs: next.sessionIdleMs,
  };
  const dir = next.dataDir;
  ensureDataDir(dir);
  fs.writeFileSync(configPath(dir), JSON.stringify(toSave, null, 2), 'utf8');
  return loadConfig({ dataDir: dir });
}

/**
 * Base URL for absolute links.
 *
 * - With `req` (playlist rewrite while serving): prefer the Host the client
 *   already used. That way LAN access via http://192.168.x.x:8787 keeps
 *   segment URLs on the LAN IP even when IPTV_PUBLIC_URL is a public name
 *   that only works after port-forward / from WAN.
 * - Without `req` (CLI / Telegram share cards): prefer IPTV_PUBLIC_URL.
 */
export function resolvePublicBase(config, req) {
  if (req) {
    const host = req.headers['x-forwarded-host'] || req.headers.host;
    if (host) {
      const proto = String(req.headers['x-forwarded-proto'] || 'http')
        .split(',')[0]
        .trim()
        .toLowerCase();
      // Prefer configured public URL when Host matches it (ignore :80 noise)
      if (config.publicBaseUrl) {
        const pub = config.publicBaseUrl.replace(/\/$/, '');
        const hostBare = String(host).replace(/:80$/, '').replace(/:443$/, '');
        try {
          const pubHost = new URL(pub).host.replace(/:80$/, '').replace(/:443$/, '');
          if (hostBare.toLowerCase() === pubHost.toLowerCase()) return pub;
        } catch {
          /* fall through */
        }
      }
      let base = `${proto}://${host}`.replace(/\/$/, '');
      if (proto === 'http') base = base.replace(/:80$/, '');
      if (proto === 'https') base = base.replace(/:443$/, '');
      return base;
    }
  }
  if (config.publicBaseUrl) {
    return config.publicBaseUrl.replace(/\/$/, '');
  }
  const host = config.host === '0.0.0.0' || config.host === '::' ? '127.0.0.1' : config.host;
  return `http://${host}:${config.port}`;
}

export function defaultMachineHint() {
  return `${os.hostname()} (${os.platform()}/${os.arch()})`;
}
