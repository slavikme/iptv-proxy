import { encodeUpstream, resolveUrl } from './utils.js';

/**
 * Rewrite an HLS playlist so every URI goes through our proxy.
 * Handles media segments, nested playlists, keys, maps, and #EXT-X-MEDIA.
 *
 * When viewerId is set, every resource URL includes /p/<viewerId>/ so each
 * player instance is tracked as its own live connection (even same IP).
 *
 * shareKey is the public path segment (prefer shortId over long token).
 */
export function rewritePlaylist(body, { token, shareKey, baseUrl, proxyBase, viewerId }) {
  const key = shareKey || token;
  const lines = body.split(/\r?\n/);
  const out = [];

  for (const line of lines) {
    if (!line) {
      out.push(line);
      continue;
    }

    // URI attribute lines: #EXT-X-KEY, #EXT-X-MAP, #EXT-X-MEDIA, #EXT-X-I-FRAME-STREAM-INF, #EXT-X-SESSION-KEY
    if (line.startsWith('#')) {
      if (/URI="/i.test(line)) {
        out.push(rewriteUriAttribute(line, { token: key, baseUrl, proxyBase, viewerId }));
      } else {
        out.push(line);
      }
      continue;
    }

    // Bare URL line (segment or nested playlist)
    const absolute = resolveUrl(baseUrl, line.trim());
    if (!absolute) {
      out.push(line);
      continue;
    }
    out.push(toProxyUrl(proxyBase, key, absolute, viewerId));
  }

  return out.join('\n');
}

function rewriteUriAttribute(line, { token, baseUrl, proxyBase, viewerId }) {
  return line.replace(/URI="([^"]+)"/gi, (_, uri) => {
    const absolute = resolveUrl(baseUrl, uri);
    if (!absolute) return `URI="${uri}"`;
    return `URI="${toProxyUrl(proxyBase, token, absolute, viewerId)}"`;
  });
}

export function toProxyUrl(proxyBase, shareKey, upstreamUrl, viewerId) {
  const encoded = encodeUpstream(upstreamUrl);
  const base = proxyBase.replace(/\/$/, '');
  if (viewerId) {
    // /p/ = per-player session (not /c/ — old path invalidated so VLC history cannot reuse one id)
    return `${base}/v/${shareKey}/p/${encodeURIComponent(viewerId)}/u/${encoded}`;
  }
  return `${base}/v/${shareKey}/u/${encoded}`;
}

/**
 * Sticky media playlist URL for one player open.
 * Optional one-time ticket (?t=) forces a fork when a second client reuses a cached master.
 */
export function playerMediaUrl(proxyBase, shareKey, viewerId, ticket, slug = 'stream') {
  const base = proxyBase.replace(/\/$/, '');
  // Prefer plain ASCII slug; fall back to "stream" (never percent-encode path)
  let safeSlug = String(slug || 'stream');
  if (!/^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/.test(safeSlug)) {
    safeSlug = 'stream';
  }
  const url = `${base}/v/${shareKey}/p/${encodeURIComponent(viewerId)}/${safeSlug}.m3u8`;
  if (ticket) return `${url}?t=${encodeURIComponent(ticket)}`;
  return url;
}

/**
 * Guess playlist base URL (directory of the playlist resource).
 */
export function playlistBaseUrl(playlistUrl) {
  try {
    const u = new URL(playlistUrl);
    // strip query for path resolution but keep origin+dir
    const path = u.pathname.endsWith('/')
      ? u.pathname
      : u.pathname.replace(/\/[^/]*$/, '/');
    return `${u.origin}${path}`;
  } catch {
    return playlistUrl;
  }
}
