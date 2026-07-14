/**
 * Admin HTTP API — single source of truth for management endpoints.
 * Used by CLI (HTTP client), Telegram (in-process via ProxyServer), and HTTP.
 *
 * All routes require admin auth (enforced in server.requireAdmin).
 */
import ms from 'ms';
import { findChannels, resolveChannel, listGroups, catalogToPlaylistShape } from './m3u.js';
import { resolvePublicBase } from './config.js';
import { parseDurationToMs, formatBytes, buildStreamUrl } from './utils.js';

/**
 * @param {import('./server.js').ProxyServer} proxy
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {string} path
 * @param {URL} url
 * @param {(res, code, obj) => void} json
 * @param {(res, code, msg) => void} text
 */
export async function handleAdminApi(proxy, req, res, path, url, json, text) {
  const method = req.method || 'GET';
  const config = proxy.config;
  const store = proxy.store;

  // ── Status / health detail ──────────────────────────────────────────
  if ((path === '/api/status' || path === '/api/health') && method === 'GET') {
    const origin = proxy.originPool.getStats();
    const base = resolvePublicBase(config);
    json(res, 200, {
      ok: true,
      service: 'iptv-proxy',
      startedAt: proxy.startedAt,
      publicBase: base,
      activeConnections: proxy.connections.list().length,
      channelCount: store.listChannels().length,
      links: store.listLinks({ includeRevoked: true }).map((l) => ({
        ...publicLinkView(l),
        streamUrl: buildStreamUrl(base, l),
      })),
      origin,
    });
    return;
  }

  // ── Origin sharing ──────────────────────────────────────────────────
  if (path === '/api/origin' && method === 'GET') {
    json(res, 200, proxy.originPool.getStats());
    return;
  }

  // ── Live connections ────────────────────────────────────────────────
  if (path === '/api/connections' && method === 'GET') {
    const token = url.searchParams.get('token') || undefined;
    json(res, 200, { connections: proxy.connections.list({ token }) });
    return;
  }

  if (path.startsWith('/api/kick/') && method === 'POST') {
    const id = decodeURIComponent(path.slice('/api/kick/'.length));
    const result = proxy.kick(id);
    if (!result) {
      json(res, 404, { error: 'not_found', id });
      return;
    }
    json(res, 200, { ok: true, id, session: publicSessionView(result) });
    return;
  }

  // ── Channel catalog ─────────────────────────────────────────────────
  if (path === '/api/channels' && method === 'GET') {
    ensureSeed(store, config);
    const includeDeleted =
      url.searchParams.get('all') === '1' ||
      url.searchParams.get('deleted') === '1' ||
      url.searchParams.get('includeDeleted') === '1';
    const channels = catalogToPlaylistShape(
      store.listChannels({ includeDeleted })
    );
    const list = findChannels(channels, {
      search: url.searchParams.get('search') || undefined,
      group: url.searchParams.get('group') || undefined,
      limit: Number(url.searchParams.get('limit') || 100) || 100,
    });
    json(res, 200, {
      total: channels.filter((c) => c.status !== 'deleted').length,
      totalIncludingDeleted: store.listChannels({ includeDeleted: true }).length,
      count: list.length,
      channels: list.map(publicChannelView),
    });
    return;
  }

  if (path === '/api/channels' && method === 'POST') {
    const body = await readJsonBody(req);
    try {
      // Manual add: { url, title|name, group?, slug? }
      if (body.url) {
        const result = store.addChannel({
          url: body.url,
          name: body.name || body.title,
          title: body.title || body.name,
          group: body.group || '',
          logo: body.logo || '',
          slug: body.slug || '',
          source: body.source || 'api',
        });
        json(res, result.action === 'added' ? 201 : 200, {
          ok: true,
          action: result.action,
          channel: publicChannelView(result.channel),
        });
        return;
      }
      json(res, 400, {
        error: 'bad_request',
        message: 'Provide url + title to add a channel, or POST /api/channels/import',
      });
    } catch (err) {
      json(res, 400, { error: 'bad_request', message: err.message });
    }
    return;
  }

  if (path === '/api/channels/import' && method === 'POST') {
    const body = await readJsonBody(req);
    try {
      const content = body.content || body.playlist || body.data;
      if (!content) {
        json(res, 400, { error: 'bad_request', message: 'Missing playlist content' });
        return;
      }
      const result = store.importPlaylist(content, {
        name: body.name || body.filename || 'upload.m3u',
        source: body.source || 'api',
      });
      json(res, 200, { ok: true, import: result });
    } catch (err) {
      json(res, 400, { error: 'bad_request', message: err.message });
    }
    return;
  }

  if (path === '/api/channels/imports' && method === 'GET') {
    json(res, 200, { imports: store.listImports({ limit: 50 }) });
    return;
  }

  const channelMatch = path.match(
    /^\/api\/channels\/([^/]+)(?:\/(restore))?$/
  );
  if (channelMatch) {
    const id = decodeURIComponent(channelMatch[1]);
    const action = channelMatch[2] || null;

    if (action === 'restore' && method === 'POST') {
      const channel = store.restoreChannel(id);
      if (!channel) {
        json(res, 404, { error: 'not_found' });
        return;
      }
      json(res, 200, { ok: true, channel: publicChannelView(channel) });
      return;
    }

    if (!action && method === 'GET') {
      const channel = store.getChannel(id);
      if (!channel) {
        json(res, 404, { error: 'not_found' });
        return;
      }
      json(res, 200, { channel: publicChannelView(channel) });
      return;
    }

    if (!action && method === 'PATCH') {
      const body = await readJsonBody(req);
      try {
        const channel = store.updateChannel(id, body);
        if (!channel) {
          json(res, 404, { error: 'not_found' });
          return;
        }
        json(res, 200, { ok: true, channel: publicChannelView(channel) });
      } catch (err) {
        json(res, 400, { error: 'bad_request', message: err.message });
      }
      return;
    }

    if (!action && method === 'DELETE') {
      const channel = store.deleteChannel(id);
      if (!channel) {
        json(res, 404, { error: 'not_found' });
        return;
      }
      json(res, 200, {
        ok: true,
        channel: publicChannelView(channel),
        message: 'Channel soft-deleted; re-import of same URL will restore it',
      });
      return;
    }
  }

  if (path === '/api/groups' && method === 'GET') {
    ensureSeed(store, config);
    const channels = catalogToPlaylistShape(store.listChannels());
    json(res, 200, {
      total: channels.length,
      groups: listGroups(channels),
    });
    return;
  }

  // ── Links CRUD ──────────────────────────────────────────────────────
  if (path === '/api/links' && method === 'GET') {
    const all = url.searchParams.get('all') === '1' || url.searchParams.get('all') === 'true';
    const base = resolvePublicBase(config);
    const links = store.listLinks({ includeRevoked: all }).map((l) => ({
      ...publicLinkView(l),
      streamUrl: buildStreamUrl(base, l),
      liveViewers: proxy.connections.list({ token: l.token }).length,
    }));
    json(res, 200, { links });
    return;
  }

  if (path === '/api/links' && method === 'POST') {
    const body = await readJsonBody(req);
    try {
      const link = createLinkFromBody(store, config, body);
      const base = resolvePublicBase(config);
      store.appendHistory({
        type: 'create',
        token: link.token,
        linkId: link.id,
        channelName: link.channelName,
        via: 'api',
      });
      json(res, 201, {
        link: publicLinkView(link),
        streamUrl: buildStreamUrl(base, link),
      });
    } catch (err) {
      json(res, 400, { error: 'bad_request', message: err.message });
    }
    return;
  }

  const linkMatch = path.match(/^\/api\/links\/([^/]+)(?:\/(revoke|enable|url))?$/);
  if (linkMatch) {
    const id = decodeURIComponent(linkMatch[1]);
    const action = linkMatch[2] || null;
    const base = resolvePublicBase(config);

    if (action === 'url' && method === 'GET') {
      const link = store.getLink(id);
      if (!link) {
        json(res, 404, { error: 'not_found' });
        return;
      }
      json(res, 200, {
        shortId: link.shortId,
        streamUrl: buildStreamUrl(base, link),
        token: link.token,
        legacyUrl: `${base}/v/${link.token}/index.m3u8`,
      });
      return;
    }

    if (action === 'revoke' && method === 'POST') {
      const link = store.revokeLink(id);
      if (!link) {
        json(res, 404, { error: 'not_found' });
        return;
      }
      store.appendHistory({ type: 'revoke', token: link.token, linkId: link.id, via: 'api' });
      json(res, 200, { ok: true, link: publicLinkView(link) });
      return;
    }

    if (action === 'enable' && method === 'POST') {
      const link = store.enableLink(id);
      if (!link) {
        json(res, 404, { error: 'not_found' });
        return;
      }
      store.appendHistory({ type: 'enable', token: link.token, linkId: link.id, via: 'api' });
      json(res, 200, { ok: true, link: publicLinkView(link) });
      return;
    }

    if (!action && method === 'GET') {
      const link = store.getLink(id);
      if (!link) {
        json(res, 404, { error: 'not_found' });
        return;
      }
      json(res, 200, {
        link: publicLinkView(link),
        streamUrl: buildStreamUrl(base, link),
        liveViewers: proxy.connections.list({ token: link.token }).length,
      });
      return;
    }

    if (!action && method === 'PATCH') {
      const body = await readJsonBody(req);
      try {
        const patch = buildLinkPatch(body);
        const link = store.updateLink(id, patch);
        if (!link) {
          json(res, 404, { error: 'not_found' });
          return;
        }
        json(res, 200, {
          ok: true,
          link: publicLinkView(link),
          streamUrl: buildStreamUrl(base, link),
        });
      } catch (err) {
        json(res, 400, { error: 'bad_request', message: err.message });
      }
      return;
    }

    if (!action && method === 'DELETE') {
      const link = store.getLink(id);
      if (!link) {
        json(res, 404, { error: 'not_found' });
        return;
      }
      store.deleteLink(id);
      store.appendHistory({ type: 'delete', token: link.token, linkId: link.id, via: 'api' });
      json(res, 200, { ok: true, id: link.shortId });
      return;
    }
  }

  // ── History / stats / export ────────────────────────────────────────
  if (path === '/api/history' && method === 'GET') {
    let token = url.searchParams.get('token') || undefined;
    if (token) {
      const link = store.getLink(token);
      if (link) token = link.token;
    }
    const events = store.readHistory({
      token,
      limit: Number(url.searchParams.get('limit') || 50) || 50,
      type: url.searchParams.get('type') || undefined,
    });
    json(res, 200, { events });
    return;
  }

  if (path === '/api/stats' && method === 'GET') {
    json(res, 200, buildStats(proxy, store, config));
    return;
  }

  if (path === '/api/export.m3u' || path === '/api/export-m3u') {
    if (method === 'GET') {
      const base = resolvePublicBase(config);
      const links = store.listLinks({ includeRevoked: false });
      const lines = ['#EXTM3U'];
      for (const l of links) {
        if (l.expiresAt && new Date(l.expiresAt).getTime() <= Date.now()) continue;
        const group = l.channelGroup ? ` group-title="${escapeAttr(l.channelGroup)}"` : '';
        lines.push(`#EXTINF:-1${group},${l.label || l.channelName}`);
        lines.push(buildStreamUrl(base, l));
      }
      const body = `${lines.join('\n')}\n`;
      res.writeHead(200, {
        'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
        'Content-Length': String(Buffer.byteLength(body)),
        'Cache-Control': 'no-store',
      });
      res.end(body);
      return;
    }
  }

  json(res, 404, { error: 'not_found', path });
}

function ensureSeed(store, config) {
  try {
    store.ensureCatalogSeed(config.playlistPath);
  } catch {
    /* ignore */
  }
}

function createLinkFromBody(store, config, body) {
  ensureSeed(store, config);
  const channelQuery = body.channel ?? body.channelId ?? body.query ?? body.slug;
  if (channelQuery == null || channelQuery === '') {
    throw new Error('Missing channel (id, slug, or name)');
  }
  const channels = catalogToPlaylistShape(store.listChannels());
  const channel = resolveChannel(channels, String(channelQuery));

  let expiresAt = null;
  const exp = body.expires ?? body.expiresAt ?? body.expire;
  if (exp && String(exp).toLowerCase() !== 'never') {
    if (typeof exp === 'string' && exp.includes('T')) {
      expiresAt = new Date(exp).toISOString();
    } else {
      const dur = parseDurationToMs(exp) ?? ms(String(exp));
      if (!dur) throw new Error(`Invalid duration: ${exp}`);
      expiresAt = new Date(Date.now() + dur).toISOString();
    }
  }

  return store.createLink({
    channelId: channel.id,
    channelName: channel.name,
    channelUrl: channel.url,
    channelGroup: channel.group,
    channelSlug: channel.slug,
    label: body.label || channel.name,
    note: body.note || '',
    maxClients: Number(body.maxClients ?? body.max ?? 0) || 0,
    expiresAt,
  });
}

function buildLinkPatch(body) {
  const patch = {};
  if (body.label !== undefined) patch.label = body.label;
  if (body.note !== undefined) patch.note = body.note;
  if (body.channelSlug !== undefined) patch.channelSlug = body.channelSlug;
  if (body.maxClients !== undefined || body.max !== undefined) {
    patch.maxClients = Number(body.maxClients ?? body.max) || 0;
  }
  if (body.expires !== undefined || body.expiresAt !== undefined || body.expire !== undefined) {
    const exp = body.expires ?? body.expiresAt ?? body.expire;
    if (!exp || String(exp).toLowerCase() === 'never') {
      patch.expiresAt = null;
    } else if (typeof exp === 'string' && exp.includes('T')) {
      patch.expiresAt = new Date(exp).toISOString();
    } else {
      const dur = parseDurationToMs(exp) ?? ms(String(exp));
      if (!dur) throw new Error(`Invalid duration: ${exp}`);
      patch.expiresAt = new Date(Date.now() + dur).toISOString();
    }
  }
  if (body.status === 'revoked' || body.status === 'active') {
    patch.status = body.status;
    if (body.status === 'active') patch.revokedAt = null;
    if (body.status === 'revoked') patch.revokedAt = new Date().toISOString();
  }
  return patch;
}

export function buildStats(proxy, store, config) {
  const links = store.listLinks({ includeRevoked: true });
  const active = links.filter((l) => l.status === 'active').length;
  const totalBytes = links.reduce((s, l) => s + (l.stats?.totalBytes || 0), 0);
  const totalHits = links.reduce((s, l) => s + (l.stats?.totalConnections || 0), 0);
  const top = [...links]
    .sort((a, b) => (b.stats?.totalBytes || 0) - (a.stats?.totalBytes || 0))
    .slice(0, 10)
    .map(publicLinkView);
  const origin = proxy.originPool?.getStats?.() || null;
  const channelCount = store.listChannels().length;
  return {
    links: { total: links.length, active, revoked: links.length - active },
    channels: channelCount,
    connections: totalHits,
    trafficBytes: totalBytes,
    traffic: formatBytes(totalBytes),
    liveViewers: proxy.connections.list().length,
    playlistPath: config.playlistPath,
    dataDir: config.dataDir,
    top,
    origin,
  };
}

export function publicLinkView(link) {
  return {
    id: link.id,
    shortId: link.shortId,
    token: link.token,
    label: link.label,
    channelId: link.channelId,
    channelName: link.channelName,
    channelGroup: link.channelGroup,
    channelSlug: link.channelSlug || '',
    status: link.status,
    maxClients: link.maxClients,
    expiresAt: link.expiresAt,
    createdAt: link.createdAt,
    revokedAt: link.revokedAt,
    note: link.note,
    stats: link.stats,
  };
}

function publicChannelView(c) {
  return {
    id: c.id,
    index: c.index,
    name: c.name,
    slug: c.slug || '',
    group: c.group || '',
    url: c.url,
    logo: c.logo || '',
    tvgId: c.tvgId || '',
    status: c.status || 'active',
    source: c.source || '',
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
    deletedAt: c.deletedAt || null,
  };
}

function publicSessionView(session) {
  if (!session) return null;
  return {
    id: session.id,
    token: session.token,
    linkId: session.linkId,
    channelName: session.channelName,
    ip: session.ip,
    viewerId: session.viewerId,
    client: session.client,
    userAgent: session.userAgent,
    bytes: session.bytes,
  };
}

async function readJsonBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  if (!chunks.length) return {};
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error('Invalid JSON body');
  }
}

function escapeAttr(s) {
  return String(s).replace(/"/g, "'");
}

/** Pretty multi-line origin stats for CLI / Telegram */
export function formatOriginReport(origin) {
  if (!origin) return 'No origin data.';
  const lines = [
    `Channels active:     ${origin.activeChannels}`,
    `Open upstream:       ${origin.openUpstreamConnections}`,
    `Upstream fetches:    ${origin.upstreamFetches}`,
    `Cache hits:          ${origin.cacheHits}`,
    `Coalesced:           ${origin.coalesced}`,
    `Cache misses:        ${origin.cacheMisses}`,
    `Upstream errors:     ${origin.upstreamErrors}`,
    `Bytes from origin:   ${formatBytes(origin.bytesFromOrigin)}`,
    `Bytes served:        ${formatBytes(origin.bytesServed)}`,
  ];
  if (origin.bytesFromOrigin > 0) {
    const ratio = (origin.bytesServed / origin.bytesFromOrigin).toFixed(2);
    lines.push(`Serve/origin ratio:  ${ratio}×`);
  }
  const ch = origin.channels || [];
  if (ch.length) {
    lines.push('', 'Per channel:');
    for (const c of ch.slice(0, 20)) {
      const host = c.channelHost || c.channelKey || '';
      const keyShort =
        String(c.channelKey || '').length > 64
          ? `${String(c.channelKey).slice(0, 61)}…`
          : c.channelKey || host;
      lines.push(
        `  • ${host || keyShort}`,
        `    busy=${c.upstreamBusy ? 'yes' : 'no'} · fetches=${c.upstreamFetches} · hits=${c.cacheHits} · coalesce=${c.coalesced} · cache=${formatBytes(c.cacheBytes)} (${c.cacheEntries} entries)`
      );
    }
  }
  return lines.join('\n');
}
