import { formatClient, generateId } from './utils.js';

/** Default: drop a session after this long with no playlist/segment traffic */
const SESSION_IDLE_MS = 30_000;
/** Probes / abandoned opens (little data) drop sooner */
const STALE_PROBE_MS = 12_000;
const STALE_PROBE_MAX_BYTES = 512 * 1024;
const STALE_PROBE_MAX_REQUESTS = 6;

/**
 * Session-based viewer tracking.
 *
 * Each player open gets a viewerId (in /p/<id>/ URLs). Sessions expire quickly
 * when traffic stops so monitor matches real players (not ghosts / probes).
 */
export class ConnectionTracker {
  constructor(idleMs = SESSION_IDLE_MS) {
    /** @type {Map<string, object>} */
    this.sessions = new Map();
    /** @type {Map<string, object>} in-flight HTTP request metrics */
    this.inflight = new Map();
    this.idleMs = idleMs > 0 ? idleMs : SESSION_IDLE_MS;
  }

  /**
   * Session identity: share token + player id + client app.
   * Same sticky URL in Chrome vs VLC → two rows; two VLC need two viewer ids.
   */
  _sessionKey(token, viewerId, userAgent) {
    const client = formatClient(userAgent);
    return `${token}::${viewerId}::${client}`;
  }

  _purgeIdle() {
    const now = Date.now();
    for (const [key, s] of this.sessions) {
      const quiet = now - new Date(s.lastActivityAt).getTime();
      if (quiet > this.idleMs) {
        this.sessions.delete(key);
        continue;
      }
      // Abandoned probes (curl tests, failed opens, closed player still mid-timeout)
      if (
        quiet > STALE_PROBE_MS &&
        s.bytes < STALE_PROBE_MAX_BYTES &&
        s.requests <= STALE_PROBE_MAX_REQUESTS
      ) {
        this.sessions.delete(key);
      }
    }
  }

  /**
   * When a brand-new session starts, drop quiet siblings on the same IP+token
   * (leftover sticky URLs / probes that no longer receive traffic).
   * Does NOT remove other actively streaming players.
   */
  _purgeQuietSiblings(token, ip, exceptKey) {
    const now = Date.now();
    for (const [key, s] of this.sessions) {
      if (key === exceptKey) continue;
      if (s.token !== token || s.ip !== ip) continue;
      const quiet = now - new Date(s.lastActivityAt).getTime();
      if (quiet >= STALE_PROBE_MS) {
        this.sessions.delete(key);
      }
    }
  }

  /**
   * Touch or create a viewer session. Returns session object.
   */
  touchSession({ token, linkId, channelName, ip, userAgent, viewerId }) {
    this._purgeIdle();
    const vid = String(viewerId || ip || 'unknown');
    const ua = userAgent || '';
    const key = this._sessionKey(token, vid, ua);
    let session = this.sessions.get(key);
    if (!session) {
      this._purgeQuietSiblings(token, ip, key);
      session = {
        id: generateId('conn'),
        key,
        token,
        linkId,
        channelName,
        ip,
        viewerId: vid,
        userAgent: ua,
        client: formatClient(ua),
        startedAt: new Date().toISOString(),
        lastActivityAt: new Date().toISOString(),
        bytes: 0,
        requests: 0,
        isNew: true,
      };
      this.sessions.set(key, session);
    } else {
      session.isNew = false;
      session.lastActivityAt = new Date().toISOString();
      if (userAgent) {
        session.userAgent = userAgent;
        session.client = formatClient(userAgent);
      }
      if (channelName) session.channelName = channelName;
      if (ip) session.ip = ip;
    }
    return session;
  }

  addBytes(sessionId, bytes) {
    for (const s of this.sessions.values()) {
      if (s.id === sessionId) {
        s.bytes += bytes || 0;
        s.requests += 1;
        s.lastActivityAt = new Date().toISOString();
        return;
      }
    }
  }

  startRequest({ token, linkId, channelName, ip, userAgent, path: reqPath, viewerId }) {
    const session = this.touchSession({
      token,
      linkId,
      channelName,
      ip,
      userAgent,
      viewerId,
    });
    const reqId = generateId('req');
    const req = {
      id: reqId,
      sessionId: session.id,
      token,
      linkId,
      channelName,
      ip,
      viewerId: session.viewerId,
      userAgent: userAgent || '',
      path: reqPath || '',
      startedAt: new Date().toISOString(),
      bytes: 0,
      lastActivityAt: new Date().toISOString(),
    };
    this.inflight.set(reqId, req);
    return { request: req, session };
  }

  touchRequest(reqId, bytesDelta = 0) {
    const r = this.inflight.get(reqId);
    if (!r) return;
    r.bytes += bytesDelta;
    r.lastActivityAt = new Date().toISOString();
    this.addBytes(r.sessionId, bytesDelta);
  }

  endRequest(reqId) {
    const r = this.inflight.get(reqId);
    if (!r) return null;
    this.inflight.delete(reqId);
    return {
      ...r,
      endedAt: new Date().toISOString(),
      durationMs: Date.now() - new Date(r.startedAt).getTime(),
    };
  }

  list({ token } = {}) {
    this._purgeIdle();
    let list = [...this.sessions.values()].map((s) => ({
      id: s.id,
      token: s.token,
      linkId: s.linkId,
      channelName: s.channelName,
      ip: s.ip,
      viewerId: s.viewerId,
      userAgent: s.userAgent,
      client: s.client || formatClient(s.userAgent),
      startedAt: s.startedAt,
      lastActivityAt: s.lastActivityAt,
      bytes: s.bytes,
      requests: s.requests,
      path: '(session)',
    }));
    if (token) {
      list = list.filter((c) => c.token === token || c.linkId === token);
    }
    return list.sort((a, b) => new Date(b.lastActivityAt) - new Date(a.lastActivityAt));
  }

  countForToken(token) {
    return this.list({ token }).length;
  }

  get(id) {
    this._purgeIdle();
    for (const s of this.sessions.values()) {
      if (s.id === id) return s;
    }
    return null;
  }

  kick(id) {
    this._purgeIdle();
    let session = null;
    for (const [key, s] of this.sessions) {
      if (s.id === id) {
        session = s;
        this.sessions.delete(key);
        break;
      }
    }
    const reqIds = [];
    for (const [reqId, r] of this.inflight) {
      if (
        r.sessionId === id ||
        (session && r.viewerId === session.viewerId && r.token === session.token)
      ) {
        reqIds.push(reqId);
      }
    }
    return { session, reqIds };
  }

  end(id) {
    for (const [key, s] of this.sessions) {
      if (s.id === id) {
        this.sessions.delete(key);
        return s;
      }
    }
    return null;
  }
}
