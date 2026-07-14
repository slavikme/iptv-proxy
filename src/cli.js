import { Command } from 'commander';
import chalk from 'chalk';
import Table from 'cli-table3';
import ms from 'ms';
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig, saveConfig, resolvePublicBase, defaultMachineHint } from './config.js';
import { findChannels, resolveChannel, listGroups, catalogToPlaylistShape } from './m3u.js';
import { Store } from './store.js';
import { createAndStartServer } from './server.js';
import { createTelegramBot } from './telegram.js';
import { formatOriginReport } from './admin-api.js';
import {
  buildStreamUrl,
  formatBytes,
  formatClient,
  formatDate,
  formatDuration,
  parseDurationToMs,
  truncate,
} from './utils.js';

export async function runCli(argv) {
  const program = new Command();

  program
    .name('iptv-proxy')
    .description('IPTV HLS proxy with shareable links, access control, and monitoring')
    .version('1.0.0')
    .option('--data-dir <path>', 'data directory for links/history/config')
    .option('--playlist <path>', 'path to playlist.m3u8');

  program
    .command('serve')
    .alias('start')
    .description('Start the proxy HTTP server')
    .option('-p, --port <number>', 'listen port')
    .option('-h, --host <host>', 'bind host (default 0.0.0.0)')
    .option('--public-url <url>', 'public base URL for rewritten playlists (e.g. http://my-ip:8787)')
    .action(async (opts, cmd) => {
      const global = cmd.optsWithGlobals ? cmd.optsWithGlobals() : program.opts();
      const overrides = pickOverrides(global, opts);
      if (opts.port) overrides.port = Number(opts.port);
      if (opts.host) overrides.host = opts.host;
      if (opts.publicUrl) overrides.publicBaseUrl = opts.publicUrl;

      const { proxy, config } = await createAndStartServer(overrides);
      const base = resolvePublicBase(config);
      console.log(chalk.green('IPTV proxy running'));
      console.log(`  Host:     ${config.host}:${config.port}`);
      console.log(`  Public:   ${base}`);
      console.log(`  Catalog:  ${proxy.store.listChannels().length} channels`);
      console.log(`  Data:     ${config.dataDir}`);
      console.log(`  Machine:  ${defaultMachineHint()}`);
      console.log(
        chalk.dim(
          config.adminSecret
            ? '  Admin:    /health + /api/* (localhost or X-Api-Key)'
            : '  Admin:    /health + /api/* (localhost only; set IPTV_ADMIN_SECRET for remote)'
        )
      );
      console.log(
        chalk.dim('  Stream:   GET /v/<shortId>/<slug>.m3u8  (share links)')
      );

      const telegram = createTelegramBot({ config, proxy });
      await telegram.start();
      if (telegram.enabled) {
        console.log(chalk.cyan('  Telegram: bot control enabled'));
      }

      console.log(chalk.dim('Press Ctrl+C to stop.'));

      const shutdown = async () => {
        console.log('\nShutting down…');
        await telegram.stop();
        await proxy.stop();
        process.exit(0);
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
    });

  program
    .command('channels')
    .alias('list')
    .description('List channels from the managed catalog')
    .option('-s, --search <query>', 'filter by name/group/slug/id')
    .option('-g, --group <name>', 'filter by group')
    .option('-n, --limit <number>', 'max results', '50')
    .option('-a, --all', 'include soft-deleted channels')
    .option('--groups', 'list groups only')
    .action((opts, cmd) => {
      const config = configFrom(cmd, opts);
      const store = storeWithCatalog(config);
      const raw = store.listChannels({ includeDeleted: Boolean(opts.all) });
      const channels = catalogToPlaylistShape(raw);
      if (opts.groups) {
        printGroups(channels);
        return;
      }
      const list = findChannels(channels, {
        search: opts.search,
        group: opts.group,
        limit: Number(opts.limit) || 50,
      });
      const table = new Table({
        head: ['#', 'Slug', 'Name', 'Group', 'Status'],
        colWidths: [6, 28, 36, 18, 10],
        wordWrap: true,
      });
      for (const c of list) {
        table.push([
          c.index,
          truncate(c.slug || c.id, 26),
          truncate(c.name, 34),
          truncate(c.group || '', 16),
          c.status === 'deleted' ? chalk.red('deleted') : chalk.green('active'),
        ]);
      }
      console.log(table.toString());
      console.log(
        chalk.dim(
          `Showing ${list.length} of ${channels.length} channels (managed catalog)`
        )
      );
    });

  program
    .command('channel-add')
    .description('Add a channel manually (URL + title)')
    .requiredOption('--url <url>', 'upstream stream/playlist URL')
    .requiredOption('--title <name>', 'channel title')
    .option('--group <name>', 'group title')
    .option('--slug <slug>', 'custom URL slug (human-readable)')
    .action((opts, cmd) => {
      const config = configFrom(cmd, opts);
      const store = storeWithCatalog(config);
      const result = store.addChannel({
        url: opts.url,
        title: opts.title,
        group: opts.group || '',
        slug: opts.slug || '',
        source: 'cli',
      });
      const verb = result.action === 'restored' ? 'Restored' : 'Added';
      console.log(chalk.green(`${verb} channel`));
      printChannelDetails(result.channel);
    });

  program
    .command('channel-edit <id|slug>')
    .description('Edit channel title, slug, group, or URL')
    .option('--title <name>', 'new title')
    .option('--slug <slug>', 'new URL slug')
    .option('--group <name>', 'new group')
    .option('--url <url>', 'new upstream URL')
    .action((id, opts, cmd) => {
      const config = configFrom(cmd, opts);
      const store = storeWithCatalog(config);
      const patch = {};
      if (opts.title !== undefined) patch.title = opts.title;
      if (opts.slug !== undefined) patch.slug = opts.slug;
      if (opts.group !== undefined) patch.group = opts.group;
      if (opts.url !== undefined) patch.url = opts.url;
      if (!Object.keys(patch).length) {
        throw new Error('Nothing to update (use --title, --slug, --group, and/or --url)');
      }
      const channel = store.updateChannel(id, patch);
      if (!channel) throw new Error(`Channel not found: ${id}`);
      console.log(chalk.green('Channel updated'));
      printChannelDetails(channel);
    });

  program
    .command('channel-rm <id|slug>')
    .alias('channel-delete')
    .description('Soft-delete a channel (re-import of same URL restores it)')
    .action((id, opts, cmd) => {
      const config = configFrom(cmd, opts);
      const store = storeWithCatalog(config);
      const channel = store.deleteChannel(id);
      if (!channel) throw new Error(`Channel not found: ${id}`);
      console.log(
        chalk.yellow(
          `Deleted ${channel.slug} — ${channel.name} (soft-delete; re-import restores)`
        )
      );
    });

  program
    .command('channel-restore <id|slug>')
    .description('Restore a soft-deleted channel')
    .action((id, opts, cmd) => {
      const config = configFrom(cmd, opts);
      const store = storeWithCatalog(config);
      const channel = store.restoreChannel(id);
      if (!channel) throw new Error(`Channel not found: ${id}`);
      console.log(chalk.green(`Restored ${channel.slug} — ${channel.name}`));
    });

  program
    .command('import <file>')
    .alias('import-playlist')
    .description('Import/merge an M3U playlist into the catalog (dedup by URL)')
    .action((file, opts, cmd) => {
      const config = configFrom(cmd, opts);
      const store = storeWithCatalog(config);
      const filePath = path.resolve(file);
      if (!fs.existsSync(filePath)) throw new Error(`File not found: ${filePath}`);
      const content = fs.readFileSync(filePath, 'utf8');
      const result = store.importPlaylist(content, {
        name: path.basename(filePath),
        source: 'cli',
      });
      console.log(chalk.green('Playlist imported'));
      console.log(`  File:     ${path.basename(filePath)}`);
      console.log(`  Parsed:   ${result.parsed}`);
      console.log(`  Added:    ${result.added}`);
      console.log(`  Skipped:  ${result.skipped} (duplicate URLs)`);
      console.log(`  Restored: ${result.restored} (previously deleted)`);
      console.log(`  Active:   ${result.totalActive}`);
    });

  program
    .command('groups')
    .description('List channel groups from the catalog')
    .action((opts, cmd) => {
      const config = configFrom(cmd, opts);
      const store = storeWithCatalog(config);
      printGroups(catalogToPlaylistShape(store.listChannels()));
    });

  program
    .command('create <channel>')
    .description('Create a shareable stream link for a channel (id, slug, or name)')
    .option('-l, --label <label>', 'friendly label')
    .option('--note <text>', 'admin note')
    .option('-m, --max-clients <n>', 'max concurrent clients (0 = unlimited)', '0')
    .option('-e, --expires <duration>', 'expiry (e.g. 2h, 7d, 30m)')
    .action((channelQuery, opts, cmd) => {
      const config = configFrom(cmd, opts);
      const store = storeWithCatalog(config);
      const channels = catalogToPlaylistShape(store.listChannels());
      const channel = resolveChannel(channels, channelQuery);

      let expiresAt = null;
      if (opts.expires) {
        const dur = parseDurationToMs(opts.expires) ?? ms(opts.expires);
        if (!dur) throw new Error(`Invalid duration: ${opts.expires}`);
        expiresAt = new Date(Date.now() + dur).toISOString();
      }

      const link = store.createLink({
        channelId: channel.id,
        channelName: channel.name,
        channelUrl: channel.url,
        channelGroup: channel.group,
        channelSlug: channel.slug,
        label: opts.label || channel.name,
        note: opts.note || '',
        maxClients: Number(opts.maxClients) || 0,
        expiresAt,
      });

      const base = resolvePublicBase(config);
      const streamUrl = buildStreamUrl(base, link);

      console.log(chalk.green('Link created'));
      printLinkDetails(link, streamUrl);
    });

  program
    .command('links')
    .description('List shareable links')
    .option('-a, --all', 'include revoked links')
    .action((opts, cmd) => {
      const config = configFrom(cmd, opts);
      const store = new Store(config.dataDir);
      const links = store.listLinks({ includeRevoked: Boolean(opts.all) });
      const base = resolvePublicBase(config);

      if (!links.length) {
        console.log(chalk.dim('No links yet. Create one with: iptv-proxy create <channel>'));
        return;
      }

      const table = new Table({
        head: ['Short', 'Status', 'Channel', 'Clients', 'Expires', 'Hits', 'Traffic'],
        colWidths: [10, 10, 36, 10, 22, 8, 12],
        wordWrap: true,
      });

      for (const l of links) {
        table.push([
          l.shortId,
          statusColor(l.status),
          truncate(l.label || l.channelName, 34),
          l.maxClients > 0 ? String(l.maxClients) : '∞',
          l.expiresAt ? formatDate(l.expiresAt) : 'never',
          String(l.stats?.totalConnections || 0),
          formatBytes(l.stats?.totalBytes || 0),
        ]);
      }
      console.log(table.toString());
      console.log(chalk.dim(`Share URL: ${base}/v/<shortId>/<slug>.m3u8`));
      console.log(chalk.dim(`Use "iptv-proxy info <shortId|token>" for full details`));
    });

  program
    .command('info <id>')
    .description('Show link details (short id, id, or token)')
    .action((id, opts, cmd) => {
      const config = configFrom(cmd, opts);
      const store = new Store(config.dataDir);
      const link = store.getLink(id);
      if (!link) throw new Error(`Link not found: ${id}`);
      const base = resolvePublicBase(config);
      const streamUrl = buildStreamUrl(base, link);
      printLinkDetails(link, streamUrl);
    });

  program
    .command('revoke <id>')
    .description('Revoke a link (deny further access)')
    .action((id, opts, cmd) => {
      const config = configFrom(cmd, opts);
      const store = new Store(config.dataDir);
      const link = store.revokeLink(id);
      if (!link) throw new Error(`Link not found: ${id}`);
      store.appendHistory({ type: 'revoke', token: link.token, linkId: link.id });
      console.log(chalk.yellow(`Revoked ${link.shortId} — ${link.label || link.channelName}`));
    });

  program
    .command('enable <id>')
    .description('Re-enable a previously revoked link')
    .action((id, opts, cmd) => {
      const config = configFrom(cmd, opts);
      const store = new Store(config.dataDir);
      const link = store.enableLink(id);
      if (!link) throw new Error(`Link not found: ${id}`);
      store.appendHistory({ type: 'enable', token: link.token, linkId: link.id });
      console.log(chalk.green(`Enabled ${link.shortId} — ${link.label || link.channelName}`));
    });

  program
    .command('delete <id>')
    .description('Permanently delete a link record')
    .action((id, opts, cmd) => {
      const config = configFrom(cmd, opts);
      const store = new Store(config.dataDir);
      const link = store.getLink(id);
      if (!link) throw new Error(`Link not found: ${id}`);
      store.deleteLink(id);
      store.appendHistory({ type: 'delete', token: link.token, linkId: link.id });
      console.log(chalk.red(`Deleted ${link.shortId}`));
    });

  program
    .command('set-limit <id> <maxClients>')
    .description('Set max concurrent clients for a link (0 = unlimited)')
    .action((id, maxClients, opts, cmd) => {
      const config = configFrom(cmd, opts);
      const store = new Store(config.dataDir);
      const link = store.updateLink(id, { maxClients: Number(maxClients) || 0 });
      if (!link) throw new Error(`Link not found: ${id}`);
      console.log(
        chalk.green(
          `Updated ${link.shortId}: max clients = ${link.maxClients > 0 ? link.maxClients : 'unlimited'}`
        )
      );
    });

  program
    .command('set-expiry <id> <duration|never>')
    .description('Set or clear expiry (e.g. 12h, 7d, never)')
    .action((id, duration, opts, cmd) => {
      const config = configFrom(cmd, opts);
      const store = new Store(config.dataDir);
      let expiresAt = null;
      if (String(duration).toLowerCase() !== 'never') {
        const dur = parseDurationToMs(duration) ?? ms(duration);
        if (!dur) throw new Error(`Invalid duration: ${duration}`);
        expiresAt = new Date(Date.now() + dur).toISOString();
      }
      const link = store.updateLink(id, { expiresAt });
      if (!link) throw new Error(`Link not found: ${id}`);
      console.log(
        chalk.green(
          `Updated ${link.shortId}: expires ${expiresAt ? formatDate(expiresAt) : 'never'}`
        )
      );
    });

  program
    .command('monitor')
    .alias('connections')
    .description('Show live connections from a running server')
    .option('--url <base>', 'server base URL (default http://127.0.0.1:<port>)')
    .option('-t, --token <id>', 'filter by link token/short id')
    .option('-w, --watch', 'refresh every 2 seconds')
    .action(async (opts, cmd) => {
      const config = configFrom(cmd, opts);
      const base = adminBase(config, opts);

      const render = async () => {
        const qs = opts.token ? `?token=${encodeURIComponent(opts.token)}` : '';
        const data = await adminFetch(config, base, `/api/connections${qs}`);

        if (opts.watch) {
          console.clear();
          console.log(chalk.dim(`Live monitor — ${new Date().toLocaleTimeString()} — ${base}`));
        }

        const list = data.connections || [];
        if (!list.length) {
          console.log(chalk.dim('No active connections'));
          return;
        }

        const table = new Table({
          head: ['Conn ID', 'Channel', 'Client', 'IP', 'Viewer', 'Bytes', 'Since'],
          colWidths: [16, 22, 14, 14, 12, 10, 20],
          wordWrap: true,
        });
        for (const c of list) {
          table.push([
            c.id,
            truncate(c.channelName, 20),
            truncate(c.client || formatClient(c.userAgent), 12),
            c.ip,
            truncate(c.viewerId || '-', 10),
            formatBytes(c.bytes),
            formatDate(c.startedAt),
          ]);
        }
        console.log(table.toString());
        console.log(chalk.dim(`${list.length} active connection(s)`));
      };

      if (opts.watch) {
        // eslint-disable-next-line no-constant-condition
        while (true) {
          try {
            await render();
          } catch (err) {
            console.error(chalk.red(err.message));
          }
          await sleep(2000);
        }
      } else {
        await render();
      }
    });

  program
    .command('origin')
    .description('Show shared-origin pool stats (one upstream connection per channel)')
    .option('--url <base>', 'server base URL (default http://127.0.0.1:<port>)')
    .option('-w, --watch', 'refresh every 2 seconds')
    .option('--json', 'raw JSON')
    .action(async (opts, cmd) => {
      const config = configFrom(cmd, opts);
      const base = adminBase(config, opts);

      const render = async () => {
        const data = await adminFetch(config, base, '/api/origin');
        if (opts.watch) {
          console.clear();
          console.log(chalk.dim(`Origin pool — ${new Date().toLocaleTimeString()} — ${base}`));
        }
        if (opts.json) {
          console.log(JSON.stringify(data, null, 2));
          return;
        }
        console.log(chalk.bold('Shared origin (upstream)'));
        console.log(formatOriginReport(data));
      };

      if (opts.watch) {
        // eslint-disable-next-line no-constant-condition
        while (true) {
          try {
            await render();
          } catch (err) {
            console.error(chalk.red(err.message));
          }
          await sleep(2000);
        }
      } else {
        await render();
      }
    });

  program
    .command('status')
    .description('Server status from a running instance (/api/status)')
    .option('--url <base>', 'server base URL')
    .option('--json', 'raw JSON')
    .action(async (opts, cmd) => {
      const config = configFrom(cmd, opts);
      const base = adminBase(config, opts);
      const data = await adminFetch(config, base, '/api/status');
      if (opts.json) {
        console.log(JSON.stringify(data, null, 2));
        return;
      }
      console.log(chalk.bold('IPTV Proxy Status'));
      console.log(`  OK:         ${data.ok !== false ? 'yes' : 'no'}`);
      console.log(`  Started:    ${data.startedAt || '-'}`);
      console.log(`  Public:     ${data.publicBase || '-'}`);
      console.log(`  Live:       ${data.activeConnections ?? data.active?.length ?? 0} viewer(s)`);
      console.log(`  Links:      ${(data.links || []).length}`);
      if (data.origin) {
        console.log(chalk.bold('\nOrigin sharing'));
        console.log(formatOriginReport(data.origin));
      }
    });

  program
    .command('kick <connectionId>')
    .description('Kick an active connection on the running server')
    .option('--url <base>', 'server base URL')
    .action(async (connectionId, opts, cmd) => {
      const config = configFrom(cmd, opts);
      const base = adminBase(config, opts);
      await adminFetch(config, base, `/api/kick/${encodeURIComponent(connectionId)}`, {
        method: 'POST',
      });
      console.log(chalk.yellow(`Kicked ${connectionId}`));
    });

  program
    .command('history')
    .description('Show connection / access history')
    .option('-t, --token <id>', 'filter by link token/short/id')
    .option('-n, --limit <number>', 'max events', '50')
    .option('--type <type>', 'filter type (connect, disconnect, denied, …)')
    .action((opts, cmd) => {
      const config = configFrom(cmd, opts);
      const store = new Store(config.dataDir);

      let tokenFilter = opts.token;
      if (tokenFilter) {
        const link = store.getLink(tokenFilter);
        if (link) tokenFilter = link.token;
      }

      const events = store.readHistory({
        token: tokenFilter,
        limit: Number(opts.limit) || 50,
        type: opts.type,
      });

      if (!events.length) {
        console.log(chalk.dim('No history yet'));
        return;
      }

      const table = new Table({
        head: ['Time', 'Type', 'Channel / Detail', 'Client', 'IP', 'Extra'],
        colWidths: [20, 10, 24, 14, 14, 22],
        wordWrap: true,
      });

      for (const e of events) {
        table.push([
          formatDate(e.ts),
          e.type || '',
          truncate(e.channelName || e.reason || e.message || e.linkId || '', 22),
          truncate(e.client || formatClient(e.userAgent), 12),
          e.ip || '',
          extraHistory(e),
        ]);
      }
      console.log(table.toString());
    });

  program
    .command('stats')
    .description('Show aggregate usage stats')
    .action((opts, cmd) => {
      const config = configFrom(cmd, opts);
      const store = new Store(config.dataDir);
      const links = store.listLinks({ includeRevoked: true });
      const active = links.filter((l) => l.status === 'active').length;
      const revoked = links.length - active;
      const totalBytes = links.reduce((s, l) => s + (l.stats?.totalBytes || 0), 0);
      const totalHits = links.reduce((s, l) => s + (l.stats?.totalConnections || 0), 0);

      console.log(chalk.bold('IPTV Proxy Stats'));
      console.log(`  Links:        ${links.length} (${active} active, ${revoked} revoked)`);
      console.log(`  Connections:  ${totalHits}`);
      console.log(`  Traffic:      ${formatBytes(totalBytes)}`);
      console.log(`  Channels:     ${store.listChannels().length}`);
      console.log(`  Data dir:     ${config.dataDir}`);

      const top = [...links]
        .sort((a, b) => (b.stats?.totalBytes || 0) - (a.stats?.totalBytes || 0))
        .slice(0, 10);
      if (top.length) {
        console.log(chalk.bold('\nTop links by traffic'));
        const table = new Table({ head: ['Short', 'Channel', 'Hits', 'Traffic'] });
        for (const l of top) {
          table.push([
            l.shortId,
            truncate(l.label || l.channelName, 40),
            String(l.stats?.totalConnections || 0),
            formatBytes(l.stats?.totalBytes || 0),
          ]);
        }
        console.log(table.toString());
      }
    });

  program
    .command('config')
    .description('Show or update configuration')
    .option('--set-port <n>', 'default listen port')
    .option('--set-host <host>', 'default bind host')
    .option('--set-public-url <url>', 'public base URL for link rewrites')
    .option('--set-playlist <path>', 'default playlist path')
    .option('--set-ua <ua>', 'upstream User-Agent')
    .action((opts, cmd) => {
      const global = program.opts();
      let config = loadConfig({
        dataDir: global.dataDir,
        playlistPath: global.playlist,
      });

      const patch = {};
      if (opts.setPort) patch.port = Number(opts.setPort);
      if (opts.setHost) patch.host = opts.setHost;
      if (opts.setPublicUrl !== undefined) patch.publicBaseUrl = opts.setPublicUrl;
      if (opts.setPlaylist) patch.playlistPath = path.resolve(opts.setPlaylist);
      if (opts.setUa) patch.userAgent = opts.setUa;

      if (Object.keys(patch).length) {
        config = saveConfig(patch, config.dataDir);
        console.log(chalk.green('Config updated'));
      }

      console.log(JSON.stringify(
        {
          host: config.host,
          port: config.port,
          publicBaseUrl: config.publicBaseUrl || null,
          playlistPath: config.playlistPath,
          dataDir: config.dataDir,
          userAgent: config.userAgent,
        },
        null,
        2
      ));
    });

  program
    .command('url <id>')
    .description('Print stream URL for a link')
    .action((id, opts, cmd) => {
      const config = configFrom(cmd, opts);
      const store = new Store(config.dataDir);
      const link = store.getLink(id);
      if (!link) throw new Error(`Link not found: ${id}`);
      const base = resolvePublicBase(config);
      console.log(buildStreamUrl(base, link));
    });

  program
    .command('export-m3u')
    .description('Export an M3U of active proxy links')
    .option('-o, --output <file>', 'write to file instead of stdout')
    .action((opts, cmd) => {
      const config = configFrom(cmd, opts);
      const store = new Store(config.dataDir);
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
      if (opts.output) {
        fs.writeFileSync(opts.output, body, 'utf8');
        console.log(chalk.green(`Wrote ${links.length} entries to ${opts.output}`));
      } else {
        process.stdout.write(body);
      }
    });

  await program.parseAsync(argv);
}

function configFrom(cmd, opts = {}) {
  // Walk up to root program options
  let p = cmd;
  while (p.parent) p = p.parent;
  const global = p.opts ? p.opts() : {};
  return loadConfig({
    dataDir: global.dataDir || opts.dataDir,
    playlistPath: global.playlist || opts.playlist,
  });
}

/** Headers for protected /api/* calls */
function adminHeaders(config) {
  const h = { Accept: 'application/json' };
  if (config.adminSecret) {
    h['X-Api-Key'] = config.adminSecret;
  }
  return h;
}

function adminBase(config, opts = {}) {
  return (opts.url || `http://127.0.0.1:${config.port}`).replace(/\/$/, '');
}

async function adminFetch(config, base, path, init = {}) {
  let res;
  try {
    res = await fetch(`${base}${path}`, {
      ...init,
      headers: { ...adminHeaders(config), ...(init.headers || {}) },
    });
  } catch (err) {
    throw new Error(
      `Cannot reach server at ${base} (${err.message}). Is it running? (iptv-proxy serve / docker compose exec)`
    );
  }
  if (res.status === 401) {
    throw new Error(
      'Admin API unauthorized. Use docker compose exec (localhost) or set IPTV_ADMIN_SECRET.'
    );
  }
  if (!res.ok) {
    let detail = '';
    try {
      const j = await res.json();
      detail = j.message || j.error || '';
    } catch {
      /* ignore */
    }
    throw new Error(`HTTP ${res.status}${detail ? `: ${detail}` : ''} (${path})`);
  }
  const ct = res.headers.get('content-type') || '';
  if (ct.includes('json')) return res.json();
  return res.text();
}

function printGroups(channels) {
  const groups = listGroups(channels);
  const table = new Table({ head: ['Group', 'Channels'] });
  for (const g of groups) table.push([g.name, g.count]);
  console.log(table.toString());
  console.log(chalk.dim(`${groups.length} groups, ${channels.length} channels total`));
}

function pickOverrides(global = {}, opts = {}) {
  const o = {};
  if (global.dataDir) o.dataDir = global.dataDir;
  if (global.playlist) o.playlistPath = global.playlist;
  if (opts.dataDir) o.dataDir = opts.dataDir;
  if (opts.playlist) o.playlistPath = opts.playlist;
  return o;
}

function storeWithCatalog(config) {
  const store = new Store(config.dataDir);
  try {
    store.ensureCatalogSeed(config.playlistPath);
  } catch {
    /* ignore seed errors */
  }
  return store;
}

function printChannelDetails(channel) {
  console.log(`  ID:     ${channel.id}`);
  console.log(`  Slug:   ${channel.slug}`);
  console.log(`  Name:   ${channel.name}`);
  if (channel.group) console.log(`  Group:  ${channel.group}`);
  console.log(`  URL:    ${channel.url}`);
  console.log(`  Status: ${channel.status || 'active'}`);
}

function printLinkDetails(link, streamUrl) {
  console.log(`  Short ID:   ${link.shortId}`);
  console.log(`  ID:         ${link.id}`);
  console.log(`  Status:     ${statusColor(link.status)}`);
  console.log(`  Channel:    ${link.channelName}`);
  if (link.channelSlug) console.log(`  Slug:       ${link.channelSlug}`);
  if (link.channelGroup) console.log(`  Group:      ${link.channelGroup}`);
  console.log(`  Label:      ${link.label || '-'}`);
  if (link.note) console.log(`  Note:       ${link.note}`);
  console.log(`  Max clients:${link.maxClients > 0 ? ` ${link.maxClients}` : ' unlimited'}`);
  console.log(`  Expires:    ${link.expiresAt ? formatDate(link.expiresAt) : 'never'}`);
  console.log(`  Created:    ${formatDate(link.createdAt)}`);
  if (link.revokedAt) console.log(`  Revoked:    ${formatDate(link.revokedAt)}`);
  console.log(`  Hits:       ${link.stats?.totalConnections || 0}`);
  console.log(`  Traffic:    ${formatBytes(link.stats?.totalBytes || 0)}`);
  console.log(`  Last access:${link.stats?.lastAccessAt ? ` ${formatDate(link.stats.lastAccessAt)}` : ' -'}`);
  console.log(chalk.cyan(`  Stream URL: ${streamUrl}`));
  console.log(chalk.dim(`  Token:      ${link.token} (legacy path still works)`));
}

function statusColor(status) {
  if (status === 'active') return chalk.green(status);
  if (status === 'revoked') return chalk.red(status);
  return status;
}

function extraHistory(e) {
  const parts = [];
  if (e.bytes) {
    parts.push(formatBytes(e.bytes) + (e.durationMs ? ` / ${formatDuration(e.durationMs)}` : ''));
  }
  if (e.reason) parts.push(e.reason);
  if (e.connectionId) parts.push(e.connectionId);
  if (e.viewerId) parts.push(`v:${e.viewerId}`);
  return parts.join(' · ') || '';
}

function escapeAttr(s) {
  return String(s).replace(/"/g, "'");
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
