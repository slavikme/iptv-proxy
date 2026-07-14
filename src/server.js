import http from 'node:http';
import { URL } from 'node:url';
import { Store } from './store.js';
import { ConnectionTracker } from './connections.js';
import { ChannelOriginPool } from './origin-pool.js';
import { PlayTicketStore } from './play-tickets.js';
import { handleAdminApi } from './admin-api.js';
import { loadConfig, resolvePublicBase } from './config.js';
import { rewritePlaylist, playlistBaseUrl, playerMediaUrl } from './hls.js';
import {
  clientIp,
  decodeUpstream,
  formatClient,
  generateViewerId,
  isProbablyPlaylist,
  isValidViewerId,
  publicShareKey,
  slugify,
  viewerCookieName,
} from './utils.js';

export class ProxyServer {
  constructor(config) {
    this.config = config;
    this.store = new Store(config.dataDir);
    this.connections = new ConnectionTracker(config.sessionIdleMs);
    this.playTickets = new PlayTicketStore();
    this.originPool = new ChannelOriginPool({
      userAgent: config.userAgent,
      fetchTimeoutMs: config.fetchTimeoutMs,
      segmentTimeoutMs: config.segmentTimeoutMs,
      playlistTtlMs: config.playlistCacheMs,
      segmentTtlMs: config.segmentCacheMs,
      maxCacheBytesPerChannel: config.originMaxCacheBytes,
      maxCacheEntriesPerChannel: config.originMaxCacheEntries,
      channelIdleMs: config.originChannelIdleMs,
    });
    /** @type {Map<string, AbortController>} requestId -> AbortController (client-side only) */
    this.abortControllers = new Map();
    /** kicked session ids */
    this.kickedSessions = new Set();
    this.server = null;
    this.startedAt = null;
  }

  async start() {
    if (this.server) return this;
    this.server = http.createServer({ keepAlive: true }, (req, res) => {
      this.handle(req, res).catch((err) => {
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        }
        res.end(`Proxy error: ${err.message || err}`);
      });
    });
    this.server.headersTimeout = 120_000;
    this.server.requestTimeout = 0; // long-lived media streams
    this.server.timeout = 0;

    await new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.config.port, this.config.host, () => {
        this.server.off('error', reject);
        this.startedAt = new Date().toISOString();
        resolve();
      });
    });
    return this;
  }

  async stop() {
    for (const ac of this.abortControllers.values()) {
      ac.abort();
    }
    this.abortControllers.clear();
    this.originPool.destroy();
    this.playTickets.destroy();
    if (!this.server) return;
    await new Promise((resolve) => this.server.close(() => resolve()));
    this.server = null;
  }

  getPublicBase(req) {
    return resolvePublicBase(this.config, req);
  }

  async handle(req, res) {
    const host = req.headers.host || `localhost:${this.config.port}`;
    const url = new URL(req.url || '/', `http://${host}`);
    const path = url.pathname;
    const t0 = Date.now();
    const ip = clientIp(req);
    const client = formatClient(req.headers['user-agent'] || '');
    let accessMeta = {};

    // Access log for every finished / aborted request (stdout → docker logs)
    const logAccess = (extra = {}) => {
      if (res[Symbol.for('iptvLogged')]) return;
      res[Symbol.for('iptvLogged')] = true;
      const ms = Date.now() - t0;
      const status = res.statusCode || 0;
      const bytes = Number(res.getHeader?.('content-length') || accessMeta.bytes || 0);
      const kind = accessMeta.kind || (path.startsWith('/v/') ? 'stream' : 'other');
      const flags = [
        accessMeta.cache ? `cache=${accessMeta.cache}` : null,
        accessMeta.aborted ? 'aborted' : null,
        accessMeta.channel ? `ch=${accessMeta.channel}` : null,
        accessMeta.viewerId ? `vid=${accessMeta.viewerId}` : null,
        accessMeta.shareKey ? `key=${accessMeta.shareKey}` : null,
        accessMeta.originMs != null ? `origin=${accessMeta.originMs}ms` : null,
      ]
        .filter(Boolean)
        .join(' ');
      console.log(
        `[access] ${req.method} ${path} → ${status} ${ms}ms ${bytes}B ip=${ip} host=${host} client=${client}${flags ? ` ${flags}` : ''} kind=${kind}`
      );
    };
    res.on('finish', () => logAccess());
    res.on('close', () => {
      if (!res.writableEnded) logAccess({ aborted: true });
      accessMeta.aborted = !res.writableEnded;
    });
    // Allow handlers to attach fields
    res.accessMeta = accessMeta;

    if (req.method === 'OPTIONS') {
      // Public CORS preflight only for stream paths; admin is not browser-public
      if (path.startsWith('/v/')) {
        res.writeHead(204, corsHeaders());
        res.end();
        return;
      }
      if (!this.requireAdmin(req, res)) return;
      res.writeHead(204, corsHeaders());
      res.end();
      return;
    }

    // Admin / ops — not public (share links are only under /v/…)
    if (path === '/' || path === '/health') {
      if (!this.requireAdmin(req, res)) return;
      const origin = this.originPool.getStats();
      json(res, 200, {
        ok: true,
        service: 'iptv-proxy',
        uptime: this.startedAt,
        activeConnections: this.connections.list().length,
        originSharing: {
          activeChannels: origin.activeChannels,
          openUpstreamConnections: origin.openUpstreamConnections,
          cacheHits: origin.cacheHits,
          coalesced: origin.coalesced,
          upstreamFetches: origin.upstreamFetches,
        },
      });
      return;
    }

    // GET /v/:key/p|c/:viewerId/u/:encoded  — segment / nested playlist
    const proxyViewerMatch = path.match(
      /^\/v\/([^/]+)\/(?:p|c)\/([A-Za-z0-9_-]+)\/u\/([A-Za-z0-9_-]+)\/?$/
    );
    if (proxyViewerMatch && (req.method === 'GET' || req.method === 'HEAD')) {
      await this.serveUpstream(
        req,
        res,
        proxyViewerMatch[1],
        proxyViewerMatch[3],
        proxyViewerMatch[2]
      );
      return;
    }

    // GET /v/:key/u/:encoded  — legacy (no viewer id)
    const proxyMatch = path.match(/^\/v\/([^/]+)\/u\/([A-Za-z0-9_-]+)\/?$/);
    if (proxyMatch && (req.method === 'GET' || req.method === 'HEAD')) {
      await this.serveUpstream(req, res, proxyMatch[1], proxyMatch[2], null);
      return;
    }

    // GET /v/:key/p|c/:viewerId[/<slug>.m3u8]  — per-player sticky playlist
    // Optional ?t=ticket for one-time claim / multi-instance fork
    const entryViewerMatch = path.match(
      /^\/v\/([^/]+)\/(?:p|c)\/([A-Za-z0-9_-]+)(?:\/[^/]*\.m3u8|\/index\.m3u8)?\/?$/i
    );
    if (entryViewerMatch && req.method === 'GET') {
      const ticket = url.searchParams.get('t') || url.searchParams.get('ticket') || '';
      await this.serveEntry(req, res, entryViewerMatch[1], entryViewerMatch[2], ticket);
      return;
    }

    // GET /v/:shortId/<slug>.m3u8  — share-friendly entry (preferred)
    // Also: /v/:key[/index.m3u8]  — bare / legacy token entry
    const entrySlugMatch = path.match(/^\/v\/([^/]+)\/([^/]+)\.m3u8\/?$/i);
    if (entrySlugMatch && req.method === 'GET') {
      await this.serveEntryBootstrap(req, res, entrySlugMatch[1]);
      return;
    }

    const entryMatch = path.match(/^\/v\/([^/]+)(?:\/index\.m3u8)?\/?$/i);
    if (entryMatch && req.method === 'GET') {
      await this.serveEntryBootstrap(req, res, entryMatch[1]);
      return;
    }

    if (path.startsWith('/api/')) {
      if (!this.requireAdmin(req, res)) return;
      await this.serveApi(req, res, path, url);
      return;
    }

    // Do not leak route map to the public
    if (path.startsWith('/v/')) {
      json(res, 404, { error: 'not_found' });
      return;
    }
    text(res, 404, 'Not found');
  }

  /**
   * Admin routes: loopback always; remote only with IPTV_ADMIN_SECRET.
   * Uses socket address (not X-Forwarded-For) so clients cannot spoof localhost.
   * @returns {boolean} true if authorized
   */
  requireAdmin(req, res) {
    if (isAdminAuthorized(req, this.config.adminSecret)) return true;
    const hasSecret = Boolean(this.config.adminSecret);
    json(res, 401, {
      error: 'unauthorized',
      message: hasSecret
        ? 'Admin routes require X-Api-Key or Authorization: Bearer <IPTV_ADMIN_SECRET> (or call from localhost inside the container)'
        : 'Admin routes are localhost-only. Set IPTV_ADMIN_SECRET to allow remote admin access with an API key.',
    });
    return false;
  }

  /**
   * Bare share link:
   *   /v/<shortId>/<slug>.m3u8   (preferred)
   *   /v/<token>[/index.m3u8]    (legacy)
   *
   * Serves the real media playlist directly (no synthetic master / ticket / 302).
   * Nested masters + redirects break many mobile players (VLC on iOS).
   * Segment URLs still embed a fresh viewerId for session tracking.
   */
  async serveEntryBootstrap(req, res, key) {
    const ip = clientIp(req);
    const ua = req.headers['user-agent'] || '';
    const access = this.store.validateAccess(key, { activeCount: 0 });
    if (!access.ok) {
      console.log(
        `[access] DENIED key=${key} reason=${access.reason} ip=${ip} client=${formatClient(ua)} path=${req.url}`
      );
      this.store.appendHistory({
        type: 'denied',
        token: key,
        reason: access.reason,
        ip,
        userAgent: ua,
        client: formatClient(ua),
      });
      const code = access.reason === 'not_found' ? 404 : 403;
      text(res, code, `Access denied: ${access.reason}`);
      return;
    }

    const token = access.link.token;
    const sessions = this.connections.list({ token });
    if (access.link.maxClients > 0 && sessions.length >= access.link.maxClients) {
      text(res, 403, 'Access denied: max_clients');
      return;
    }

    // New viewer id per open; serve origin playlist rewritten under /p/<viewerId>/
    const viewerId = generateViewerId();
    await this.serveEntry(req, res, key, viewerId, '');
  }

  /**
   * Media playlist for one player. Handles one-time ?t= tickets for multi-instance.
   * `key` may be shortId or token (resolved via store).
   */
  async serveEntry(req, res, key, viewerId, ticket = '') {
    const ip = clientIp(req);
    const ua = req.headers['user-agent'] || '';
    const client = formatClient(ua);
    const publicBase = this.getPublicBase(req);

    let vid = isValidViewerId(viewerId) ? viewerId : generateViewerId();

    const preliminary = this.store.getLink(key);
    if (!preliminary) {
      text(res, 404, 'Access denied: not_found');
      return;
    }
    const token = preliminary.token;
    const shareKey = publicShareKey(preliminary);
    const slug =
      preliminary.channelSlug ||
      slugify(preliminary.channelName || preliminary.label || 'stream');

    // One-time ticket: first claim sticks to viewerId; reuse forks a new viewer
    if (ticket) {
      const result = this.playTickets.claim(ticket, token, vid);
      if (result.action === 'claim') {
        // Redirect to clean URL (no ?t=) so live re-polls don't re-hit the ticket
        const clean = playerMediaUrl(publicBase, shareKey, result.viewerId, null, slug);
        res.writeHead(302, {
          ...corsHeaders(),
          Location: clean,
          'Cache-Control': 'no-store, no-cache, must-revalidate, private, max-age=0',
          Pragma: 'no-cache',
          Expires: '0',
          'X-Viewer-Id': result.viewerId,
        });
        res.end();
        return;
      }
      if (result.action === 'fork') {
        // Second instance of same client with cached master playlist
        const clean = playerMediaUrl(publicBase, shareKey, result.viewerId, null, slug);
        res.writeHead(302, {
          ...corsHeaders(),
          Location: clean,
          'Cache-Control': 'no-store, no-cache, must-revalidate, private, max-age=0',
          Pragma: 'no-cache',
          Expires: '0',
          'X-Viewer-Id': result.viewerId,
          'X-Viewer-Fork': '1',
        });
        res.end();
        return;
      }
      // invalid ticket — fall through with path viewerId
    }

    const existing = this.connections.list({ token });
    const already = existing.some(
      (s) => s.viewerId === vid && (s.client || formatClient(s.userAgent)) === client
    );
    const activeCount = already ? existing.length - 1 : existing.length;

    const access = this.store.validateAccess(key, { activeCount });
    if (!access.ok) {
      this.store.appendHistory({
        type: 'denied',
        token,
        reason: access.reason,
        ip,
        userAgent: ua,
        client: formatClient(ua),
        viewerId: vid,
      });
      const code = access.reason === 'not_found' ? 404 : 403;
      text(res, code, `Access denied: ${access.reason}`);
      return;
    }

    await this.proxyResource(req, res, {
      token,
      link: access.link,
      upstreamUrl: access.link.channelUrl,
      isEntry: true,
      viewerId: vid,
    });
  }

  async serveUpstream(req, res, key, encoded, viewerId) {
    let upstreamUrl;
    try {
      upstreamUrl = decodeUpstream(encoded);
    } catch {
      text(res, 400, 'Invalid upstream encoding');
      return;
    }

    if (!/^https?:\/\//i.test(upstreamUrl)) {
      text(res, 400, 'Only http(s) upstream URLs are allowed');
      return;
    }

    const access = this.store.validateAccess(key, { activeCount: 0 });
    if (!access.ok) {
      const code = access.reason === 'not_found' ? 404 : 403;
      text(res, code, `Access denied: ${access.reason}`);
      return;
    }

    const token = access.link.token;

    // Prefer path viewer id; legacy /u/ URLs get a weak stable id (ip+ua) only as fallback
    const ua = req.headers['user-agent'] || '';
    const client = formatClient(ua);
    const vid = isValidViewerId(viewerId)
      ? viewerId
      : this.legacyViewerId(req, token);
    const ip = clientIp(req);
    const sessions = this.connections.list({ token });
    const hasSession = sessions.some(
      (s) => s.viewerId === vid && (s.client || formatClient(s.userAgent)) === client
    );
    if (
      access.link.maxClients > 0 &&
      !hasSession &&
      sessions.length >= access.link.maxClients
    ) {
      text(res, 403, 'Access denied: max_clients');
      return;
    }

    await this.proxyResource(req, res, {
      token,
      link: access.link,
      upstreamUrl,
      isEntry: false,
      viewerId: vid,
    });
  }

  /**
   * Fallback only for legacy segment URLs without /c/:viewerId/.
   * Not used for normal sticky playback after redirect.
   */
  legacyViewerId(req, token) {
    const ip = clientIp(req);
    const ua = String(req.headers['user-agent'] || '').slice(0, 120);
    // Stable per token+ip+ua so one legacy player doesn't spawn a session per segment
    const raw = `${token}|${ip}|${ua}`;
    let h = 0;
    for (let i = 0; i < raw.length; i += 1) h = (h * 31 + raw.charCodeAt(i)) >>> 0;
    return `L${h.toString(36)}`;
  }

  /**
   * Serve a playlist or segment via the shared origin pool.
   * Many clients / share-links for the same channel → one origin connection.
   * Viewer tracking is per viewerId (not per IP).
   */
  async proxyResource(req, res, { token, link, upstreamUrl, isEntry, viewerId }) {
    const ip = clientIp(req);
    const vid = viewerId || this.resolveViewerId(req, token, null);
    const t0 = Date.now();
    const meta = res.accessMeta || {};
    meta.kind = isEntry ? 'entry' : 'resource';
    meta.channel = link.channelName || '';
    meta.viewerId = vid;
    meta.shareKey = publicShareKey(link);
    const { request, session } = this.connections.startRequest({
      token,
      linkId: link.id,
      channelName: link.channelName,
      ip,
      userAgent: req.headers['user-agent'] || '',
      path: req.url,
      viewerId: vid,
    });

    // Tune socket for media over WAN (avoid Nagle delaying small/chunked writes)
    try {
      req.socket?.setNoDelay?.(true);
      req.socket?.setKeepAlive?.(true, 10_000);
      res.socket?.setNoDelay?.(true);
    } catch {
      /* ignore */
    }

    // Client abort only ends our response bookkeeping — origin fetch continues for peers
    const ac = new AbortController();
    this.abortControllers.set(request.id, ac);
    const onClose = () => {
      // Only log true mid-flight disconnects (not normal end after res.end)
      if (!ac.signal.aborted && !res.writableEnded && !res.finished) {
        console.log(
          `[access] CLIENT_CLOSE mid-request path=${req.url} vid=${vid} ip=${ip} after=${Date.now() - t0}ms headersSent=${res.headersSent}`
        );
      }
      ac.abort();
    };
    req.on('close', onClose);

    /** Never leave the client hanging without a finished response (VLC multi-minute waits). */
    const abortClient = (code = 499) => {
      meta.aborted = true;
      if (res.writableEnded || res.destroyed) return;
      try {
        if (!res.headersSent) {
          res.writeHead(code, { ...corsHeaders(), Connection: 'close' });
          res.end();
        } else {
          res.destroy();
        }
      } catch {
        try {
          res.destroy();
        } catch {
          /* ignore */
        }
      }
    };

    if (this.kickedSessions.has(session.id)) {
      text(res, 403, 'Access denied: kicked');
      this.finishRequest(request.id, onClose, req);
      return;
    }

    if (isEntry && session.isNew) {
      this.store.bumpStats(token, { connection: true });
      this.store.appendHistory({
        type: 'connect',
        token,
        linkId: link.id,
        connectionId: session.id,
        channelName: link.channelName,
        ip,
        userAgent: request.userAgent,
        client: formatClient(request.userAgent),
        viewerId: vid,
      });
      console.log(
        `[access] CONNECT ${link.channelName} key=${publicShareKey(link)} vid=${vid} ip=${ip} client=${formatClient(request.userAgent)}`
      );
    }

    // Canonical channel key: always the channel entry URL (shared across all tokens)
    const channelKey = link.channelUrl || upstreamUrl;
    const isPlaylistHint =
      isEntry ||
      /\.m3u8(\?|$)/i.test(upstreamUrl) ||
      /\/index(\?|$)/i.test(upstreamUrl);

    try {
      if (ac.signal.aborted) {
        abortClient();
        return;
      }

      const originT0 = Date.now();
      const resource = await this.originPool.getResource({
        channelKey,
        upstreamUrl,
        isPlaylistHint,
        isHead: req.method === 'HEAD',
      });
      meta.originMs = Date.now() - originT0;
      meta.cache = resource.fromCache
        ? 'HIT'
        : resource.fromCoalesce
          ? 'COALESCE'
          : 'MISS';

      // Client already gone — do not hang the socket waiting for a body they'll never read
      if (ac.signal.aborted || this.kickedSessions.has(session.id)) {
        console.log(
          `[access] DROP after origin ${meta.cache} origin=${meta.originMs}ms path=${req.url} (client gone)`
        );
        abortClient();
        return;
      }

      if (req.method === 'HEAD') {
        res.writeHead(resource.status, {
          ...corsHeaders(),
          'Content-Type': normalizeContentType(resource.contentType, upstreamUrl),
          ...(resource.body?.length
            ? { 'Content-Length': String(resource.body.length) }
            : resource.headers['content-length']
              ? { 'Content-Length': resource.headers['content-length'] }
              : {}),
        });
        res.end();
        return;
      }

      const body = resource.body || Buffer.alloc(0);
      const contentType = resource.contentType || '';
      const looksTs = body.length > 0 && body[0] === 0x47;
      const asText = looksTs ? '' : body.toString('utf8');
      const playlist =
        resource.isPlaylist ||
        (!looksTs &&
          isProbablyPlaylist(contentType, asText) &&
          body.length <= this.config.maxBodyRewriteBytes);

      if (playlist) {
        meta.kind = isEntry ? 'playlist-entry' : 'playlist-nested';
        // Rewrite using the Host the client already used (LAN IP vs public name).
        const publicBase = this.getPublicBase(req);
        const baseUrl = playlistBaseUrl(upstreamUrl);
        const shareKey = publicShareKey(link);
        const rewritten = rewritePlaylist(asText, {
          token,
          shareKey,
          baseUrl,
          proxyBase: publicBase,
          viewerId: vid,
        });
        const out = Buffer.from(rewritten, 'utf8');
        meta.bytes = out.length;
        meta.publicBase = publicBase;
        console.log(
          `[access] PLAYLIST rewrite base=${publicBase} segs≈${(rewritten.match(/^https?:\/\//gm) || []).length} origin=${meta.originMs}ms cache=${meta.cache}`
        );
        res.writeHead(resource.status >= 200 && resource.status < 400 ? 200 : resource.status, {
          ...corsHeaders(),
          'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
          'Content-Length': String(out.length),
          'Cache-Control': 'no-cache, no-store',
          'X-Viewer-Id': vid,
          'X-Origin-Cache': resource.fromCache
            ? 'HIT'
            : resource.fromCoalesce
              ? 'COALESCE'
              : 'MISS',
          'Access-Control-Expose-Headers':
            'Content-Length, Content-Range, Accept-Ranges, X-Origin-Cache, X-Viewer-Id',
        });
        res.end(out);
        this.connections.touchRequest(request.id, out.length);
        this.store.bumpStats(token, { bytes: out.length });
        return;
      }

      // Media segment — full body (shared origin cache / coalesce)
      meta.kind = 'segment';
      const outHeaders = {
        ...corsHeaders(),
        'Content-Type': normalizeContentType(contentType, upstreamUrl),
        'Content-Length': String(body.length),
        'Cache-Control': 'public, max-age=5',
        'X-Viewer-Id': vid,
        'X-Origin-Cache': resource.fromCache
          ? 'HIT'
          : resource.fromCoalesce
            ? 'COALESCE'
            : 'MISS',
        'Access-Control-Expose-Headers':
          'Content-Length, Content-Range, Accept-Ranges, X-Origin-Cache, X-Viewer-Id',
      };
      if (resource.headers['accept-ranges']) {
        outHeaders['Accept-Ranges'] = resource.headers['accept-ranges'];
      }

      const range = parseRange(req.headers.range, body.length);
      const payload = range ? body.subarray(range.start, range.end + 1) : body;
      meta.bytes = payload.length;
      if (range) {
        outHeaders['Content-Range'] = `bytes ${range.start}-${range.end}/${body.length}`;
        outHeaders['Content-Length'] = String(payload.length);
        outHeaders['Accept-Ranges'] = 'bytes';
        res.writeHead(206, outHeaders);
      } else {
        res.writeHead(
          resource.status >= 200 && resource.status < 400 ? 200 : resource.status,
          outHeaders
        );
      }

      const sendT0 = Date.now();
      // Chunked write respects TCP backpressure better than one huge res.end(buffer)
      await writeBody(res, payload, ac.signal);
      const sendMs = Date.now() - sendT0;
      meta.sendMs = sendMs;
      this.connections.touchRequest(request.id, payload.length);
      this.store.bumpStats(token, { bytes: payload.length });

      const ms = Date.now() - t0;
      if (sendMs > 3_000 || ms > 5_000) {
        console.log(
          `[access] SLOW_SEGMENT ${payload.length}B total=${ms}ms origin=${meta.originMs}ms send=${sendMs}ms cache=${meta.cache} ip=${ip} vid=${vid}`
        );
        this.store.appendHistory({
          type: 'slow',
          token,
          linkId: link.id,
          connectionId: session.id,
          channelName: link.channelName,
          ip,
          viewerId: vid,
          client: formatClient(request.userAgent),
          message: `segment ${payload.length}B total=${ms}ms origin=${meta.originMs}ms send=${sendMs}ms`,
          bytes: payload.length,
        });
      }
    } catch (err) {
      if (!res.headersSent && !ac.signal.aborted) {
        text(res, 502, `Upstream error: ${err.message || err}`);
      } else if (!res.headersSent) {
        abortClient(502);
      }
      this.store.appendHistory({
        type: 'error',
        token,
        linkId: link.id,
        connectionId: session.id,
        message: err.message,
        ip,
        userAgent: request.userAgent,
        client: formatClient(request.userAgent),
        viewerId: vid,
      });
    } finally {
      this.finishRequest(request.id, onClose, req);
    }
  }

  finishRequest(requestId, onClose, req) {
    try {
      req.off('close', onClose);
    } catch {
      /* ignore */
    }
    this.abortControllers.delete(requestId);
    this.connections.endRequest(requestId);
  }

  async serveApi(req, res, path, url) {
    try {
      await handleAdminApi(this, req, res, path, url, json, text);
    } catch (err) {
      if (!res.headersSent) {
        json(res, 500, { error: 'server_error', message: err.message || String(err) });
      }
    }
  }

  kick(connectionId) {
    const { session, reqIds } = this.connections.kick(connectionId);
    if (!session) return null;
    this.kickedSessions.add(session.id);
    for (const reqId of reqIds) {
      const ac = this.abortControllers.get(reqId);
      if (ac) ac.abort();
    }
    this.store.appendHistory({
      type: 'kick',
      token: session.token,
      linkId: session.linkId,
      connectionId: session.id,
      channelName: session.channelName,
      ip: session.ip,
      bytes: session.bytes,
      userAgent: session.userAgent,
      client: formatClient(session.userAgent),
      viewerId: session.viewerId,
    });
    return session;
  }
}

/**
 * True if the TCP peer is loopback (docker healthcheck, docker exec CLI).
 * Host→published-port appears as the docker bridge IP, not loopback — use admin secret there.
 */
function isLoopbackSocket(req) {
  const raw = req.socket?.remoteAddress || '';
  const ip = String(raw).replace(/^::ffff:/i, '').toLowerCase();
  return ip === '127.0.0.1' || ip === '::1' || ip === 'localhost';
}

function extractAdminKey(req) {
  const h = req.headers || {};
  const apiKey = h['x-api-key'] || h['x-admin-key'];
  if (apiKey) return String(apiKey).trim();
  const auth = h.authorization || h.Authorization;
  if (!auth) return '';
  const s = String(auth);
  const m = s.match(/^Bearer\s+(.+)$/i);
  if (m) return m[1].trim();
  return '';
}

function isAdminAuthorized(req, adminSecret) {
  if (isLoopbackSocket(req)) return true;
  const secret = adminSecret ? String(adminSecret) : '';
  if (!secret) return false;
  const key = extractAdminKey(req);
  if (!key || key.length !== secret.length) return false;
  // constant-time-ish compare
  let diff = 0;
  for (let i = 0; i < secret.length; i += 1) {
    diff |= secret.charCodeAt(i) ^ key.charCodeAt(i);
  }
  return diff === 0;
}

/**
 * Write a buffer to the response with backpressure. Honors AbortSignal so we
 * stop filling the kernel buffer after the client disconnects.
 */
function writeBody(res, buf, signal) {
  return new Promise((resolve, reject) => {
    if (!buf || buf.length === 0) {
      res.end();
      resolve();
      return;
    }
    if (signal?.aborted) {
      try {
        res.destroy();
      } catch {
        /* ignore */
      }
      resolve();
      return;
    }

    const CHUNK = 64 * 1024;
    let offset = 0;
    let settled = false;

    const onAbort = () => {
      cleanup();
      try {
        res.destroy();
      } catch {
        /* ignore */
      }
      if (!settled) {
        settled = true;
        resolve();
      }
    };

    const cleanup = () => {
      if (signal) signal.removeEventListener('abort', onAbort);
      res.off('error', onError);
    };

    const onError = (err) => {
      cleanup();
      if (!settled) {
        settled = true;
        // Client reset is normal for players
        if (err && (err.code === 'ECONNRESET' || err.code === 'EPIPE')) resolve();
        else reject(err);
      }
    };

    signal?.addEventListener('abort', onAbort);
    res.on('error', onError);

    const pump = () => {
      if (settled) return;
      if (signal?.aborted) {
        onAbort();
        return;
      }
      while (offset < buf.length) {
        const end = Math.min(offset + CHUNK, buf.length);
        const slice = buf.subarray(offset, end);
        offset = end;
        const ok = res.write(slice);
        if (!ok) {
          res.once('drain', pump);
          return;
        }
      }
      res.end(() => {
        cleanup();
        if (!settled) {
          settled = true;
          resolve();
        }
      });
    };

    pump();
  });
}

function parseRange(header, size) {
  if (!header || size <= 0) return null;
  const m = String(header).match(/^bytes=(\d*)-(\d*)$/i);
  if (!m) return null;
  let start = m[1] === '' ? NaN : Number(m[1]);
  let end = m[2] === '' ? NaN : Number(m[2]);
  if (Number.isNaN(start) && Number.isNaN(end)) return null;
  if (Number.isNaN(start)) {
    // suffix: bytes=-N
    start = Math.max(0, size - end);
    end = size - 1;
  } else if (Number.isNaN(end)) {
    end = size - 1;
  }
  if (start < 0 || end < start || start >= size) return null;
  end = Math.min(end, size - 1);
  return { start, end };
}

function normalizeContentType(contentType, url) {
  const ct = (contentType || '').toLowerCase();
  if (ct.includes('mpegurl') || ct.includes('m3u8')) {
    return 'application/vnd.apple.mpegurl; charset=utf-8';
  }
  if (ct.includes('mp2t')) return contentType || 'video/mp2t';
  try {
    const path = new URL(url).pathname.toLowerCase();
    if (path.endsWith('.ts') || path.endsWith('.m2ts')) return 'video/mp2t';
    if (path.endsWith('.m4s') || path.endsWith('.mp4')) return 'video/mp4';
    if (path.endsWith('.aac')) return 'audio/aac';
    if (path.endsWith('.m3u8')) return 'application/vnd.apple.mpegurl; charset=utf-8';
  } catch {
    /* ignore */
  }
  return contentType || 'application/octet-stream';
}

function corsHeaders() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
    'Access-Control-Allow-Headers': 'Range, Content-Type, User-Agent',
    'Access-Control-Expose-Headers':
      'Content-Length, Content-Range, Accept-Ranges, X-Origin-Cache, X-Viewer-Id',
  };
}

function viewerSetCookie(token, viewerId) {
  const name = viewerCookieName(token);
  // Path limited to this token's stream tree so different links don't share viewers
  return `${name}=${encodeURIComponent(viewerId)}; Path=/v/${token}; Max-Age=86400; SameSite=Lax`;
}

function json(res, code, obj) {
  const body = Buffer.from(JSON.stringify(obj, null, 2), 'utf8');
  res.writeHead(code, {
    ...corsHeaders(),
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(body.length),
  });
  res.end(body);
}

function text(res, code, msg) {
  const body = Buffer.from(String(msg), 'utf8');
  res.writeHead(code, {
    ...corsHeaders(),
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': String(body.length),
  });
  res.end(body);
}

export async function createAndStartServer(overrides = {}) {
  const config = loadConfig(overrides);
  const proxy = new ProxyServer(config);
  // Optional: seed empty catalog from IPTV_PLAYLIST file if present
  try {
    const seed = proxy.store.ensureCatalogSeed(config.playlistPath);
    if (seed.seeded && seed.result) {
      console.log(
        `Channel catalog seeded from ${config.playlistPath}: +${seed.result.added} channels`
      );
    }
  } catch (err) {
    console.warn(`Channel catalog seed skipped: ${err.message}`);
  }
  await proxy.start();
  return { proxy, config };
}
