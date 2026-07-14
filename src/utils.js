import crypto from 'node:crypto';
import { URL } from 'node:url';

export function generateToken(bytes = 18) {
  return crypto.randomBytes(bytes).toString('base64url');
}

/**
 * Share-friendly short id: letters+digits only (no leading -/_ that break some clients).
 * Default 8 chars from base64url with non-alnum stripped / re-rolled.
 */
export function generateShortId(length = 8) {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const raw = crypto.randomBytes(Math.ceil(length * 1.5)).toString('base64url');
    const clean = raw.replace(/[^A-Za-z0-9]/g, '');
    if (clean.length >= length) return clean.slice(0, length);
  }
  return crypto.randomBytes(length).toString('hex').slice(0, length);
}

export function generateId(prefix = '') {
  const id = crypto.randomBytes(8).toString('hex');
  return prefix ? `${prefix}_${id}` : id;
}

/** Short stable viewer id for multi-client tracking (same IP OK). */
export function generateViewerId() {
  return crypto.randomBytes(9).toString('base64url');
}

export function parseCookies(req) {
  const header = req?.headers?.cookie;
  if (!header) return {};
  const out = {};
  for (const part of String(header).split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

export function viewerCookieName(token) {
  // Path-scoped cookie per share token
  const safe = String(token || '')
    .replace(/[^A-Za-z0-9_-]/g, '')
    .slice(0, 24);
  return `iptv_sid_${safe || 'x'}`;
}

export function isValidViewerId(id) {
  return typeof id === 'string' && /^[A-Za-z0-9_-]{6,48}$/.test(id);
}

export function encodeUpstream(url) {
  return Buffer.from(url, 'utf8').toString('base64url');
}

export function decodeUpstream(encoded) {
  return Buffer.from(encoded, 'base64url').toString('utf8');
}

export function resolveUrl(base, relative) {
  try {
    return new URL(relative, base).href;
  } catch {
    return null;
  }
}

export function isProbablyPlaylist(contentType, bodyText) {
  const ct = (contentType || '').toLowerCase();
  // Never treat binary MPEG-TS / fMP4 as playlist
  if (
    ct.includes('mp2t') ||
    ct.includes('mp4') ||
    ct.includes('octet-stream') ||
    ct.includes('video/') ||
    ct.includes('audio/')
  ) {
    // …unless content-type is wrong and body clearly starts with M3U tags
    const head = (bodyText || '').trimStart().slice(0, 12);
    if (!(head.startsWith('#EXTM3U') || head.startsWith('#EXT-X-'))) {
      return false;
    }
  }
  if (
    ct.includes('mpegurl') ||
    ct.includes('m3u8') ||
    ct.includes('application/vnd.apple.mpegurl') ||
    ct.includes('application/x-mpegurl')
  ) {
    return true;
  }
  const head = (bodyText || '').trimStart().slice(0, 12);
  return head.startsWith('#EXTM3U') || head.startsWith('#EXT-X-');
}

export function formatBytes(n) {
  if (n == null || Number.isNaN(n)) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let v = Math.max(0, Number(n));
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v < 10 && i > 0 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
}

/**
 * Human-readable client name from User-Agent (monitor / history).
 * e.g. "VLC 3.0.23", "Chrome 131", "Firefox 128", "Safari", "curl"
 */
export function formatClient(userAgent) {
  const ua = String(userAgent || '').trim();
  if (!ua) return 'Unknown';

  // Media players first (often embed a browser-like UA otherwise)
  let m = ua.match(/VLC\/([\d.]+)/i);
  if (m) return `VLC ${m[1]}`;
  if (/LibVLC/i.test(ua) && !/VLC\//i.test(ua)) return 'VLC';

  m = ua.match(/mpv\s*([\d.]+)?/i);
  if (m) return m[1] ? `mpv ${m[1]}` : 'mpv';

  m = ua.match(/Kodi\/([\d.]+)/i);
  if (m) return `Kodi ${m[1]}`;
  if (/\bKodi\b/i.test(ua)) return 'Kodi';

  m = ua.match(/ExoPlayer(?:Lib)?\/([\d.]+)/i);
  if (m) return `ExoPlayer ${m[1]}`;

  if (/TiviMate/i.test(ua)) return 'TiviMate';
  if (/IPTV\s*Smarters/i.test(ua)) return 'IPTV Smarters';
  if (/GSE SMART/i.test(ua)) return 'GSE Smart IPTV';
  if (/Perfect Player/i.test(ua)) return 'Perfect Player';
  if (/MXPlayer/i.test(ua)) return 'MX Player';
  if (/Lavf\//i.test(ua)) return 'FFmpeg/Lavf';

  m = ua.match(/curl\/([\d.]+)/i);
  if (m) return `curl ${m[1]}`;
  m = ua.match(/Wget\/([\d.]+)/i);
  if (m) return `wget ${m[1]}`;
  if (/python-requests/i.test(ua)) return 'Python';
  if (/Go-http-client/i.test(ua)) return 'Go HTTP';
  if (/node-fetch|undici|axios/i.test(ua)) return 'Node';

  // Browsers (order matters: Edge/Opera/Edg before Chrome)
  m = ua.match(/Edg(?:e|A|iOS)?\/([\d.]+)/i);
  if (m) return `Edge ${m[1].split('.')[0]}`;
  m = ua.match(/OPR\/([\d.]+)/i);
  if (m) return `Opera ${m[1].split('.')[0]}`;
  m = ua.match(/Firefox\/([\d.]+)/i);
  if (m) return `Firefox ${m[1].split('.')[0]}`;
  m = ua.match(/Chrome\/([\d.]+)/i);
  if (m && !/Chromium/i.test(ua)) return `Chrome ${m[1].split('.')[0]}`;
  m = ua.match(/Chromium\/([\d.]+)/i);
  if (m) return `Chromium ${m[1].split('.')[0]}`;
  m = ua.match(/Version\/([\d.]+).*Safari/i);
  if (m) return `Safari ${m[1].split('.')[0]}`;
  if (/Safari\//i.test(ua) && !/Chrome/i.test(ua)) return 'Safari';

  if (/Android/i.test(ua)) return 'Android';
  if (/iPhone|iPad|iPod/i.test(ua)) return 'iOS';
  if (/Windows/i.test(ua)) return 'Windows app';
  if (/Macintosh|Mac OS/i.test(ua)) return 'Mac app';
  if (/Linux/i.test(ua)) return 'Linux app';

  // Fallback: first token, short
  const first = ua.split(/[\s(/]/)[0] || 'Unknown';
  return first.length > 24 ? `${first.slice(0, 23)}…` : first;
}

export function formatDuration(ms) {
  if (ms == null || ms < 0) return '-';
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h > 0) return `${h}h ${m}m ${sec}s`;
  if (m > 0) return `${m}m ${sec}s`;
  return `${sec}s`;
}

export function formatDate(iso) {
  if (!iso) return '-';
  try {
    return new Date(iso).toLocaleString();
  } catch {
    return String(iso);
  }
}

export function truncate(str, len = 48) {
  const s = String(str ?? '');
  if (s.length <= len) return s;
  return `${s.slice(0, len - 1)}…`;
}

export function matchQuery(text, query) {
  if (!query) return true;
  const t = String(text || '').toLowerCase();
  const parts = String(query).toLowerCase().split(/\s+/).filter(Boolean);
  return parts.every((p) => t.includes(p));
}

/** Parse simple duration: 30m, 2h, 1d, 3600s, or ms number */
export function parseDurationToMs(input) {
  if (input == null || input === '') return null;
  if (typeof input === 'number') return input;
  const s = String(input).trim();
  if (/^\d+$/.test(s)) return Number(s) * 1000;
  const m = s.match(/^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)$/i);
  if (!m) return null;
  const n = Number(m[1]);
  const u = m[2].toLowerCase();
  const mult = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };
  return Math.round(n * mult[u]);
}

export function clientIp(req) {
  const xff = req.headers['x-forwarded-for'];
  if (xff) return String(xff).split(',')[0].trim();
  return req.socket?.remoteAddress || req.ip || 'unknown';
}

export function safeJsonParse(str, fallback = null) {
  try {
    return JSON.parse(str);
  } catch {
    return fallback;
  }
}

/** Basic Cyrillic → Latin so share URLs stay ASCII (VLC / some players break on %D0… paths). */
const CYR_TO_LAT = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'zh', з: 'z',
  и: 'i', й: 'y', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r',
  с: 's', т: 't', у: 'u', ф: 'f', х: 'h', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'sch',
  ъ: '', ы: 'y', ь: '', э: 'e', ю: 'yu', я: 'ya',
  і: 'i', ї: 'yi', є: 'ye', ґ: 'g',
};

/**
 * Human-readable ASCII URL slug from a channel title.
 * Safe for HLS players: [a-z0-9-]+ only (no percent-encoding needed).
 */
export function slugify(input, { maxLength = 64 } = {}) {
  let s = String(input || '')
    .trim()
    .toLowerCase()
    .replace(/[''`]/g, '');
  // transliterate cyrillic
  s = s.replace(/[а-яёіїєґ]/g, (ch) => CYR_TO_LAT[ch] ?? '');
  // drop remaining non-ascii letters, keep latin alnum
  s = s
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLength)
    .replace(/-+$/g, '');
  if (!s) s = 'channel';
  return s;
}

/** True if slug is safe as a bare path segment (no encoding). */
export function isSafePathSlug(slug) {
  return typeof slug === 'string' && /^[a-z0-9]+(?:-[a-z0-9]+)*$/i.test(slug);
}

/** Public share URL: /v/<shortId>/<slug>.m3u8 */
export function buildStreamUrl(publicBase, link) {
  const base = String(publicBase || '').replace(/\/$/, '');
  let slug = link.channelSlug || slugify(link.channelName || link.label || 'stream');
  if (!isSafePathSlug(slug)) slug = slugify(slug);
  if (!isSafePathSlug(slug)) slug = 'stream';
  // ASCII-only — avoid encodeURIComponent so players never see %XX in the path
  return `${base}/v/${link.shortId}/${slug}.m3u8`;
}

/** Path key used in /v/<key>/… (prefer short id for share-friendly URLs). */
export function publicShareKey(link) {
  return link?.shortId || link?.token || '';
}
