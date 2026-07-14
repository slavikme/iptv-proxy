import { matchQuery } from './utils.js';

/**
 * M3U/M3U8 helpers for *importing* playlist text into the channel catalog.
 *
 * This is NOT storage. After import, channels live in data/channels.json
 * (the app "DB"). The original file is not retained.
 *
 * - parsePlaylist: upload/import/seed text → channel rows
 * - findChannels / resolveChannel / listGroups: catalog search (CLI, Telegram, API)
 */

/**
 * Parse M3U/M3U8 playlist text into a channel list.
 * Supports #EXTINF, #EXTGRP, and common tvg-* attributes.
 */
export function parsePlaylist(content) {
  const lines = String(content || '').split(/\r?\n/);
  const channels = [];
  let pending = null;
  let group = '';
  let index = 0;

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;

    if (line.startsWith('#EXTGRP:')) {
      group = line.slice('#EXTGRP:'.length).trim();
      if (pending) pending.group = group;
      continue;
    }

    if (line.startsWith('#EXTINF:')) {
      pending = parseExtInf(line);
      pending.group = group;
      continue;
    }

    if (line.startsWith('#')) continue;

    if (pending) {
      index += 1;
      channels.push({
        id: index,
        name: pending.name || `Channel ${index}`,
        url: line,
        group: pending.group || '',
        logo: pending.logo || '',
        tvgId: pending.tvgId || '',
        tvgRec: pending.tvgRec || '',
        duration: pending.duration ?? 0,
        attrs: pending.attrs || {},
      });
      pending = null;
    }
  }

  return channels;
}

function parseExtInf(line) {
  // #EXTINF:duration [attrs],name
  const withoutTag = line.slice('#EXTINF:'.length);
  const comma = withoutTag.lastIndexOf(',');
  let meta = withoutTag;
  let name = '';
  if (comma >= 0) {
    meta = withoutTag.slice(0, comma).trim();
    name = withoutTag.slice(comma + 1).trim();
  }

  let duration = 0;
  const attrs = {};
  const parts = meta.match(/^(-?\d+(?:\.\d+)?)?(.*)$/);
  if (parts) {
    if (parts[1] != null && parts[1] !== '') duration = Number(parts[1]);
    const attrStr = (parts[2] || '').trim();
    const re = /([a-zA-Z0-9_-]+)="([^"]*)"/g;
    let m;
    while ((m = re.exec(attrStr)) !== null) {
      attrs[m[1]] = m[2];
    }
  }

  return {
    name,
    duration,
    logo: attrs['tvg-logo'] || attrs.logo || '',
    tvgId: attrs['tvg-id'] || '',
    tvgRec: attrs['tvg-rec'] || '',
    group: attrs['group-title'] || '',
    attrs,
  };
}

export function findChannels(channels, { search, group, limit } = {}) {
  let list = channels;
  if (group) {
    list = list.filter((c) => matchQuery(c.group, group));
  }
  if (search) {
    list = list.filter(
      (c) =>
        matchQuery(c.name, search) ||
        matchQuery(c.group, search) ||
        matchQuery(c.slug, search) ||
        String(c.id) === String(search)
    );
  }
  if (limit && limit > 0) {
    list = list.slice(0, limit);
  }
  return list;
}

export function resolveChannel(channels, query) {
  if (query == null || query === '') {
    throw new Error('Channel query is required (id, slug, or name)');
  }

  const q = String(query).trim();

  const byId = channels.find((c) => String(c.id) === q);
  if (byId) return byId;

  const bySlug = channels.find(
    (c) => c.slug && String(c.slug).toLowerCase() === q.toLowerCase()
  );
  if (bySlug) return bySlug;

  if (/^\d+$/.test(q)) {
    const n = Number(q);
    const byNumId = channels.find((c) => c.id === n || Number(c.id) === n);
    if (byNumId) return byNumId;
    if (n >= 1 && n <= channels.length) return channels[n - 1];
  }

  const exact = channels.find((c) => c.name.toLowerCase() === q.toLowerCase());
  if (exact) return exact;

  const partial = channels.filter(
    (c) => matchQuery(c.name, q) || matchQuery(c.slug, q)
  );
  if (partial.length === 1) return partial[0];
  if (partial.length === 0) {
    throw new Error(`No channel matches "${q}"`);
  }

  const sample = partial
    .slice(0, 8)
    .map(
      (c) =>
        `  ${c.slug || c.id}  ${c.name}${c.group ? `  [${c.group}]` : ''}`
    )
    .join('\n');
  throw new Error(
    `Ambiguous channel "${q}" (${partial.length} matches). Be more specific or use slug/id:\n${sample}${
      partial.length > 8 ? `\n  …and ${partial.length - 8} more` : ''
    }`
  );
}

/** Map catalog records (channels.json) to the shape used by find/resolve/listGroups. */
export function catalogToPlaylistShape(channels) {
  return (channels || []).map((c, i) => ({
    id: c.id,
    index: i + 1,
    name: c.name,
    url: c.url,
    group: c.group || '',
    logo: c.logo || '',
    tvgId: c.tvgId || '',
    slug: c.slug || '',
    status: c.status || 'active',
    source: c.source || '',
  }));
}

export function listGroups(channels) {
  const map = new Map();
  for (const c of channels) {
    const g = c.group || '(ungrouped)';
    map.set(g, (map.get(g) || 0) + 1);
  }
  return [...map.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}
