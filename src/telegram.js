import ms from 'ms';
import { findChannels, resolveChannel, listGroups, catalogToPlaylistShape } from './m3u.js';
import { resolvePublicBase } from './config.js';
import { formatOriginReport, buildStats } from './admin-api.js';
import {
  buildStreamUrl,
  formatBytes,
  formatClient,
  formatDate,
  formatDuration,
  parseDurationToMs,
  truncate,
} from './utils.js';

const TG_API = 'https://api.telegram.org';

/**
 * Slash commands shown in Telegram autocomplete + bot menu.
 * Names: 1–32 chars, a-z / 0-9 / _. Descriptions: 3–256 chars.
 */
export const BOT_COMMANDS = [
  { command: 'start', description: 'Open menu & welcome' },
  { command: 'help', description: 'Full command list' },
  { command: 'status', description: 'Server status' },
  { command: 'channels', description: 'Search channels (query optional)' },
  { command: 'groups', description: 'List channel groups' },
  { command: 'chadd', description: 'Add channel: /chadd <url> | <title>' },
  { command: 'chedit', description: 'Edit channel: /chedit <slug> title=…' },
  { command: 'chdel', description: 'Delete channel: /chdel <slug|id>' },
  { command: 'chrestore', description: 'Restore channel: /chrestore <slug>' },
  { command: 'create', description: 'Create link: /create <slug|name> …' },
  { command: 'links', description: 'List active stream links' },
  { command: 'info', description: 'Link details: /info <id>' },
  { command: 'url', description: 'Print stream URL: /url <id>' },
  { command: 'revoke', description: 'Revoke a link: /revoke <id>' },
  { command: 'enable', description: 'Re-enable link: /enable <id>' },
  { command: 'delete', description: 'Delete link: /delete <id>' },
  { command: 'limit', description: 'Max clients: /limit <id> <n>' },
  { command: 'expire', description: 'Expiry: /expire <id> <24h|never>' },
  { command: 'monitor', description: 'Live viewers' },
  { command: 'origin', description: 'Upstream origin pool (1 conn/channel)' },
  { command: 'kick', description: 'Kick viewer: /kick <connId>' },
  { command: 'history', description: 'Access history' },
  { command: 'stats', description: 'Usage statistics' },
  { command: 'export', description: 'Export active links as M3U text' },
  { command: 'menu', description: 'Show reply keyboard menu' },
  { command: 'cancel', description: 'Cancel multi-step flow' },
];

/** Bottom reply keyboard (quick actions). */
const REPLY_MENU = {
  keyboard: [
    [{ text: '/channels' }, { text: '/links' }, { text: '/monitor' }],
    [{ text: '/origin' }, { text: '/status' }, { text: '/stats' }],
    [{ text: '/create' }, { text: '/history' }, { text: '/help' }],
  ],
  resize_keyboard: true,
  is_persistent: true,
  input_field_placeholder: 'Command or channel search…',
};

/**
 * Telegram long-polling bot for full iptv-proxy control.
 * Only chat IDs listed in config.telegramAllowedIds may issue commands.
 */
export class TelegramBot {
  /**
   * @param {object} opts
   * @param {import('./config.js').loadConfig extends Function ? any : any} opts.config
   * @param {import('./server.js').ProxyServer} opts.proxy
   */
  constructor({ config, proxy }) {
    this.config = config;
    this.proxy = proxy;
    this.store = proxy.store;
    this.token = config.telegramBotToken;
    this.allowedIds = new Set(
      (config.telegramAllowedIds || []).map((id) => String(id).trim()).filter(Boolean)
    );
    this.offset = 0;
    this.stopped = false;
    this.pollAbort = null;
    this._loopPromise = null;
    /** @type {Map<string, { step: string, data: object }>} */
    this.sessions = new Map();
  }

  get enabled() {
    return Boolean(this.token) && this.allowedIds.size > 0;
  }

  async start() {
    if (!this.enabled) {
      console.log(
        'Telegram bot disabled (set TELEGRAM_BOT_TOKEN and TELEGRAM_ALLOWED_IDS to enable)'
      );
      return;
    }

    await this.api('deleteWebhook', { drop_pending_updates: false });
    const me = await this.api('getMe');
    const username = me?.result?.username || 'bot';
    console.log(
      `Telegram bot: @${username} (allowed: ${[...this.allowedIds].join(', ')})`
    );

    await this.registerMenus();

    // Optional: notify owner that bot is online
    if (this.config.telegramNotifyOnStart) {
      for (const id of this.allowedIds) {
        await this.send(
          id,
          `✅ *IPTV Proxy* is online\nHost: \`${this.config.host}:${this.config.port}\`\nPublic: \`${resolvePublicBase(this.config)}\`\nTap *Menu* or type \`/\` for commands.`,
          { reply_markup: REPLY_MENU }
        ).catch(() => {});
      }
    }

    this.stopped = false;
    this._loopPromise = this.pollLoop();
  }

  /**
   * Register slash-command autocomplete + chat menu button.
   * Scopes: default (all users), all_private_chats, and each allowed chat.
   */
  async registerMenus() {
    const commands = BOT_COMMANDS.map(({ command, description }) => ({
      command,
      description: description.slice(0, 256),
    }));

    const scopes = [
      { type: 'default' },
      { type: 'all_private_chats' },
      ...[...this.allowedIds].map((chatId) => ({
        type: 'chat',
        chat_id: Number(chatId) || chatId,
      })),
    ];

    for (const scope of scopes) {
      try {
        await this.api('setMyCommands', { commands, scope });
      } catch (err) {
        console.error(`setMyCommands (${scope.type}) failed:`, err.message);
      }
    }

    // Menu button next to the message field → command list
    try {
      await this.api('setChatMenuButton', {
        menu_button: { type: 'commands' },
      });
    } catch (err) {
      console.error('setChatMenuButton failed:', err.message);
    }

    for (const chatId of this.allowedIds) {
      try {
        await this.api('setChatMenuButton', {
          chat_id: Number(chatId) || chatId,
          menu_button: { type: 'commands' },
        });
      } catch {
        /* chat may not exist yet until user opens bot */
      }
    }

    console.log(`Telegram menu: ${commands.length} slash commands registered`);
  }

  async stop() {
    this.stopped = true;
    if (this.pollAbort) this.pollAbort.abort();
    if (this._loopPromise) {
      await this._loopPromise.catch(() => {});
      this._loopPromise = null;
    }
  }

  async api(method, body) {
    const res = await fetch(`${TG_API}/bot${this.token}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      signal: body?.timeout ? undefined : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!data.ok) {
      const desc = data.description || res.statusText || 'Telegram API error';
      const err = new Error(desc);
      err.code = data.error_code;
      throw err;
    }
    return data;
  }

  async send(chatId, text, extra = {}) {
    const chunks = splitMessage(String(text), 4000);
    let last;
    for (const chunk of chunks) {
      last = await this.api('sendMessage', {
        chat_id: chatId,
        text: chunk,
        parse_mode: extra.parse_mode ?? 'Markdown',
        disable_web_page_preview: true,
        ...extra,
        // don't re-spread parse_mode wrong
        reply_markup: extra.reply_markup,
      });
    }
    return last;
  }

  async sendPlain(chatId, text, extra = {}) {
    return this.send(chatId, text, { ...extra, parse_mode: undefined });
  }

  async pollLoop() {
    while (!this.stopped) {
      this.pollAbort = new AbortController();
      try {
        const res = await fetch(
          `${TG_API}/bot${this.token}/getUpdates?offset=${this.offset}&timeout=30&allowed_updates=${encodeURIComponent(JSON.stringify(['message', 'callback_query']))}`,
          { signal: this.pollAbort.signal }
        );
        const data = await res.json();
        if (!data.ok) {
          console.error('Telegram getUpdates error:', data.description);
          await sleep(3000);
          continue;
        }
        for (const update of data.result || []) {
          this.offset = update.update_id + 1;
          try {
            await this.handleUpdate(update);
          } catch (err) {
            console.error('Telegram handler error:', err.message || err);
          }
        }
      } catch (err) {
        if (this.stopped || err.name === 'AbortError') break;
        console.error('Telegram poll error:', err.message || err);
        await sleep(3000);
      }
    }
  }

  isAllowed(chatId, userId) {
    const ids = [chatId, userId].map(String);
    return ids.some((id) => this.allowedIds.has(id));
  }

  async handleUpdate(update) {
    if (update.callback_query) {
      await this.handleCallback(update.callback_query);
      return;
    }

    const msg = update.message || update.edited_message;
    if (!msg || !msg.chat) return;

    const chatId = msg.chat.id;
    const userId = msg.from?.id;
    const text = (msg.text || msg.caption || '').trim();

    if (!this.isAllowed(chatId, userId)) {
      // Silent ignore for unknown users (security)
      if (text.startsWith('/') || msg.document) {
        await this.sendPlain(chatId, '⛔ Unauthorized.');
      }
      return;
    }

    // Playlist file upload (.m3u / .m3u8 / text)
    if (msg.document) {
      await this.handleDocument(chatId, msg);
      return;
    }

    if (!text) return;

    // Multi-step session (e.g. create wizard)
    const sessionKey = String(chatId);
    if (this.sessions.has(sessionKey) && !text.startsWith('/')) {
      await this.continueSession(chatId, text);
      return;
    }

    const [rawCmd, ...args] = text.split(/\s+/);
    const cmd = rawCmd.replace(/@[\w_]+$/i, '').toLowerCase();

    switch (cmd) {
      case '/start':
        await this.cmdStart(chatId);
        break;
      case '/menu':
        await this.cmdMenu(chatId);
        break;
      case '/help':
        await this.cmdHelp(chatId);
        break;
      case '/status':
        await this.cmdStatus(chatId);
        break;
      case '/channels':
      case '/search':
        await this.cmdChannels(chatId, args.join(' '));
        break;
      case '/groups':
        await this.cmdGroups(chatId);
        break;
      case '/chadd':
      case '/channeladd':
        await this.cmdChannelAdd(chatId, args);
        break;
      case '/chedit':
      case '/channeledit':
        await this.cmdChannelEdit(chatId, args);
        break;
      case '/chdel':
      case '/channeldel':
      case '/channelrm':
        await this.cmdChannelDel(chatId, args[0]);
        break;
      case '/chrestore':
      case '/channelrestore':
        await this.cmdChannelRestore(chatId, args[0]);
        break;
      case '/create':
        await this.cmdCreate(chatId, args);
        break;
      case '/links':
        await this.cmdLinks(chatId, args.includes('--all') || args.includes('all'));
        break;
      case '/info':
        await this.cmdInfo(chatId, args[0]);
        break;
      case '/url':
        await this.cmdUrl(chatId, args[0]);
        break;
      case '/revoke':
        await this.cmdRevoke(chatId, args[0]);
        break;
      case '/enable':
        await this.cmdEnable(chatId, args[0]);
        break;
      case '/delete':
        await this.cmdDelete(chatId, args[0]);
        break;
      case '/limit':
      case '/setlimit':
        await this.cmdSetLimit(chatId, args[0], args[1]);
        break;
      case '/expire':
      case '/setexpiry':
        await this.cmdSetExpiry(chatId, args[0], args[1]);
        break;
      case '/monitor':
      case '/connections':
        await this.cmdMonitor(chatId);
        break;
      case '/origin':
        await this.cmdOrigin(chatId);
        break;
      case '/kick':
        await this.cmdKick(chatId, args[0]);
        break;
      case '/history':
        await this.cmdHistory(chatId, args);
        break;
      case '/stats':
        await this.cmdStats(chatId);
        break;
      case '/export':
      case '/exportm3u':
        await this.cmdExport(chatId);
        break;
      case '/cancel':
        this.sessions.delete(sessionKey);
        await this.sendPlain(chatId, 'Cancelled.');
        break;
      default:
        if (cmd.startsWith('/')) {
          await this.sendPlain(chatId, `Unknown command: ${cmd}\nSend /help for the list.`);
        } else {
          // bare text → search channels
          await this.cmdChannels(chatId, text);
        }
    }
  }

  async handleCallback(cq) {
    const chatId = cq.message?.chat?.id;
    const userId = cq.from?.id;
    const data = cq.data || '';

    await this.api('answerCallbackQuery', { callback_query_id: cq.id }).catch(() => {});

    if (!this.isAllowed(chatId, userId)) return;

    if (data.startsWith('create:')) {
      const channelId = data.slice('create:'.length);
      await this.quickCreate(chatId, channelId);
      return;
    }
    if (data.startsWith('info:')) {
      await this.cmdInfo(chatId, data.slice('info:'.length));
      return;
    }
    if (data.startsWith('revoke:')) {
      await this.cmdRevoke(chatId, data.slice('revoke:'.length));
      return;
    }
    if (data.startsWith('enable:')) {
      await this.cmdEnable(chatId, data.slice('enable:'.length));
      return;
    }
    if (data.startsWith('delete:')) {
      await this.cmdDelete(chatId, data.slice('delete:'.length));
      return;
    }
    if (data.startsWith('url:')) {
      await this.cmdUrl(chatId, data.slice('url:'.length));
      return;
    }
    if (data.startsWith('kick:')) {
      await this.cmdKick(chatId, data.slice('kick:'.length));
      return;
    }
  }

  async cmdStart(chatId) {
    const text = [
      '*IPTV Proxy Manager*',
      '',
      'Use the *Menu* button (left of the message field) or type `/` for autocomplete.',
      'The keyboard below has quick actions.',
      '',
      'Send `/help` for the full list, or type a channel name to search.',
      '',
      '_Upload an .m3u / .m3u8 file to import channels into the catalog._',
    ].join('\n');
    await this.send(chatId, text, { reply_markup: REPLY_MENU });
  }

  async cmdMenu(chatId) {
    const lines = BOT_COMMANDS.map((c) => `/${c.command} — ${c.description}`);
    await this.send(chatId, `*Commands*\n\n${lines.join('\n')}`, {
      reply_markup: REPLY_MENU,
    });
  }

  async cmdHelp(chatId) {
    const text = [
      '*IPTV Proxy Bot*',
      '',
      '_Type `/` for autocomplete · Menu button · keyboard below_',
      '',
      '*Channels (catalog)*',
      '`/channels [query]` — search / list',
      '`/groups` — channel groups',
      '`/chadd <url> | <title>` — add manually',
      '`/chedit <slug> title=… slug=… group=…`',
      '`/chdel <slug|id>` — soft-delete (re-import restores)',
      '`/chrestore <slug|id>`',
      '📎 *Upload .m3u / .m3u8* — merge into catalog (dedup by URL)',
      '',
      '*Share links*',
      '`/create <slug|name> [opts]` — create stream link',
      '  opts: `label=…` `max=N` `expires=24h` `note=…`',
      '`/links` · `/links all`',
      '`/info <id>` · `/url <id>`',
      '`/revoke <id>` · `/enable <id>` · `/delete <id>`',
      '`/limit <id> <n>` · `/expire <id> <dur|never>`',
      '',
      '*Live*',
      '`/monitor` — active viewers',
      '`/origin` — upstream origin pool (1 conn / channel)',
      '`/kick <connId>`',
      '`/history [id] [n]` · `/stats` · `/status`',
      '`/export` — M3U of active links',
      '',
      '`/menu` — show this keyboard again',
      '`/cancel` — abort multi-step flow',
      '',
      '_Tip: send plain text to search channels._',
      '_Share URL shape: `/v/<shortId>/<slug>.m3u8`_',
    ].join('\n');
    await this.send(chatId, text, { reply_markup: REPLY_MENU });
  }

  async cmdStatus(chatId) {
    const base = resolvePublicBase(this.config);
    const active = this.proxy.connections.list().length;
    const links = this.store.listLinks({ includeRevoked: true });
    const alive = links.filter((l) => l.status === 'active').length;
    const origin = this.proxy.originPool.getStats();
    const text = [
      '*Server status*',
      `• Uptime since: ${formatDate(this.proxy.startedAt)}`,
      `• Listen: \`${this.config.host}:${this.config.port}\``,
      `• Public: \`${base}\``,
      `• Active viewers: *${active}*`,
      `• Links: *${alive}* active / ${links.length} total`,
      `• Catalog channels: *${this.store.listChannels().length}*`,
      `• Origin channels: *${origin.activeChannels}* · open upstream: *${origin.openUpstreamConnections}*`,
      `• Origin fetches: ${origin.upstreamFetches} · cache hits: ${origin.cacheHits}`,
    ].join('\n');
    await this.send(chatId, text);
  }

  async cmdOrigin(chatId) {
    const origin = this.proxy.originPool.getStats();
    const report = formatOriginReport(origin);
    // Telegram Markdown-ish: send as plain for monospace-ish readability
    await this.sendPlain(chatId, `Shared origin pool\n\n${report}`);
  }

  async cmdExport(chatId) {
    const base = resolvePublicBase(this.config);
    const links = this.store.listLinks({ includeRevoked: false });
    const lines = ['#EXTM3U'];
    let n = 0;
    for (const l of links) {
      if (l.expiresAt && new Date(l.expiresAt).getTime() <= Date.now()) continue;
      const group = l.channelGroup ? ` group-title="${String(l.channelGroup).replace(/"/g, "'")}"` : '';
      lines.push(`#EXTINF:-1${group},${l.label || l.channelName}`);
      lines.push(buildStreamUrl(base, l));
      n += 1;
    }
    if (!n) {
      await this.sendPlain(chatId, 'No active (non-expired) links to export.');
      return;
    }
    const body = `${lines.join('\n')}\n`;
    // Telegram message limit ~4096; truncate with note if needed
    if (body.length > 3500) {
      await this.sendPlain(
        chatId,
        `Export has ${n} links (${body.length} chars) — too large for one message.\nUse CLI: iptv-proxy export-m3u -o links.m3u`
      );
      return;
    }
    await this.sendPlain(chatId, body);
  }

  async cmdChannels(chatId, query) {
    const channels = this.loadChannels();
    const q = (query || '').trim();
    const list = findChannels(channels, { search: q || undefined, limit: 15 });
    if (!list.length) {
      await this.sendPlain(
        chatId,
        q
          ? `No channels match "${q}"`
          : 'No channels in catalog.\nUpload an .m3u file or /chadd <url> | <title>'
      );
      return;
    }

    const lines = list.map(
      (c) =>
        `${c.index}. ${c.slug || c.id}  ${c.name}${c.group ? `  [${c.group}]` : ''}`
    );
    const header = q
      ? `Channels matching *${escapeMd(q)}* (${list.length}):`
      : `Channels (first ${list.length} of ${channels.length}):`;

    const keyboard = {
      inline_keyboard: list.slice(0, 8).map((c) => [
        {
          text: `➕ ${truncate(c.name, 28)}`,
          callback_data: `create:${c.slug || c.id}`,
        },
      ]),
    };

    await this.send(chatId, `${header}\n\`\`\`\n${lines.join('\n')}\n\`\`\``, {
      reply_markup: keyboard,
    });
  }

  /**
   * /chadd https://… | Channel Title
   * /chadd https://example/stream.m3u8 | My Channel
   */
  async cmdChannelAdd(chatId, args) {
    const raw = args.join(' ').trim();
    if (!raw) {
      await this.sendPlain(
        chatId,
        'Usage: /chadd <url> | <title>\nExample: /chadd https://x/y.m3u8 | BBC HD'
      );
      return;
    }
    let url;
    let title;
    if (raw.includes('|')) {
      const parts = raw.split('|').map((s) => s.trim());
      url = parts[0];
      title = parts.slice(1).join('|').trim();
    } else {
      const m = raw.match(/^(https?:\/\/\S+)\s+(.+)$/i);
      if (m) {
        url = m[1];
        title = m[2].trim();
      }
    }
    if (!url || !title) {
      await this.sendPlain(chatId, 'Need both URL and title.\n/chadd <url> | <title>');
      return;
    }
    try {
      const result = this.store.addChannel({
        url,
        title,
        source: 'telegram',
      });
      const ch = result.channel;
      await this.sendPlain(
        chatId,
        `${result.action === 'restored' ? '♻️ Restored' : '✅ Added'} ${ch.name}\nslug: ${ch.slug}\nid: ${ch.id}`
      );
    } catch (err) {
      await this.sendPlain(chatId, `❌ ${err.message}`);
    }
  }

  /**
   * /chedit <slug|id> title=New Name slug=new-slug group=Sport
   */
  async cmdChannelEdit(chatId, args) {
    if (!args.length) {
      await this.sendPlain(
        chatId,
        'Usage: /chedit <slug|id> title=… slug=… group=…\nExample: /chedit bbc-hd title=BBC HD UK'
      );
      return;
    }
    const id = args[0];
    const patch = {};
    for (const a of args.slice(1)) {
      const m = a.match(/^(title|name|slug|group|url)=(.+)$/i);
      if (m) {
        const key = m[1].toLowerCase();
        if (key === 'name') patch.title = m[2];
        else patch[key] = m[2];
      }
    }
    // Allow: /chedit slug New Title Here
    if (!Object.keys(patch).length && args.length > 1) {
      patch.title = args.slice(1).join(' ');
    }
    if (!Object.keys(patch).length) {
      await this.sendPlain(chatId, 'Nothing to update. Use title=… slug=… group=…');
      return;
    }
    try {
      const channel = this.store.updateChannel(id, patch);
      if (!channel) {
        await this.sendPlain(chatId, `Channel not found: ${id}`);
        return;
      }
      await this.sendPlain(
        chatId,
        `✅ Updated ${channel.name}\nslug: ${channel.slug}\ngroup: ${channel.group || '-'}`
      );
    } catch (err) {
      await this.sendPlain(chatId, `❌ ${err.message}`);
    }
  }

  async cmdChannelDel(chatId, id) {
    if (!id) {
      await this.sendPlain(chatId, 'Usage: /chdel <slug|id>');
      return;
    }
    const channel = this.store.deleteChannel(id);
    if (!channel) {
      await this.sendPlain(chatId, `Channel not found: ${id}`);
      return;
    }
    await this.sendPlain(
      chatId,
      `🗑 Deleted ${channel.slug} — ${channel.name}\n(soft-delete; re-import of same URL restores it)`
    );
  }

  async cmdChannelRestore(chatId, id) {
    if (!id) {
      await this.sendPlain(chatId, 'Usage: /chrestore <slug|id>');
      return;
    }
    const channel = this.store.restoreChannel(id);
    if (!channel) {
      await this.sendPlain(chatId, `Channel not found: ${id}`);
      return;
    }
    await this.sendPlain(chatId, `♻️ Restored ${channel.slug} — ${channel.name}`);
  }

  async handleDocument(chatId, msg) {
    const doc = msg.document;
    const name = doc.file_name || 'playlist.m3u';
    const lower = name.toLowerCase();
    const okExt =
      lower.endsWith('.m3u') ||
      lower.endsWith('.m3u8') ||
      lower.endsWith('.txt') ||
      (doc.mime_type && /mpegurl|m3u|text|octet-stream/i.test(doc.mime_type));
    if (!okExt) {
      await this.sendPlain(
        chatId,
        `Unsupported file: ${name}\nSend an .m3u or .m3u8 playlist to import channels.`
      );
      return;
    }
    if (doc.file_size && doc.file_size > 8 * 1024 * 1024) {
      await this.sendPlain(chatId, 'File too large (max 8 MB).');
      return;
    }
    try {
      await this.sendPlain(chatId, `📥 Importing ${name}…`);
      const fileMeta = await this.api('getFile', { file_id: doc.file_id });
      const filePath = fileMeta?.result?.file_path;
      if (!filePath) throw new Error('Could not resolve Telegram file path');
      const fileUrl = `https://api.telegram.org/file/bot${this.token}/${filePath}`;
      const res = await fetch(fileUrl);
      if (!res.ok) throw new Error(`Download failed: HTTP ${res.status}`);
      const content = await res.text();
      const result = this.store.importPlaylist(content, {
        name,
        source: 'telegram',
      });
      await this.sendPlain(
        chatId,
        [
          `✅ Imported ${name}`,
          `Parsed:   ${result.parsed}`,
          `Added:    ${result.added}`,
          `Skipped:  ${result.skipped} (duplicate URL)`,
          `Restored: ${result.restored} (was deleted)`,
          `Active:   ${result.totalActive}`,
        ].join('\n')
      );
    } catch (err) {
      await this.sendPlain(chatId, `❌ Import failed: ${err.message}`);
    }
  }

  async cmdGroups(chatId) {
    const groups = listGroups(this.loadChannels());
    const lines = groups.map((g) => `${g.name}: ${g.count}`);
    await this.sendPlain(chatId, `Groups (${groups.length}):\n${lines.join('\n')}`);
  }

  /**
   * /create 17 label=guest max=2 expires=24h
   * /create BBC World News UK max=1
   */
  async cmdCreate(chatId, args) {
    if (!args.length) {
      this.sessions.set(String(chatId), { step: 'create_query', data: {} });
      await this.sendPlain(
        chatId,
        'Send channel id or name to create a link.\nExample: 17\nOr: BBC World News UK\n/cancel to abort.'
      );
      return;
    }

    const { query, opts } = parseCreateArgs(args);
    try {
      const channel = resolveChannel(this.loadChannels(), query);
      const link = this.createLinkForChannel(channel, opts);
      await this.sendLinkCard(chatId, link, '✅ Link created');
    } catch (err) {
      await this.sendPlain(chatId, `❌ ${err.message}`);
    }
  }

  async continueSession(chatId, text) {
    const key = String(chatId);
    const session = this.sessions.get(key);
    if (!session) return;

    if (session.step === 'create_query') {
      this.sessions.delete(key);
      try {
        const channel = resolveChannel(this.loadChannels(), text);
        const link = this.createLinkForChannel(channel, {});
        await this.sendLinkCard(chatId, link, '✅ Link created');
      } catch (err) {
        await this.sendPlain(chatId, `❌ ${err.message}`);
      }
    }
  }

  async quickCreate(chatId, channelId) {
    try {
      const channel = resolveChannel(this.loadChannels(), channelId);
      // Auto-create defaults: unlimited clients, 24h
      const link = this.createLinkForChannel(channel, {});
      await this.sendLinkCard(chatId, link, '✅ Link created (unlimited clients, 24h)');
    } catch (err) {
      await this.sendPlain(chatId, `❌ ${err.message}`);
    }
  }

  createLinkForChannel(channel, opts = {}) {
    // Defaults for Telegram-created links: unlimited clients, 24h expiry
    // Override with max=N / expires=… on /create when needed
    const hasMax = opts.max != null || opts.maxClients != null;
    const maxClients = hasMax ? Number(opts.max ?? opts.maxClients) || 0 : 0;

    let expiresAt = null;
    const expRaw = opts.expires ?? opts.expire;
    const exp = expRaw === undefined ? '24h' : expRaw;
    if (exp && String(exp).toLowerCase() !== 'never') {
      const dur = parseDurationToMs(exp) ?? ms(String(exp));
      if (!dur) throw new Error(`Invalid duration: ${exp}`);
      expiresAt = new Date(Date.now() + dur).toISOString();
    }

    return this.store.createLink({
      channelId: channel.id,
      channelName: channel.name,
      channelUrl: channel.url,
      channelGroup: channel.group,
      channelSlug: channel.slug,
      label: opts.label || channel.name,
      note: opts.note || 'via telegram',
      maxClients,
      expiresAt,
    });
  }

  streamUrl(link) {
    return buildStreamUrl(resolvePublicBase(this.config), link);
  }

  liveViewersFor(link) {
    return this.proxy.connections.list({ token: link.token }).length;
  }

  linkStatusMeta(link) {
    const expired =
      link.status === 'active' &&
      link.expiresAt &&
      new Date(link.expiresAt).getTime() <= Date.now();
    if (link.status === 'revoked') {
      return { key: 'revoked', emoji: '🔴', label: 'revoked' };
    }
    if (expired) {
      return { key: 'expired', emoji: '⏰', label: 'expired' };
    }
    return { key: 'active', emoji: '🟢', label: 'active' };
  }

  formatExpiry(link) {
    if (!link.expiresAt) return 'never';
    const msLeft = new Date(link.expiresAt).getTime() - Date.now();
    if (msLeft <= 0) return `expired (${formatDate(link.expiresAt)})`;
    return `${formatDate(link.expiresAt)}  (${formatDuration(msLeft)} left)`;
  }

  async sendLinkCard(chatId, link, title) {
    const url = this.streamUrl(link);
    const st = this.linkStatusMeta(link);
    const live = this.liveViewersFor(link);
    const max =
      link.maxClients > 0 ? String(link.maxClients) : 'unlimited';
    // HTML parse mode so the stream URL is a real tappable hyperlink (not monospace code)
    const text = [
      escapeHtml(title),
      '',
      `${st.emoji} <b>${escapeHtml(link.label || link.channelName)}</b>`,
      `ID <code>${escapeHtml(link.shortId)}</code> · ${escapeHtml(st.label)}`,
      `📺 ${escapeHtml(link.channelName)}${
        link.channelSlug ? ` · <code>${escapeHtml(link.channelSlug)}</code>` : ''
      }${link.channelGroup ? ` · ${escapeHtml(link.channelGroup)}` : ''}`,
      `👥 Clients: <b>${live}</b> live / max <b>${escapeHtml(max)}</b>`,
      `📊 ${link.stats?.totalConnections || 0} connections · ${formatBytes(link.stats?.totalBytes || 0)}`,
      `⏱ Expires: ${escapeHtml(this.formatExpiry(link))}`,
      link.stats?.lastAccessAt
        ? `👁 Last access: ${escapeHtml(formatDate(link.stats.lastAccessAt))}`
        : '👁 Last access: never',
      '',
      `🔗 <a href="${escapeHtml(url)}">${escapeHtml(url)}</a>`,
    ].join('\n');

    const actions =
      st.key === 'revoked'
        ? [
            { text: '📋 Info', callback_data: `info:${link.shortId}` },
            { text: '✅ Enable', callback_data: `enable:${link.shortId}` },
            { text: '🗑 Delete', callback_data: `delete:${link.shortId}` },
          ]
        : [
            { text: '📋 Info', callback_data: `info:${link.shortId}` },
            { text: '📤 Copy URL', callback_data: `url:${link.shortId}` },
            { text: '🚫 Revoke', callback_data: `revoke:${link.shortId}` },
          ];

    await this.send(chatId, text, {
      parse_mode: 'HTML',
      reply_markup: { inline_keyboard: [actions] },
    });
  }

  async cmdLinks(chatId, all = false) {
    const links = this.store.listLinks({ includeRevoked: all });
    if (!links.length) {
      await this.sendPlain(
        chatId,
        all
          ? 'No links stored yet.\nCreate one with /create <channel id or name>'
          : 'No active links.\nCreate one with /create <channel>\nOr /links all for revoked too.'
      );
      return;
    }

    // Sort: live viewers first, then recently accessed, then created
    const sorted = [...links].sort((a, b) => {
      const liveDiff = this.liveViewersFor(b) - this.liveViewersFor(a);
      if (liveDiff) return liveDiff;
      const aLast = a.stats?.lastAccessAt ? new Date(a.stats.lastAccessAt).getTime() : 0;
      const bLast = b.stats?.lastAccessAt ? new Date(b.stats.lastAccessAt).getTime() : 0;
      if (bLast !== aLast) return bLast - aLast;
      return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
    });

    const show = sorted.slice(0, 15);
    let nActive = 0;
    let nExpired = 0;
    let nRevoked = 0;
    let nLive = 0;
    for (const l of links) {
      const st = this.linkStatusMeta(l);
      if (st.key === 'active') nActive += 1;
      else if (st.key === 'expired') nExpired += 1;
      else nRevoked += 1;
      nLive += this.liveViewersFor(l);
    }

    const summaryParts = [
      `🟢 ${nActive} ready`,
      nExpired ? `⏰ ${nExpired} expired` : null,
      all || nRevoked ? `🔴 ${nRevoked} revoked` : null,
      `👁 ${nLive} watching now`,
    ].filter(Boolean);

    const header = [
      `📋 Stream links (${links.length}${all ? ' total' : ' shown'})`,
      summaryParts.join(' · '),
      '',
    ];

    const blocks = show.map((l, i) => this.formatLinkListEntry(l, i + 1));
    let body = header.join('\n') + blocks.join('\n\n————————————\n\n');

    if (sorted.length > show.length) {
      body += `\n\n…and ${sorted.length - show.length} more. Use /info <id> or /links all`;
    }
    body += `\n\nTap a button below, or:\n/info <id>  ·  /url <id>  ·  /revoke <id>`;

    // Inline buttons: one row per link (up to 8) — Info / URL / Revoke
    const keyboard = show.slice(0, 8).map((l) => {
      const st = this.linkStatusMeta(l);
      if (st.key === 'revoked') {
        return [
          { text: `ℹ️ ${l.shortId}`, callback_data: `info:${l.shortId}` },
          { text: '✅ Enable', callback_data: `enable:${l.shortId}` },
        ];
      }
      const live = this.liveViewersFor(l);
      const liveMark = live > 0 ? ` 👁${live}` : '';
      return [
        { text: `${st.emoji} ${l.shortId}${liveMark}`, callback_data: `info:${l.shortId}` },
        { text: '🔗 URL', callback_data: `url:${l.shortId}` },
        { text: '🚫', callback_data: `revoke:${l.shortId}` },
      ];
    });

    await this.sendPlain(chatId, body, {
      reply_markup: { inline_keyboard: keyboard },
    });
  }

  formatLinkListEntry(link, index) {
    const st = this.linkStatusMeta(link);
    const url = this.streamUrl(link);
    const live = this.liveViewersFor(link);
    const max = link.maxClients > 0 ? String(link.maxClients) : '∞';
    const title = link.label || link.channelName;
    const channelLine =
      link.label && link.label !== link.channelName
        ? `Channel: ${link.channelName}${link.channelSlug ? ` (${link.channelSlug})` : ''}`
        : `Channel: ${link.channelSlug || link.channelName}${link.channelGroup ? ` · ${link.channelGroup}` : ''}`;

    return [
      `${index}. ${st.emoji} ${title}`,
      `   ID: ${link.shortId}   ·   ${st.label}`,
      `   ${channelLine}`,
      `   Viewers: ${live} live / max ${max}`,
      `   Usage: ${link.stats?.totalConnections || 0} hits · ${formatBytes(link.stats?.totalBytes || 0)}`,
      `   Expires: ${this.formatExpiry(link)}`,
      `   Last access: ${link.stats?.lastAccessAt ? formatDate(link.stats.lastAccessAt) : 'never'}`,
      `   URL: ${url}`,
    ].join('\n');
  }

  async cmdInfo(chatId, id) {
    if (!id) {
      await this.sendPlain(chatId, 'Usage: /info <shortId|token>');
      return;
    }
    const link = this.store.getLink(id);
    if (!link) {
      await this.sendPlain(chatId, `Link not found: ${id}`);
      return;
    }
    await this.sendLinkCard(chatId, link, '📎 Link info');
  }

  async cmdUrl(chatId, id) {
    if (!id) {
      await this.sendPlain(chatId, 'Usage: /url <shortId|token>');
      return;
    }
    const link = this.store.getLink(id);
    if (!link) {
      await this.sendPlain(chatId, `Link not found: ${id}`);
      return;
    }
    await this.sendPlain(chatId, this.streamUrl(link));
  }

  async cmdRevoke(chatId, id) {
    if (!id) {
      await this.sendPlain(chatId, 'Usage: /revoke <shortId|token>');
      return;
    }
    const link = this.store.revokeLink(id);
    if (!link) {
      await this.sendPlain(chatId, `Link not found: ${id}`);
      return;
    }
    this.store.appendHistory({ type: 'revoke', token: link.token, linkId: link.id, via: 'telegram' });
    await this.sendPlain(chatId, `🚫 Revoked ${link.shortId} — ${link.label || link.channelName}`);
  }

  async cmdEnable(chatId, id) {
    if (!id) {
      await this.sendPlain(chatId, 'Usage: /enable <shortId|token>');
      return;
    }
    const link = this.store.enableLink(id);
    if (!link) {
      await this.sendPlain(chatId, `Link not found: ${id}`);
      return;
    }
    this.store.appendHistory({ type: 'enable', token: link.token, linkId: link.id, via: 'telegram' });
    await this.sendPlain(chatId, `✅ Enabled ${link.shortId}`);
  }

  async cmdDelete(chatId, id) {
    if (!id) {
      await this.sendPlain(chatId, 'Usage: /delete <shortId|token>');
      return;
    }
    const link = this.store.getLink(id);
    if (!link) {
      await this.sendPlain(chatId, `Link not found: ${id}`);
      return;
    }
    this.store.deleteLink(id);
    this.store.appendHistory({ type: 'delete', token: link.token, linkId: link.id, via: 'telegram' });
    await this.sendPlain(chatId, `🗑 Deleted ${link.shortId}`);
  }

  async cmdSetLimit(chatId, id, max) {
    if (!id || max === undefined) {
      await this.sendPlain(chatId, 'Usage: /limit <id> <n>  (0 = unlimited)');
      return;
    }
    const link = this.store.updateLink(id, { maxClients: Number(max) || 0 });
    if (!link) {
      await this.sendPlain(chatId, `Link not found: ${id}`);
      return;
    }
    await this.sendPlain(
      chatId,
      `Updated ${link.shortId}: max clients = ${link.maxClients > 0 ? link.maxClients : 'unlimited'}`
    );
  }

  async cmdSetExpiry(chatId, id, duration) {
    if (!id || !duration) {
      await this.sendPlain(chatId, 'Usage: /expire <id> <12h|7d|never>');
      return;
    }
    let expiresAt = null;
    if (String(duration).toLowerCase() !== 'never') {
      const dur = parseDurationToMs(duration) ?? ms(duration);
      if (!dur) {
        await this.sendPlain(chatId, `Invalid duration: ${duration}`);
        return;
      }
      expiresAt = new Date(Date.now() + dur).toISOString();
    }
    const link = this.store.updateLink(id, { expiresAt });
    if (!link) {
      await this.sendPlain(chatId, `Link not found: ${id}`);
      return;
    }
    await this.sendPlain(
      chatId,
      `Updated ${link.shortId}: expires ${expiresAt ? formatDate(expiresAt) : 'never'}`
    );
  }

  async cmdMonitor(chatId) {
    const list = this.proxy.connections.list();
    if (!list.length) {
      await this.sendPlain(chatId, 'No active viewers.');
      return;
    }
    const lines = list.map((c) => {
      const client = c.client || formatClient(c.userAgent);
      return [
        `${c.id}`,
        `  ${c.channelName}`,
        `  📱 ${client} · IP ${c.ip}`,
        `  viewer ${c.viewerId || '-'} · ${formatBytes(c.bytes)} · since ${formatDate(c.startedAt)}`,
      ].join('\n');
    });

    const keyboard = {
      inline_keyboard: list.slice(0, 10).map((c) => [
        {
          text: `Kick ${truncate(c.client || formatClient(c.userAgent), 12)} ${truncate(c.channelName, 14)}`,
          callback_data: `kick:${c.id}`,
        },
      ]),
    };

    await this.sendPlain(chatId, `Active viewers (${list.length}):\n\n${lines.join('\n\n')}`, {
      reply_markup: keyboard,
    });
  }

  async cmdKick(chatId, connId) {
    if (!connId) {
      await this.sendPlain(chatId, 'Usage: /kick <connectionId>');
      return;
    }
    const session = this.proxy.kick(connId);
    if (!session) {
      await this.sendPlain(chatId, `Connection not found: ${connId}`);
      return;
    }
    const client = session.client || formatClient(session.userAgent);
    await this.sendPlain(
      chatId,
      `👢 Kicked ${session.id}\n${session.channelName}\n📱 ${client} · ${session.ip}`
    );
  }

  async cmdHistory(chatId, args) {
    let token;
    let limit = 15;
    for (const a of args) {
      if (/^\d+$/.test(a) && Number(a) <= 100) limit = Number(a);
      else token = a;
    }
    if (token) {
      const link = this.store.getLink(token);
      if (link) token = link.token;
    }
    const events = this.store.readHistory({ token, limit });
    if (!events.length) {
      await this.sendPlain(chatId, 'No history yet.');
      return;
    }
    const lines = events.map((e) => {
      const client = e.client || formatClient(e.userAgent);
      const extra = e.bytes
        ? formatBytes(e.bytes)
        : e.reason || e.message || e.connectionId || '';
      const bits = [
        formatDate(e.ts),
        e.type,
        e.channelName || e.linkId || '',
        client && client !== 'Unknown' ? client : null,
        e.ip || null,
        extra || null,
      ].filter(Boolean);
      return bits.join(' · ');
    });
    await this.sendPlain(chatId, `History (last ${events.length}):\n\n${lines.join('\n')}`);
  }

  async cmdStats(chatId) {
    const s = buildStats(this.proxy, this.store, this.config);
    const top = (s.top || []).slice(0, 8).map(
      (l) =>
        `${l.shortId} ${truncate(l.label || l.channelName, 24)} · ${l.stats?.totalConnections || 0} hits · ${formatBytes(l.stats?.totalBytes || 0)}`
    );
    const text = [
      '*Stats*',
      `Links: ${s.links.total} (${s.links.active} active)`,
      `Connections: ${s.connections}`,
      `Traffic: ${s.traffic}`,
      `Live viewers: ${s.liveViewers}`,
      `Origin channels: ${s.origin?.activeChannels ?? 0} · upstream open: ${s.origin?.openUpstreamConnections ?? 0}`,
      '',
      '*Top links*',
      ...(top.length ? top : ['_none_']),
    ].join('\n');
    await this.send(chatId, text);
  }

  loadChannels() {
    try {
      this.store.ensureCatalogSeed(this.config.playlistPath);
    } catch {
      /* ignore */
    }
    return catalogToPlaylistShape(this.store.listChannels());
  }
}

function parseCreateArgs(args) {
  const opts = {};
  const queryParts = [];
  for (const a of args) {
    const m = a.match(/^(label|max|maxClients|expires|expire|note)=(.+)$/i);
    if (m) {
      const key = m[1].toLowerCase();
      if (key === 'maxclients') opts.max = m[2];
      else if (key === 'expire') opts.expires = m[2];
      else opts[key] = m[2];
    } else {
      queryParts.push(a);
    }
  }
  return { query: queryParts.join(' '), opts };
}

function escapeMd(s) {
  return String(s ?? '').replace(/([_*`\[\]])/g, '\\$1');
}

function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function splitMessage(text, max) {
  if (text.length <= max) return [text];
  const parts = [];
  let rest = text;
  while (rest.length > max) {
    let cut = rest.lastIndexOf('\n', max);
    if (cut < max * 0.5) cut = max;
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n/, '');
  }
  if (rest) parts.push(rest);
  return parts;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export function createTelegramBot(opts) {
  return new TelegramBot(opts);
}
