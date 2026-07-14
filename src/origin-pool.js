/**
 * Shared origin access for HLS channels.
 *
 * Guarantees (cross-link, cross-client):
 *   - At most ONE concurrent HTTP request to the origin per channel
 *   - Identical resource URLs are fetched once and coalesced
 *   - Playlists/segments are cached briefly so many viewers look like one user
 *
 * Channel identity is the playlist entry URL (link.channelUrl), not the share token.
 */

const DEFAULTS = {
  playlistTtlMs: 1_500,
  segmentTtlMs: 60_000,
  maxCacheBytesPerChannel: 80 * 1024 * 1024,
  maxCacheEntriesPerChannel: 48,
  channelIdleMs: 120_000,
  maxUpstreamRetries: 2,
};

export class ChannelOriginPool {
  /**
   * @param {object} opts
   * @param {string} opts.userAgent
   * @param {number} opts.fetchTimeoutMs
   * @param {number} opts.segmentTimeoutMs
   * @param {number} [opts.playlistTtlMs]
   * @param {number} [opts.segmentTtlMs]
   * @param {number} [opts.maxCacheBytesPerChannel]
   * @param {number} [opts.maxCacheEntriesPerChannel]
   * @param {number} [opts.channelIdleMs]
   */
  constructor(opts = {}) {
    this.userAgent =
      opts.userAgent ||
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';
    this.fetchTimeoutMs = opts.fetchTimeoutMs || 20_000;
    this.segmentTimeoutMs = opts.segmentTimeoutMs || 90_000;
    this.playlistTtlMs = opts.playlistTtlMs ?? DEFAULTS.playlistTtlMs;
    this.segmentTtlMs = opts.segmentTtlMs ?? DEFAULTS.segmentTtlMs;
    this.maxCacheBytesPerChannel =
      opts.maxCacheBytesPerChannel ?? DEFAULTS.maxCacheBytesPerChannel;
    this.maxCacheEntriesPerChannel =
      opts.maxCacheEntriesPerChannel ?? DEFAULTS.maxCacheEntriesPerChannel;
    this.channelIdleMs = opts.channelIdleMs ?? DEFAULTS.channelIdleMs;
    this.maxUpstreamRetries = opts.maxUpstreamRetries ?? DEFAULTS.maxUpstreamRetries;

    /** @type {Map<string, ChannelSession>} */
    this.channels = new Map();
    this.stats = {
      cacheHits: 0,
      cacheMisses: 0,
      coalesced: 0,
      upstreamFetches: 0,
      upstreamErrors: 0,
      bytesFromOrigin: 0,
      bytesServed: 0,
    };

    this._sweepTimer = setInterval(() => this._sweepIdle(), 30_000);
    if (this._sweepTimer.unref) this._sweepTimer.unref();
  }

  /**
   * Fetch (or serve from shared cache) one upstream resource for a channel.
   * Client AbortSignals never cancel origin work used by other clients.
   *
   * @param {object} p
   * @param {string} p.channelKey - canonical channel (entry) URL
   * @param {string} p.upstreamUrl - playlist or segment URL
   * @param {boolean} [p.isPlaylistHint]
   * @param {boolean} [p.isHead]
   * @returns {Promise<OriginResource>}
   */
  async getResource({ channelKey, upstreamUrl, isPlaylistHint = false, isHead = false }) {
    const key = normalizeChannelKey(channelKey || upstreamUrl);
    const session = this._getOrCreate(key);
    session.touch();

    const result = await session.get(upstreamUrl, { isPlaylistHint, isHead });
    this.stats.bytesServed += result.body?.length || 0;
    return result;
  }

  _getOrCreate(key) {
    let s = this.channels.get(key);
    if (!s) {
      s = new ChannelSession(key, this);
      this.channels.set(key, s);
    }
    return s;
  }

  _sweepIdle() {
    const now = Date.now();
    for (const [key, session] of this.channels) {
      if (session.isBusy()) continue;
      if (now - session.lastUsedAt > this.channelIdleMs) {
        session.clearCache();
        this.channels.delete(key);
      } else {
        session.evictExpired();
      }
    }
  }

  /**
   * Snapshot for /api/status and health.
   */
  getStats() {
    const channels = [];
    for (const session of this.channels.values()) {
      channels.push(session.snapshot());
    }
    return {
      ...this.stats,
      activeChannels: this.channels.size,
      openUpstreamConnections: channels.reduce((n, c) => n + (c.upstreamBusy ? 1 : 0), 0),
      channels: channels.sort((a, b) => b.cacheBytes - a.cacheBytes),
    };
  }

  destroy() {
    clearInterval(this._sweepTimer);
    for (const s of this.channels.values()) s.clearCache();
    this.channels.clear();
  }
}

/**
 * One channel = one origin "user": serial upstream queue + shared resource cache.
 */
class ChannelSession {
  /**
   * @param {string} key
   * @param {ChannelOriginPool} pool
   */
  constructor(key, pool) {
    this.key = key;
    this.pool = pool;
    /** @type {Map<string, CachedEntry>} */
    this.cache = new Map();
    /** @type {Map<string, Promise<OriginResource>>} */
    this.inflight = new Map();
    this.cacheBytes = 0;
    this.lastUsedAt = Date.now();
    this.upstreamBusy = false;
    this.upstreamFetches = 0;
    this.cacheHits = 0;
    this.coalesced = 0;
    /** Serial chain — never more than one origin request at a time for this channel */
    this._tail = Promise.resolve();
  }

  touch() {
    this.lastUsedAt = Date.now();
  }

  isBusy() {
    return this.upstreamBusy || this.inflight.size > 0;
  }

  /**
   * @param {string} upstreamUrl
   * @param {{ isPlaylistHint?: boolean, isHead?: boolean }} opts
   * @returns {Promise<OriginResource>}
   */
  async get(upstreamUrl, opts = {}) {
    this.touch();
    const url = String(upstreamUrl);

    const cached = this.cache.get(url);
    if (cached && cached.expiresAt > Date.now()) {
      this.cacheHits += 1;
      this.pool.stats.cacheHits += 1;
      cached.hits += 1;
      return {
        status: cached.status,
        headers: cached.headers,
        body: cached.body,
        contentType: cached.contentType,
        isPlaylist: cached.isPlaylist,
        fromCache: true,
        fromCoalesce: false,
        channelKey: this.key,
      };
    }

    const existing = this.inflight.get(url);
    if (existing) {
      this.coalesced += 1;
      this.pool.stats.coalesced += 1;
      const res = await existing;
      return { ...res, fromCache: false, fromCoalesce: true };
    }

    this.pool.stats.cacheMisses += 1;

    const job = this._enqueue(() => this._fetchAndStore(url, opts));
    this.inflight.set(url, job);
    try {
      return await job;
    } finally {
      if (this.inflight.get(url) === job) this.inflight.delete(url);
    }
  }

  /**
   * Run fn exclusively on this channel's origin connection.
   * @template T
   * @param {() => Promise<T>} fn
   * @returns {Promise<T>}
   */
  _enqueue(fn) {
    const run = this._tail.then(() => fn());
    // Keep queue alive after failures
    this._tail = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  /**
   * @param {string} url
   * @param {{ isPlaylistHint?: boolean, isHead?: boolean }} opts
   */
  async _fetchAndStore(url, opts) {
    this.upstreamBusy = true;
    this.upstreamFetches += 1;
    this.pool.stats.upstreamFetches += 1;
    this.touch();

    const isPlaylistHint =
      opts.isPlaylistHint ||
      /\.m3u8(\?|$)/i.test(url) ||
      /\/playlist(\?|$)/i.test(url) ||
      /\/index(\?|$)/i.test(url);

    const timeoutMs = isPlaylistHint
      ? this.pool.fetchTimeoutMs
      : Math.max(this.pool.fetchTimeoutMs, this.pool.segmentTimeoutMs);

    try {
      const raw = await this._fetchBuffered(url, {
        timeoutMs,
        method: opts.isHead ? 'HEAD' : 'GET',
      });

      const contentType = raw.headers['content-type'] || '';
      const looksTs = raw.body.length > 0 && raw.body[0] === 0x47;
      const headText = looksTs ? '' : raw.body.subarray(0, 64).toString('utf8');
      const isPlaylist =
        !looksTs &&
        (isPlaylistHint ||
          /mpegurl|m3u8/i.test(contentType) ||
          headText.trimStart().startsWith('#EXTM3U') ||
          headText.trimStart().startsWith('#EXT-X-'));

      const ttl = isPlaylist ? this.pool.playlistTtlMs : this.pool.segmentTtlMs;
      const entry = {
        status: raw.status,
        headers: raw.headers,
        body: raw.body,
        contentType,
        isPlaylist,
        expiresAt: Date.now() + ttl,
        size: raw.body.length,
        storedAt: Date.now(),
        hits: 0,
      };

      // Only cache successful media/playlist payloads
      if (raw.status >= 200 && raw.status < 400) {
        this._putCache(url, entry);
      }

      this.pool.stats.bytesFromOrigin += raw.body.length;

      return {
        status: entry.status,
        headers: entry.headers,
        body: entry.body,
        contentType: entry.contentType,
        isPlaylist: entry.isPlaylist,
        fromCache: false,
        fromCoalesce: false,
        channelKey: this.key,
      };
    } catch (err) {
      this.pool.stats.upstreamErrors += 1;
      throw err;
    } finally {
      this.upstreamBusy = false;
      this.touch();
    }
  }

  async _fetchBuffered(url, { timeoutMs, method = 'GET' }, attempt = 0) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const headers = buildOriginHeaders(url, this.pool.userAgent);
      const res = await fetch(url, {
        method,
        headers,
        signal: ac.signal,
        redirect: 'follow',
      });

      if (
        attempt < this.pool.maxUpstreamRetries &&
        (res.status === 502 ||
          res.status === 503 ||
          res.status === 504 ||
          res.status === 408)
      ) {
        await sleep(300 * (attempt + 1));
        return this._fetchBuffered(url, { timeoutMs, method }, attempt + 1);
      }

      const headerObj = headersToObject(res.headers);
      let body = Buffer.alloc(0);
      if (method !== 'HEAD' && res.body) {
        body = Buffer.from(await res.arrayBuffer());
      }

      return { status: res.status, headers: headerObj, body };
    } catch (err) {
      if (attempt < this.pool.maxUpstreamRetries && err.name !== 'AbortError') {
        await sleep(400 * (attempt + 1));
        return this._fetchBuffered(url, { timeoutMs, method }, attempt + 1);
      }
      if (err.name === 'AbortError') {
        throw new Error(`Upstream timeout after ${timeoutMs}ms`);
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  /** @param {string} url @param {CachedEntry} entry */
  _putCache(url, entry) {
    const prev = this.cache.get(url);
    if (prev) {
      this.cacheBytes -= prev.size;
      this.cache.delete(url);
    }

    while (
      (this.cacheBytes + entry.size > this.pool.maxCacheBytesPerChannel ||
        this.cache.size >= this.pool.maxCacheEntriesPerChannel) &&
      this.cache.size > 0
    ) {
      this._evictOne();
    }

    if (entry.size > this.pool.maxCacheBytesPerChannel) {
      return;
    }

    this.cache.set(url, entry);
    this.cacheBytes += entry.size;
  }

  _evictOne() {
    let victimKey = null;
    let victimScore = Infinity;
    const now = Date.now();
    for (const [k, e] of this.cache) {
      const expiredBoost = e.expiresAt <= now ? -1e15 : 0;
      const score = expiredBoost + e.storedAt + e.hits * 1000;
      if (score < victimScore) {
        victimScore = score;
        victimKey = k;
      }
    }
    if (victimKey) {
      const e = this.cache.get(victimKey);
      this.cacheBytes -= e.size;
      this.cache.delete(victimKey);
    }
  }

  evictExpired() {
    const now = Date.now();
    for (const [k, e] of this.cache) {
      if (e.expiresAt <= now) {
        this.cacheBytes -= e.size;
        this.cache.delete(k);
      }
    }
  }

  clearCache() {
    this.cache.clear();
    this.cacheBytes = 0;
  }

  snapshot() {
    return {
      channelKey: this.key,
      channelHost: safeHost(this.key),
      cacheEntries: this.cache.size,
      cacheBytes: this.cacheBytes,
      upstreamBusy: this.upstreamBusy,
      inflight: this.inflight.size,
      upstreamFetches: this.upstreamFetches,
      cacheHits: this.cacheHits,
      coalesced: this.coalesced,
      lastUsedAt: new Date(this.lastUsedAt).toISOString(),
    };
  }
}

function buildOriginHeaders(upstreamUrl, userAgent) {
  const headers = {
    'User-Agent': userAgent,
    Accept: '*/*',
    'Accept-Language': 'en-US,en;q=0.9',
    'Accept-Encoding': 'identity',
    Connection: 'keep-alive',
  };
  try {
    const u = new URL(upstreamUrl);
    headers.Referer = `${u.origin}/`;
    headers.Origin = u.origin;
  } catch {
    /* ignore */
  }
  return headers;
}

function headersToObject(headers) {
  const out = {};
  if (!headers || typeof headers.forEach !== 'function') return out;
  headers.forEach((value, key) => {
    out[String(key).toLowerCase()] = value;
  });
  return out;
}

export function normalizeChannelKey(url) {
  try {
    const u = new URL(url);
    u.hash = '';
    let path = u.pathname;
    if (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1);
    u.pathname = path;
    return u.href;
  } catch {
    return String(url || '');
  }
}

function safeHost(url) {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * @typedef {object} CachedEntry
 * @property {number} status
 * @property {Record<string, string>} headers
 * @property {Buffer} body
 * @property {string} contentType
 * @property {boolean} isPlaylist
 * @property {number} expiresAt
 * @property {number} size
 * @property {number} storedAt
 * @property {number} hits
 */

/**
 * @typedef {object} OriginResource
 * @property {number} status
 * @property {Record<string, string>} headers
 * @property {Buffer} body
 * @property {string} contentType
 * @property {boolean} isPlaylist
 * @property {boolean} fromCache
 * @property {boolean} fromCoalesce
 * @property {string} channelKey
 */
