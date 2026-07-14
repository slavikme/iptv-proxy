import fs from 'node:fs';
import path from 'node:path';
import { generateId, generateShortId, generateToken, safeJsonParse, slugify } from './utils.js';
import { parsePlaylist } from './m3u.js';

/**
 * File-based store (JSON + JSONL) — no native deps, works on mac/linux/windows.
 *
 * - links.json     share links (token + shortId)
 * - channels.json  managed channel catalog (dedup by URL, soft-delete)
 * - history.jsonl  access events
 */
export class Store {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.linksPath = path.join(dataDir, 'links.json');
    this.channelsPath = path.join(dataDir, 'channels.json');
    this.historyPath = path.join(dataDir, 'history.jsonl');
    fs.mkdirSync(dataDir, { recursive: true });
  }

  // ── Links ────────────────────────────────────────────────────────────

  /**
   * Always read from disk so CLI revoke/create applies to a running server.
   */
  _readLinks() {
    if (!fs.existsSync(this.linksPath)) {
      return { version: 1, links: [] };
    }
    const data = safeJsonParse(fs.readFileSync(this.linksPath, 'utf8'), null);
    return data && Array.isArray(data.links) ? data : { version: 1, links: [] };
  }

  _writeLinks(data) {
    const tmp = `${this.linksPath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmp, this.linksPath);
  }

  listLinks({ includeRevoked = false } = {}) {
    const links = this._readLinks().links;
    return includeRevoked ? [...links] : links.filter((l) => l.status === 'active');
  }

  getLink(tokenOrId) {
    const q = String(tokenOrId);
    return (
      this._readLinks().links.find(
        (l) =>
          l.token === q ||
          l.id === q ||
          l.shortId === q ||
          l.oldShortId === q ||
          (Array.isArray(l.shortIdAliases) && l.shortIdAliases.includes(q))
      ) || null
    );
  }

  createLink({
    channelId,
    channelName,
    channelUrl,
    channelGroup = '',
    channelSlug = '',
    label = '',
    note = '',
    maxClients = 0,
    expiresAt = null,
  }) {
    const now = new Date().toISOString();
    const slug =
      channelSlug ||
      slugify(label || channelName || 'stream') ||
      'stream';
    const link = {
      id: generateId('lnk'),
      shortId: generateShortId(8),
      token: generateToken(18),
      status: 'active',
      channelId,
      channelName,
      channelUrl,
      channelGroup,
      channelSlug: slug,
      label: label || channelName,
      note: note || '',
      maxClients: Number(maxClients) || 0,
      expiresAt: expiresAt || null,
      createdAt: now,
      revokedAt: null,
      updatedAt: now,
      stats: {
        totalConnections: 0,
        totalBytes: 0,
        lastAccessAt: null,
      },
    };
    const data = this._readLinks();
    data.links.unshift(link);
    this._writeLinks(data);
    return link;
  }

  updateLink(tokenOrId, patch) {
    const data = this._readLinks();
    const idx = data.links.findIndex(
      (l) => l.token === tokenOrId || l.id === tokenOrId || l.shortId === tokenOrId
    );
    if (idx < 0) return null;
    data.links[idx] = {
      ...data.links[idx],
      ...patch,
      updatedAt: new Date().toISOString(),
      stats: patch.stats
        ? { ...data.links[idx].stats, ...patch.stats }
        : data.links[idx].stats,
    };
    this._writeLinks(data);
    return data.links[idx];
  }

  revokeLink(tokenOrId) {
    return this.updateLink(tokenOrId, {
      status: 'revoked',
      revokedAt: new Date().toISOString(),
    });
  }

  enableLink(tokenOrId) {
    return this.updateLink(tokenOrId, {
      status: 'active',
      revokedAt: null,
    });
  }

  deleteLink(tokenOrId) {
    const data = this._readLinks();
    const before = data.links.length;
    data.links = data.links.filter(
      (l) => l.token !== tokenOrId && l.id !== tokenOrId && l.shortId !== tokenOrId
    );
    if (data.links.length === before) return false;
    this._writeLinks(data);
    return true;
  }

  bumpStats(tokenOrId, { bytes = 0, connection = false } = {}) {
    const link = this.getLink(tokenOrId);
    if (!link) return null;
    const stats = {
      totalConnections: link.stats.totalConnections + (connection ? 1 : 0),
      totalBytes: (link.stats.totalBytes || 0) + (bytes || 0),
      lastAccessAt: new Date().toISOString(),
    };
    return this.updateLink(tokenOrId, { stats });
  }

  /**
   * Validate link for streaming. Returns { ok, reason, link }.
   * Accepts token, shortId, or full link id.
   */
  validateAccess(token, { activeCount = 0 } = {}) {
    const link = this.getLink(token);
    if (!link) return { ok: false, reason: 'not_found', link: null };
    if (link.status !== 'active') return { ok: false, reason: 'revoked', link };
    if (link.expiresAt && new Date(link.expiresAt).getTime() <= Date.now()) {
      return { ok: false, reason: 'expired', link };
    }
    if (link.maxClients > 0 && activeCount >= link.maxClients) {
      return { ok: false, reason: 'max_clients', link };
    }
    return { ok: true, reason: null, link };
  }

  // ── Channels catalog ─────────────────────────────────────────────────

  _readChannels() {
    if (!fs.existsSync(this.channelsPath)) {
      return { version: 1, channels: [], imports: [] };
    }
    const data = safeJsonParse(fs.readFileSync(this.channelsPath, 'utf8'), null);
    if (!data || !Array.isArray(data.channels)) {
      return { version: 1, channels: [], imports: [] };
    }
    return {
      version: data.version || 1,
      channels: data.channels,
      imports: Array.isArray(data.imports) ? data.imports : [],
    };
  }

  _writeChannels(data) {
    const tmp = `${this.channelsPath}.tmp`;
    fs.writeFileSync(
      tmp,
      JSON.stringify(
        {
          version: data.version || 1,
          channels: data.channels || [],
          imports: data.imports || [],
        },
        null,
        2
      ),
      'utf8'
    );
    fs.renameSync(tmp, this.channelsPath);
  }

  /**
   * Optional one-time seed: if catalog is empty AND a local M3U file exists, import it.
   * Catalog (channels.json) is the source of truth; a root playlist file is not required.
   */
  ensureCatalogSeed(playlistPath) {
    const data = this._readChannels();
    if (data.channels.length > 0) {
      this.ensureAsciiSlugs();
      return { seeded: false, result: null };
    }
    if (!playlistPath || !fs.existsSync(playlistPath)) {
      return { seeded: false, result: null };
    }
    try {
      const content = fs.readFileSync(playlistPath, 'utf8');
      const result = this.importPlaylist(content, {
        name: path.basename(playlistPath),
        source: 'seed',
      });
      return { seeded: true, result };
    } catch (err) {
      console.warn(`Catalog seed skipped (${playlistPath}): ${err.message}`);
      return { seeded: false, result: null };
    }
  }

  /**
   * Re-slugify channels that still have non-ASCII path segments.
   * Also updates link.channelSlug snapshots for matching channel URLs.
   */
  ensureAsciiSlugs() {
    const data = this._readChannels();
    if (data.asciiSlugsMigrated) return { updated: 0, linkUpdated: 0 };
    let updated = 0;
    const used = new Set();
    const channels = data.channels;
    for (let i = 0; i < channels.length; i += 1) {
      const ch = channels[i];
      const base = slugify(ch.name || ch.slug || 'channel');
      let candidate = base;
      let n = 2;
      while (used.has(candidate.toLowerCase())) {
        candidate = `${base}-${n}`;
        n += 1;
      }
      used.add(candidate.toLowerCase());
      if (ch.slug !== candidate) {
        ch.slug = candidate;
        ch.updatedAt = new Date().toISOString();
        updated += 1;
      }
    }
    data.asciiSlugsMigrated = true;
    this._writeChannels(data);

    // Sync link snapshots
    const linksData = this._readLinks();
    let linkUpdated = 0;
    const byUrl = new Map(channels.map((c) => [c.url, c]));
    for (let i = 0; i < linksData.links.length; i += 1) {
      const l = linksData.links[i];
      const ch = byUrl.get(l.channelUrl);
      const want = ch?.slug || slugify(l.channelName || l.label || 'stream');
      if (l.channelSlug !== want) {
        linksData.links[i] = {
          ...l,
          channelSlug: want,
          updatedAt: new Date().toISOString(),
        };
        linkUpdated += 1;
      }
    }
    if (linkUpdated) this._writeLinks(linksData);
    return { updated, linkUpdated };
  }

  /**
   * List catalog channels. By default only active (non-deleted).
   */
  listChannels({ includeDeleted = false } = {}) {
    const channels = this._readChannels().channels;
    return includeDeleted
      ? [...channels]
      : channels.filter((c) => c.status !== 'deleted');
  }

  getChannel(idOrSlugOrUrl) {
    const q = String(idOrSlugOrUrl || '').trim();
    if (!q) return null;
    const channels = this._readChannels().channels;
    return (
      channels.find(
        (c) =>
          c.id === q ||
          c.slug === q ||
          c.url === q ||
          (c.slug && c.slug.toLowerCase() === q.toLowerCase())
      ) || null
    );
  }

  /**
   * Allocate a unique slug among existing channels (optionally excluding one id).
   */
  _uniqueSlug(base, channels, excludeId = null) {
    let root = slugify(base || 'channel');
    if (!root) root = 'channel';
    let candidate = root;
    let n = 2;
    const taken = (s) =>
      channels.some(
        (c) => c.id !== excludeId && c.slug && c.slug.toLowerCase() === s.toLowerCase()
      );
    while (taken(candidate)) {
      candidate = `${root}-${n}`;
      n += 1;
      if (n > 10_000) {
        candidate = `${root}-${generateToken(3)}`;
        break;
      }
    }
    return candidate;
  }

  /**
   * Add a channel manually (URL + title). Fails if URL already active.
   * Restores if URL was soft-deleted.
   */
  addChannel({ url, name, title, group = '', logo = '', slug = '', source = 'manual' }) {
    const channelUrl = normalizeChannelUrl(url);
    if (!channelUrl || !/^https?:\/\//i.test(channelUrl)) {
      throw new Error('Channel URL must be http(s)');
    }
    const channelName = String(title || name || '').trim();
    if (!channelName) throw new Error('Channel title is required');

    const data = this._readChannels();
    const existing = data.channels.find((c) => c.url === channelUrl);
    const now = new Date().toISOString();

    if (existing) {
      if (existing.status !== 'deleted') {
        throw new Error(`Channel URL already exists: ${existing.name} (${existing.slug})`);
      }
      // Restore deleted channel
      existing.status = 'active';
      existing.deletedAt = null;
      existing.name = channelName;
      existing.group = group || existing.group || '';
      if (logo) existing.logo = logo;
      if (slug) {
        existing.slug = this._uniqueSlug(slug, data.channels, existing.id);
      }
      existing.updatedAt = now;
      existing.source = source || existing.source || 'manual';
      this._writeChannels(data);
      return { channel: existing, action: 'restored' };
    }

    const id = generateId('ch');
    const channel = {
      id,
      url: channelUrl,
      name: channelName,
      slug: this._uniqueSlug(slug || channelName, data.channels),
      group: group || '',
      logo: logo || '',
      tvgId: '',
      status: 'active',
      source: source || 'manual',
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    };
    data.channels.push(channel);
    this._writeChannels(data);
    return { channel, action: 'added' };
  }

  updateChannel(idOrSlug, patch = {}) {
    const data = this._readChannels();
    const idx = data.channels.findIndex(
      (c) =>
        c.id === idOrSlug ||
        c.slug === idOrSlug ||
        (c.slug && c.slug.toLowerCase() === String(idOrSlug).toLowerCase())
    );
    if (idx < 0) return null;
    const ch = data.channels[idx];
    if (patch.name !== undefined || patch.title !== undefined) {
      ch.name = String(patch.title ?? patch.name).trim() || ch.name;
    }
    if (patch.group !== undefined) ch.group = String(patch.group || '');
    if (patch.logo !== undefined) ch.logo = String(patch.logo || '');
    if (patch.tvgId !== undefined) ch.tvgId = String(patch.tvgId || '');
    if (patch.slug !== undefined && patch.slug !== '') {
      ch.slug = this._uniqueSlug(String(patch.slug), data.channels, ch.id);
    }
    if (patch.url !== undefined) {
      const nextUrl = normalizeChannelUrl(patch.url);
      if (!nextUrl || !/^https?:\/\//i.test(nextUrl)) {
        throw new Error('Channel URL must be http(s)');
      }
      const clash = data.channels.find((c) => c.id !== ch.id && c.url === nextUrl);
      if (clash) throw new Error(`URL already used by ${clash.name} (${clash.slug})`);
      ch.url = nextUrl;
    }
    ch.updatedAt = new Date().toISOString();
    data.channels[idx] = ch;
    this._writeChannels(data);

    // Keep share-link snapshots loosely in sync for name/slug/url/group
    this._syncLinksForChannel(ch);
    return ch;
  }

  /**
   * Soft-delete a channel. Re-import of same URL will restore it.
   */
  deleteChannel(idOrSlug) {
    const data = this._readChannels();
    const idx = data.channels.findIndex(
      (c) =>
        c.id === idOrSlug ||
        c.slug === idOrSlug ||
        (c.slug && c.slug.toLowerCase() === String(idOrSlug).toLowerCase())
    );
    if (idx < 0) return null;
    const ch = data.channels[idx];
    if (ch.status === 'deleted') return ch;
    ch.status = 'deleted';
    ch.deletedAt = new Date().toISOString();
    ch.updatedAt = ch.deletedAt;
    data.channels[idx] = ch;
    this._writeChannels(data);
    return ch;
  }

  restoreChannel(idOrSlug) {
    const data = this._readChannels();
    const idx = data.channels.findIndex(
      (c) =>
        c.id === idOrSlug ||
        c.slug === idOrSlug ||
        (c.slug && c.slug.toLowerCase() === String(idOrSlug).toLowerCase())
    );
    if (idx < 0) return null;
    const ch = data.channels[idx];
    ch.status = 'active';
    ch.deletedAt = null;
    ch.updatedAt = new Date().toISOString();
    data.channels[idx] = ch;
    this._writeChannels(data);
    return ch;
  }

  /**
   * Import M3U/M3U8 content. Dedup by exact URL:
   * - existing active → skip
   * - existing deleted → restore (re-add)
   * - new → add
   */
  importPlaylist(content, { name = 'playlist.m3u', source = 'import' } = {}) {
    const parsed = parsePlaylist(String(content || ''));
    if (!parsed.length) {
      throw new Error('No channels found in playlist');
    }

    const data = this._readChannels();
    const now = new Date().toISOString();
    let added = 0;
    let skipped = 0;
    let restored = 0;
    const byUrl = new Map(data.channels.map((c) => [c.url, c]));

    for (const p of parsed) {
      const channelUrl = normalizeChannelUrl(p.url);
      if (!channelUrl) {
        skipped += 1;
        continue;
      }
      const existing = byUrl.get(channelUrl);
      if (existing) {
        if (existing.status === 'deleted') {
          existing.status = 'active';
          existing.deletedAt = null;
          existing.name = p.name || existing.name;
          existing.group = p.group || existing.group || '';
          if (p.logo) existing.logo = p.logo;
          if (p.tvgId) existing.tvgId = p.tvgId;
          existing.updatedAt = now;
          existing.source = source;
          existing.sourceName = name;
          restored += 1;
        } else {
          skipped += 1;
        }
        continue;
      }

      const channel = {
        id: generateId('ch'),
        url: channelUrl,
        name: p.name || `Channel ${data.channels.length + 1}`,
        slug: this._uniqueSlug(p.name || 'channel', data.channels),
        group: p.group || '',
        logo: p.logo || '',
        tvgId: p.tvgId || '',
        status: 'active',
        source,
        sourceName: name,
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
      };
      data.channels.push(channel);
      byUrl.set(channelUrl, channel);
      added += 1;
    }

    const importRecord = {
      id: generateId('pl'),
      name,
      source,
      importedAt: now,
      parsed: parsed.length,
      added,
      skipped,
      restored,
    };
    data.imports.unshift(importRecord);
    // keep last 50 import records
    if (data.imports.length > 50) data.imports = data.imports.slice(0, 50);
    this._writeChannels(data);

    return {
      ...importRecord,
      totalActive: data.channels.filter((c) => c.status !== 'deleted').length,
      totalChannels: data.channels.length,
    };
  }

  listImports({ limit = 20 } = {}) {
    return this._readChannels().imports.slice(0, limit);
  }

  /**
   * Update link snapshots when a catalog channel is edited.
   */
  _syncLinksForChannel(channel) {
    const data = this._readLinks();
    let changed = false;
    for (let i = 0; i < data.links.length; i += 1) {
      const l = data.links[i];
      if (l.channelId !== channel.id && l.channelUrl !== channel.url) continue;
      data.links[i] = {
        ...l,
        channelId: channel.id,
        channelName: channel.name,
        channelUrl: channel.url,
        channelGroup: channel.group || '',
        channelSlug: channel.slug,
        updatedAt: new Date().toISOString(),
      };
      // keep custom labels that differ from old channel name
      if (!l.label || l.label === l.channelName) {
        data.links[i].label = channel.name;
      }
      changed = true;
    }
    if (changed) this._writeLinks(data);
  }

  // ── History ──────────────────────────────────────────────────────────

  appendHistory(event) {
    const line = JSON.stringify({
      id: event.id || generateId('evt'),
      ts: event.ts || new Date().toISOString(),
      ...event,
    });
    fs.appendFileSync(this.historyPath, `${line}\n`, 'utf8');
  }

  readHistory({ token, limit = 100, type } = {}) {
    if (!fs.existsSync(this.historyPath)) return [];
    // Read last ~2MB to avoid loading huge logs fully
    const stat = fs.statSync(this.historyPath);
    const maxBytes = 2 * 1024 * 1024;
    let content;
    if (stat.size <= maxBytes) {
      content = fs.readFileSync(this.historyPath, 'utf8');
    } else {
      const fd = fs.openSync(this.historyPath, 'r');
      const buf = Buffer.alloc(maxBytes);
      fs.readSync(fd, buf, 0, maxBytes, stat.size - maxBytes);
      fs.closeSync(fd);
      content = buf.toString('utf8');
      const nl = content.indexOf('\n');
      if (nl >= 0) content = content.slice(nl + 1);
    }

    let events = content
      .split('\n')
      .filter(Boolean)
      .map((line) => safeJsonParse(line, null))
      .filter(Boolean);

    if (token) {
      events = events.filter((e) => e.token === token || e.linkId === token);
    }
    if (type) {
      events = events.filter((e) => e.type === type);
    }

    events.reverse();
    return events.slice(0, limit);
  }

  clearHistory() {
    if (fs.existsSync(this.historyPath)) {
      fs.writeFileSync(this.historyPath, '', 'utf8');
    }
  }
}

function normalizeChannelUrl(url) {
  return String(url || '').trim();
}
