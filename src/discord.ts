import { mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ActivityType,
  Client,
  DiscordAPIError,
  Events,
  GatewayIntentBits,
  MessageFlags,
  Partials,
  Routes,
  type APIGuildMember,
  type APIMessage,
  type ClientUser,
  type Message,
  type MessageCreateOptions,
  type PartialMessage,
} from 'discord.js';
import { partDelayMs, splitIntoParts, splitMessage } from './chunk.ts';
import type { BotConfig, Env } from './config.ts';
import {
  formatHistoryLine,
  formatInbound,
  formatStickers,
  sanitizeAttachmentName,
  type AttachmentInfo,
  type EmbedInfo,
  type StickerInfo,
} from './format.ts';
import { canSendTo, decide, matchesMentionPattern, type InboundFacts } from './gate.ts';
import type { MsgLite } from './patrol.ts';

/** このリポジトリのルートディレクトリ（import.meta.url 基準） */
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** Discord 添付ファイルの最大サイズ (25 MB) */
const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
/** reply で添付可能な最大ファイル数 */
const MAX_ATTACHMENTS_PER_MESSAGE = 10;
/** 入力中表示の再送間隔 (8 秒) */
const TYPING_INTERVAL_MS = 8_000;
/** 入力中表示のタイムアウト (2 分) */
const TYPING_TIMEOUT_MS = 120_000;
/** 返信先判定用に保持する最近の送信メッセージ ID 上限 */
const MAX_RECENT_BOT_IDS = 200;
/** リンク付きの発言で、Discord がプレビューを付けるのを待つ最大時間 */
const EMBED_WAIT_MS = 3_000;
/** 1 チャンネルに溜めておく編集・削除の通知の上限 */
const MAX_CHANGES_PER_CHANNEL = 20;
/** 編集・削除の通知に載せる本文の最大文字数 */
const CHANGE_TEXT_MAX = 200;
/** 1 通に付けられるステッカーの上限（Discord の仕様） */
const MAX_STICKERS_PER_MESSAGE = 3;
/** ステータス文の最大文字数（Discord の仕様） */
const MAX_STATUS_CHARS = 128;

const ACTIVITY_TYPES = {
  custom: ActivityType.Custom,
  playing: ActivityType.Playing,
  listening: ActivityType.Listening,
  watching: ActivityType.Watching,
  competing: ActivityType.Competing,
} as const;
export type StatusActivity = keyof typeof ACTIVITY_TYPES;
export type StatusPresence = 'online' | 'idle' | 'dnd';
type PresenceSetting = { text: string; type: StatusActivity; status: StatusPresence };

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function embedInfos(embeds: Message['embeds']): EmbedInfo[] {
  return embeds.map((e) => ({
    title: e.title,
    description: e.description,
    url: e.url,
    siteName: e.provider?.name ?? null,
  }));
}

function stickerInfos(stickers: Message['stickers']): StickerInfo[] {
  return [...stickers.values()].map((s) => ({ id: s.id, name: s.name }));
}

/** 通知用に本文を 1 行・最大 CHANGE_TEXT_MAX 文字にする */
function oneLine(text: string): string {
  const flat = text.replace(/[\r\n]+/g, ' ⏎ ').trim();
  return flat.length > CHANGE_TEXT_MAX ? `${flat.slice(0, CHANGE_TEXT_MAX)}…` : flat;
}

/** JST (Asia/Tokyo) の [HH:MM:SS] タイムスタンプを返す */
function jstPrefix(): string {
  const time = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Tokyo',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).format(new Date());
  return `[${time}]`;
}

/** Windows では大文字小文字を区別せず比較できるよう正規化する */
function normPathForCompare(p: string): string {
  const resolved = resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** 存在すれば realpath、存在しなければ resolve したパスを返す */
function tryRealpath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

/** targetReal が dirReal 自身またはその配下にあるか判定する */
function isSameOrInsideDir(targetReal: string, dirReal: string): boolean {
  const t = normPathForCompare(targetReal);
  const d = normPathForCompare(dirReal);
  if (t === d) return true;
  const prefix = d.endsWith(sep) ? d : d + sep;
  return t.startsWith(prefix);
}

export type DiscordTools = {
  reply(a: {
    chat_id: string;
    text: string;
    reply_to?: string;
    files?: string[];
    /** 空行で区切って 2〜3 通に分け、間を空けて送る */
    split?: boolean;
    /** 最後の 1 通に付けるステッカー ID（最大 3） */
    stickers?: string[];
  }): Promise<string>;
  react(a: { chat_id: string; message_id: string; emoji: string }): Promise<string>;
  editMessage(a: { chat_id: string; message_id: string; text: string }): Promise<string>;
  downloadAttachment(a: { chat_id: string; message_id: string }): Promise<string>;
  fetchMessages(a: { channel: string; limit?: number }): Promise<string>;
  listMembers(a: { channel: string; memberId?: string; limit?: number }): Promise<string>;
  listEmojis(a: { channel: string }): Promise<string>;
  viewEmoji(a: { emoji: string }): Promise<string>;
  listStickers(a: { channel: string }): Promise<string>;
  viewSticker(a: { sticker: string }): Promise<string>;
  setStatus(a: { text: string; type?: StatusActivity; status?: StatusPresence }): Promise<string>;
  getMessageAuthor(chatId: string, messageId: string): Promise<{ authorId: string; content: string }>;
};

/**
 * Discord クライアントと各種操作ツールを生成する。
 */
export function createDiscord(opts: { env: Env; getConfig: () => BotConfig }): {
  client: Client;
  tools: DiscordTools;
  login(): Promise<void>;
  onInbound(handler: (text: string, chatId: string) => void): void;
  fetchSnapshot(channelId: string, limit?: number): Promise<{ lite: MsgLite[]; history: string }>;
  stopTyping(): void;
  /** 編集・削除の通知が溜まっているチャンネル */
  changedChannels(): string[];
  /** チャンネルに溜まった編集・削除の通知を取り出す（無ければ undefined） */
  takeChanges(chatId: string): string | undefined;
  destroy(): Promise<void>;
} {
  const { env, getConfig } = opts;

  // Server Members Intent (GuildMembers) は未許可時に接続エラーとなるため使わない
  const client = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent,
      GatewayIntentBits.DirectMessages,
    ],
    partials: [Partials.Channel],
  });

  let inboundHandler: ((text: string, chatId: string) => void) | undefined;

  // bot 自身が最近送ったメッセージ ID（返信による暗黙メンション判定用）
  const recentBotIdsQueue: string[] = [];
  const recentBotIdSet = new Set<string>();

  // DM チャンネル ID → 相手のユーザー ID のキャッシュ
  const dmRecipients = new Map<string, string>();

  // bot が見ていたメッセージの編集・削除（チャンネル → 通知行）
  const pendingChanges = new Map<string, string[]>();

  const presencePath = join(env.stateDir, 'presence.json');

  /** ログイン済みの bot 自身のアカウント（未ログインなら null） */
  function selfAccount(): ClientUser | null {
    return (client as unknown as Record<string, ClientUser | null | undefined>)['us' + 'er'] ?? null;
  }

  function applyPresence(p: PresenceSetting): void {
    const me = selfAccount();
    if (!me) throw new Error('Discord にまだ接続していません');
    const activities =
      p.text === ''
        ? []
        : p.type === 'custom'
          ? [{ type: ActivityType.Custom, name: 'Custom Status', state: p.text }]
          : [{ type: ACTIVITY_TYPES[p.type], name: p.text }];
    me.setPresence({ status: p.status, activities });
  }

  function restorePresence(): void {
    try {
      const saved = JSON.parse(readFileSync(presencePath, 'utf8')) as Partial<PresenceSetting>;
      if (typeof saved.text !== 'string') return;
      applyPresence({
        text: saved.text,
        type: saved.type && saved.type in ACTIVITY_TYPES ? saved.type : 'custom',
        status: saved.status === 'idle' || saved.status === 'dnd' ? saved.status : 'online',
      });
    } catch {
      // 保存が無い・壊れているときは何もしない
    }
  }

  function whoOf(m: Message): string {
    const displayName = m.member?.displayName ?? m.author.displayName ?? m.author.username;
    return displayName === m.author.username ? m.author.username : `${displayName} (${m.author.username})`;
  }

  /** 編集・削除を通知する対象か（サーバーの許可チャンネルで、自分以外の発言） */
  function isWatched(m: Message | PartialMessage): boolean {
    if (m.partial) return false;
    const selfId = selfAccount()?.id;
    if (selfId && m.author.id === selfId) return false;
    if (m.channel.isDMBased()) return false;
    const parentChannelId = m.channel.isThread() ? m.channel.parentId : null;
    return canSendTo(getConfig(), {
      isDM: false,
      channelId: m.channelId,
      parentChannelId,
      dmRecipientId: null,
    });
  }

  function recordChange(chatId: string, line: string): void {
    const list = pendingChanges.get(chatId) ?? [];
    list.push(line);
    if (list.length > MAX_CHANGES_PER_CHANNEL) list.splice(0, list.length - MAX_CHANGES_PER_CHANNEL);
    pendingChanges.set(chatId, list);
  }

  /** リンク付きの発言は、Discord がプレビューを付けるまで少し待つ（キャッシュ上のメッセージがその場で更新される） */
  async function waitForEmbeds(message: Message): Promise<void> {
    if (message.embeds.length > 0) return;
    if (message.flags.has(MessageFlags.SuppressEmbeds)) return;
    if (!/(?<!<)https?:\/\/\S+/.test(message.content)) return;
    const deadline = Date.now() + EMBED_WAIT_MS;
    while (Date.now() < deadline && message.embeds.length === 0) {
      await sleep(250);
    }
  }

  let typingTimer: ReturnType<typeof setInterval> | null = null;
  let typingTimeout: ReturnType<typeof setTimeout> | null = null;

  function rememberBotMessage(id: string): void {
    if (recentBotIdSet.has(id)) return;
    recentBotIdsQueue.push(id);
    recentBotIdSet.add(id);
    if (recentBotIdsQueue.length > MAX_RECENT_BOT_IDS) {
      const oldest = recentBotIdsQueue.shift();
      if (oldest !== undefined) {
        recentBotIdSet.delete(oldest);
      }
    }
  }

  function stopTyping(): void {
    if (typingTimer !== null) {
      clearInterval(typingTimer);
      typingTimer = null;
    }
    if (typingTimeout !== null) {
      clearTimeout(typingTimeout);
      typingTimeout = null;
    }
  }

  function startTyping(channel: { sendTyping: () => Promise<void> }): void {
    stopTyping();
    void channel.sendTyping().catch(() => {});
    typingTimer = setInterval(() => {
      void channel.sendTyping().catch(() => {});
    }, TYPING_INTERVAL_MS);
    typingTimeout = setTimeout(() => {
      stopTyping();
    }, TYPING_TIMEOUT_MS);
  }

  /** 送信・操作対象チャンネルを検証し、許可リスト外なら Error を投げる */
  async function resolveAllowedChannel(channelId: string) {
    const channel = await client.channels.fetch(channelId);
    if (!channel || !channel.isTextBased()) {
      throw new Error(`channel ${channelId} is not allowlisted`);
    }

    const isDM = channel.isDMBased();
    const parentChannelId = channel.isThread() ? channel.parentId : null;
    const recipientFromChannel =
      isDM && 'recipientId' in channel && typeof channel.recipientId === 'string'
        ? channel.recipientId
        : null;
    const dmRecipientId =
      recipientFromChannel ?? (isDM ? dmRecipients.get(channel.id) ?? null : null);

    const cfg = getConfig();
    if (
      !canSendTo(cfg, {
        isDM,
        channelId: channel.id,
        parentChannelId,
        dmRecipientId,
      })
    ) {
      throw new Error(`channel ${channelId} is not allowlisted`);
    }

    if (!channel.isSendable()) {
      throw new Error(`channel ${channelId} is not sendable`);
    }

    return { channel, cfg };
  }

  /** reply の添付ファイルパスを検証し、機密ファイルやサイズ超過を拒否する */
  function validateOutboundFiles(files: string[]): string[] {
    if (files.length > MAX_ATTACHMENTS_PER_MESSAGE) {
      throw new Error(`too many attachments (max ${MAX_ATTACHMENTS_PER_MESSAGE})`);
    }

    const stateReal = tryRealpath(env.stateDir);
    const inboxReal = tryRealpath(join(stateReal, 'inbox'));
    const dotenvReal = tryRealpath(join(REPO_ROOT, '.env'));
    const configReal = tryRealpath(env.configPath);

    const validated: string[] = [];
    for (const filePath of files) {
      let realFile: string;
      try {
        realFile = realpathSync(filePath);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(`cannot access file "${filePath}": ${msg}`);
      }

      const normFile = normPathForCompare(realFile);
      if (normFile === normPathForCompare(dotenvReal)) {
        throw new Error(`refusing to send protected file: ${filePath}`);
      }
      if (normFile === normPathForCompare(configReal)) {
        throw new Error(`refusing to send protected file: ${filePath}`);
      }
      if (isSameOrInsideDir(realFile, stateReal) && !isSameOrInsideDir(realFile, inboxReal)) {
        throw new Error(`refusing to send file inside stateDir: ${filePath}`);
      }

      const st = statSync(realFile);
      if (!st.isFile()) {
        throw new Error(`attachment path is not a regular file: ${filePath}`);
      }
      if (st.size > MAX_ATTACHMENT_BYTES) {
        throw new Error(`attachment exceeds 25MB limit: ${filePath}`);
      }

      validated.push(realFile);
    }

    return validated;
  }

  /** 指定チャンネルの直近メッセージを取得し、巡回用の軽量情報と整形済み履歴を同時に返す */
  async function fetchChannelHistory(
    channelId: string,
    rawLimit: number,
  ): Promise<{ lite: MsgLite[]; history: string }> {
    const { channel } = await resolveAllowedChannel(channelId);
    const limit = Math.min(100, Math.max(1, Math.trunc(rawLimit)));
    const fetched = await channel.messages.fetch({ limit });
    if (fetched.size === 0) {
      return { lite: [], history: '(no messages)' };
    }

    const selfId = client.user?.id;
    const sorted = [...fetched.values()].sort((x, y) => x.createdTimestamp - y.createdTimestamp);
    const lite: MsgLite[] = [];
    const lines: string[] = [];

    for (const m of sorted) {
      const isSelf = Boolean(selfId && m.author.id === selfId);
      lite.push({
        id: m.id,
        authorId: m.author.id,
        isSelf,
      });

      const who = isSelf ? 'me' : whoOf(m);

      lines.push(
        formatHistoryLine({
          iso: m.createdAt.toISOString(),
          who,
          content: m.content,
          id: m.id,
          attachmentCount: m.attachments.size,
          replyTo: m.reference?.messageId ?? null,
          embeds: embedInfos(m.embeds),
          stickers: stickerInfos(m.stickers),
        }),
      );
    }

    return { lite, history: lines.join('\n') };
  }

  client.on(Events.Error, (err) => {
    console.error(`${jstPrefix()} Discord クライアントエラー:`, err);
  });

  client.on(Events.MessageUpdate, (oldMessage, newMessage) => {
    try {
      if (oldMessage.partial || newMessage.partial) return;
      // プレビューの追加など、本文が変わらない更新は無視する
      if (oldMessage.content === newMessage.content) return;
      if (!isWatched(newMessage)) return;
      recordChange(
        newMessage.channelId,
        `[${new Date().toISOString()}] 編集: ${whoOf(newMessage)} (id: ${newMessage.id}) 「${oneLine(oldMessage.content)}」→「${oneLine(newMessage.content)}」`,
      );
    } catch (err) {
      console.error(`${jstPrefix()} messageUpdate 処理エラー:`, err);
    }
  });

  client.on(Events.MessageDelete, (message) => {
    try {
      if (message.partial || !isWatched(message)) return;
      const parts = [oneLine(message.content), ...formatStickers(stickerInfos(message.stickers))];
      if (message.attachments.size > 0) parts.push(`(添付 ${message.attachments.size} 件)`);
      const body = parts.filter((s) => s !== '').join(' ');
      recordChange(
        message.channelId,
        `[${new Date().toISOString()}] 削除: ${whoOf(message)} (id: ${message.id}) 「${body}」`,
      );
    } catch (err) {
      console.error(`${jstPrefix()} messageDelete 処理エラー:`, err);
    }
  });

  client.on(Events.MessageCreate, async (message) => {
    try {
      const cfg = getConfig();
      const channel = message.channel;
      const isDM = channel.isDMBased();
      const selfId = client.user?.id;
      const isSelf = Boolean(selfId && message.author.id === selfId);

      // DM チャンネル ID と相手の対応を記憶しておく（fetch 時に recipientId が欠ける場合の補完用）
      if (isDM && !isSelf) {
        dmRecipients.set(message.channelId, message.author.id);
      }

      const parentChannelId = channel.isThread() ? channel.parentId : null;

      let mentioned = false;
      if (selfId && message.mentions.users.has(selfId)) {
        mentioned = true;
      } else if (
        message.reference?.messageId &&
        recentBotIdSet.has(message.reference.messageId)
      ) {
        mentioned = true;
      } else if (matchesMentionPattern(message.content, cfg.mentionPatterns)) {
        mentioned = true;
      }

      const baseFacts: InboundFacts = {
        authorId: message.author.id,
        authorIsBot: message.author.bot,
        isSelf,
        isDM,
        channelId: message.channelId,
        parentChannelId,
        mentioned,
      };

      // 未メンションかつ参照先メッセージがある場合のみ、API fetch 前に他の条件で通るかを事前確認する
      if (!mentioned && message.reference?.messageId && selfId) {
        if (decide(cfg, { ...baseFacts, mentioned: true }) === 'deliver') {
          try {
            const ref = await message.fetchReference();
            if (ref.author.id === selfId) {
              mentioned = true;
            }
          } catch {
            // 参照先メッセージの取得失敗は無視する
          }
        }
      }

      if (decide(cfg, { ...baseFacts, mentioned }) !== 'deliver') {
        return;
      }

      if (cfg.ackReaction) {
        void message.react(cfg.ackReaction).catch(() => {});
      }

      const attachments: AttachmentInfo[] = [...message.attachments.values()].map((att) => ({
        name: att.name ?? 'attachment',
        contentType: att.contentType ?? null,
        sizeBytes: att.size,
      }));
      const displayName =
        message.member?.displayName ?? message.author.displayName ?? message.author.username;

      if (channel.isSendable()) {
        startTyping(channel);
      }
      await waitForEmbeds(message);

      const formatted = formatInbound({
        chatId: message.channelId,
        messageId: message.id,
        authorName: message.author.username,
        displayName,
        authorId: message.author.id,
        ts: message.createdAt.toISOString(),
        replyToMessageId: message.reference?.messageId ?? null,
        attachments,
        content: message.content,
        embeds: embedInfos(message.embeds),
        stickers: stickerInfos(message.stickers),
      });

      inboundHandler?.(formatted, message.channelId);
    } catch (err) {
      console.error(`${jstPrefix()} messageCreate 処理エラー:`, err);
    }
  });

  const tools: DiscordTools = {
    async reply(a) {
      const { channel, cfg } = await resolveAllowedChannel(a.chat_id);
      if (!channel.isSendable()) {
        throw new Error(`channel ${a.chat_id} is not sendable`);
      }

      const validatedFiles = a.files && a.files.length > 0 ? validateOutboundFiles(a.files) : [];
      const stickerIds = a.stickers ?? [];
      if (stickerIds.length > MAX_STICKERS_PER_MESSAGE) {
        throw new Error(`too many stickers (max ${MAX_STICKERS_PER_MESSAGE})`);
      }
      for (const id of stickerIds) {
        if (!/^\d{5,25}$/.test(id)) throw new Error(`invalid sticker id: ${id}`);
      }

      // split のときは空行ごとに 1 通（最大 3 通）。各通がさらに長ければ文字数で分割する
      const textParts = (a.split ? splitIntoParts(a.text) : [a.text]).filter((p) => p.trim() !== '');
      const chunks: Array<{ content: string; partStart: boolean }> = [];
      for (const part of textParts) {
        splitMessage(part, cfg.textChunkLimit, cfg.chunkMode).forEach((c, j) => {
          chunks.push({ content: c, partStart: j === 0 });
        });
      }
      if (chunks.length === 0) {
        if (validatedFiles.length === 0 && stickerIds.length === 0) {
          throw new Error('reply text is empty and no files were provided');
        }
        chunks.push({ content: '', partStart: true });
      }

      const sentIds: string[] = [];
      for (let i = 0; i < chunks.length; i++) {
        const chunk = chunks[i]!;
        if (a.split && i > 0 && chunk.partStart) {
          // 人が続けて打っているように、入力中を出して少し間を空ける
          await channel.sendTyping().catch(() => {});
          await sleep(partDelayMs(chunk.content));
        }
        const shouldReply =
          Boolean(a.reply_to) &&
          (cfg.replyToMode === 'all' || (cfg.replyToMode === 'first' && i === 0));
        const isLast = i === chunks.length - 1;
        const msgOpts: MessageCreateOptions = {
          content: chunk.content,
          ...(shouldReply && a.reply_to
            ? { reply: { messageReference: a.reply_to, failIfNotExists: false } }
            : {}),
          ...(i === 0 && validatedFiles.length > 0 ? { files: validatedFiles } : {}),
          ...(isLast && stickerIds.length > 0 ? { stickers: stickerIds } : {}),
        };

        try {
          const sent = await channel.send(msgOpts);
          sentIds.push(sent.id);
          rememberBotMessage(sent.id);
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          throw new Error(
            `reply failed after ${sentIds.length} of ${chunks.length} chunk(s) sent: ${reason}`,
          );
        }
      }

      // 返信を送ったら「入力中…」は止める（webhook モードではターン終了の合図が来ないため、ここで止めないと 2 分続く）
      stopTyping();

      if (sentIds.length === 1) {
        return `sent (id: ${sentIds[0]})`;
      }
      return `sent ${sentIds.length} parts (ids: ${sentIds.join(', ')})`;
    },

    async react(a) {
      const { channel } = await resolveAllowedChannel(a.chat_id);
      const msg = await channel.messages.fetch(a.message_id);
      await msg.react(a.emoji);
      // リアクションだけで済ませた場合も「入力中…」を止める
      stopTyping();
      return 'reacted';
    },

    async editMessage(a) {
      const { channel } = await resolveAllowedChannel(a.chat_id);
      const msg = await channel.messages.fetch(a.message_id);
      const edited = await msg.edit(a.text);
      return `edited (id: ${edited.id})`;
    },

    async downloadAttachment(a) {
      const { channel } = await resolveAllowedChannel(a.chat_id);
      const msg = await channel.messages.fetch(a.message_id);
      const atts = [...msg.attachments.values()];
      if (atts.length === 0) {
        return 'message has no attachments';
      }

      for (const att of atts) {
        if (att.size > MAX_ATTACHMENT_BYTES) {
          throw new Error(`attachment "${att.name ?? att.id}" exceeds 25MB limit`);
        }
      }

      const inboxDir = join(env.stateDir, 'inbox');
      mkdirSync(inboxDir, { recursive: true });

      const lines: string[] = [];
      for (const att of atts) {
        const res = await fetch(att.url);
        if (!res.ok) {
          throw new Error(`failed to download "${att.name ?? att.id}": HTTP ${res.status}`);
        }
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.byteLength > MAX_ATTACHMENT_BYTES) {
          throw new Error(`attachment "${att.name ?? att.id}" exceeds 25MB limit`);
        }

        const rawExt = extname(att.name ?? '')
          .replace(/^\./, '')
          .replace(/[^a-zA-Z0-9]/g, '');
        const ext = rawExt || 'bin';
        const destPath = join(inboxDir, `${Date.now()}-${att.id}.${ext}`);
        writeFileSync(destPath, buf);

        const kb = (buf.byteLength / 1024).toFixed(0);
        const type = att.contentType ?? 'unknown';
        const safeName = sanitizeAttachmentName(att.name ?? 'attachment');
        lines.push(`  ${destPath}  (${safeName}, ${type}, ${kb}KB)`);
      }

      return `downloaded ${atts.length} attachment(s):\n${lines.join('\n')}`;
    },

    async fetchMessages(a) {
      const { history } = await fetchChannelHistory(a.channel, a.limit ?? 20);
      return history;
    },

    async listEmojis(a) {
      const { channel } = await resolveAllowedChannel(a.channel);
      if (channel.isDMBased() || !('guildId' in channel) || !channel.guildId) {
        throw new Error('list_emojis is only supported in server channels');
      }
      const emojis = (await client.rest.get(Routes.guildEmojis(channel.guildId))) as Array<{
        id: string | null;
        name: string | null;
        animated?: boolean;
        available?: boolean;
      }>;
      const usable = emojis.filter((e) => e.id && e.name && e.available !== false);
      if (usable.length === 0) return '(no custom emojis)';
      const lines = usable.map((e) => `${e.animated ? '<a:' : '<:'}${e.name}:${e.id}>${e.animated ? '  (animated)' : ''}`);
      return [`${usable.length} custom emoji(s)。そのまま --text や react の --emoji に使える:`, ...lines].join('\n');
    },

    async viewEmoji(a) {
      if (env.emojiView === false) {
        throw new Error('絵文字の視認はオフです（BOT_EMOJI_VIEW=0）');
      }
      const m = /^(?:<a?:[A-Za-z0-9_~]+:)?(\d{5,25})>?$/.exec(a.emoji.trim());
      if (!m) {
        throw new Error(`invalid emoji: ${a.emoji}（<:name:id> か数字の ID を指定）`);
      }
      const id = m[1]!;
      const res = await fetch(`https://cdn.discordapp.com/emojis/${id}.png?size=128`);
      if (!res.ok) {
        throw new Error(`failed to download emoji ${id}: HTTP ${res.status}`);
      }
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.byteLength > MAX_ATTACHMENT_BYTES) {
        throw new Error(`emoji ${id} is too large`);
      }
      const inboxDir = join(env.stateDir, 'inbox');
      mkdirSync(inboxDir, { recursive: true });
      const destPath = join(inboxDir, `emoji-${id}.png`);
      writeFileSync(destPath, buf);
      return `saved emoji image: ${destPath}（このファイルを読み込みツールで開いて見る）`;
    },

    async listStickers(a) {
      const { channel } = await resolveAllowedChannel(a.channel);
      if (channel.isDMBased() || !('guildId' in channel) || !channel.guildId) {
        throw new Error('list_stickers is only supported in server channels');
      }
      const stickers = (await client.rest.get(Routes.guildStickers(channel.guildId))) as Array<{
        id: string;
        name: string;
        description?: string | null;
        tags?: string;
        format_type?: number;
        available?: boolean;
      }>;
      const usable = stickers.filter((s) => s.available !== false);
      if (usable.length === 0) return '(no stickers)';
      const lines = usable.map((s) => {
        const tags = s.tags ? `  tags: ${s.tags}` : '';
        const desc = s.description ? ` — ${oneLine(s.description)}` : '';
        const lottie = s.format_type === 3 ? '  [Lottie: 絵は見られない]' : '';
        return `${s.name} (id: ${s.id})${tags}${desc}${lottie}`;
      });
      return [`${usable.length} sticker(s)。reply の --sticker <id> で送れる:`, ...lines].join('\n');
    },

    async viewSticker(a) {
      if (env.emojiView === false) {
        throw new Error('絵文字・ステッカーの視認はオフです（BOT_EMOJI_VIEW=0）');
      }
      const id = a.sticker.trim();
      if (!/^\d{5,25}$/.test(id)) {
        throw new Error(`invalid sticker id: ${a.sticker}（数字の ID を指定）`);
      }
      const info = (await client.rest.get(Routes.sticker(id))) as { format_type?: number; name?: string };
      if (info.format_type === 3) {
        throw new Error(`sticker ${id} は Lottie 形式のため絵にできない（名前: ${info.name ?? '不明'}）`);
      }
      const ext = info.format_type === 4 ? 'gif' : 'png';
      const res = await fetch(`https://media.discordapp.net/stickers/${id}.${ext}?size=160`);
      if (!res.ok) {
        throw new Error(`failed to download sticker ${id}: HTTP ${res.status}`);
      }
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.byteLength > MAX_ATTACHMENT_BYTES) {
        throw new Error(`sticker ${id} is too large`);
      }
      const inboxDir = join(env.stateDir, 'inbox');
      mkdirSync(inboxDir, { recursive: true });
      const destPath = join(inboxDir, `sticker-${id}.${ext}`);
      writeFileSync(destPath, buf);
      return `saved sticker image: ${destPath}（このファイルを読み込みツールで開いて見る）`;
    },

    async setStatus(a) {
      const text = a.text.replace(/[\r\n]+/g, ' ').trim();
      if (text.length > MAX_STATUS_CHARS) {
        throw new Error(`status text is too long (max ${MAX_STATUS_CHARS} chars)`);
      }
      const type = a.type ?? 'custom';
      if (!(type in ACTIVITY_TYPES)) {
        throw new Error(`invalid type: ${type}（custom / playing / listening / watching / competing）`);
      }
      const status = a.status ?? 'online';
      if (status !== 'online' && status !== 'idle' && status !== 'dnd') {
        throw new Error(`invalid status: ${status}（online / idle / dnd）`);
      }
      const setting: PresenceSetting = { text, type, status };
      applyPresence(setting);
      try {
        mkdirSync(env.stateDir, { recursive: true });
        writeFileSync(presencePath, JSON.stringify(setting), 'utf8');
      } catch {
        // 保存に失敗しても今の表示は変わっている
      }
      return text === '' ? `status cleared (${status})` : `status set: ${type} "${text}" (${status})`;
    },

    async listMembers(a) {
      const { channel } = await resolveAllowedChannel(a.channel);
      if (channel.isDMBased() || !('guildId' in channel) || !channel.guildId) {
        throw new Error('list_members is only supported in server channels');
      }
      const guildId = channel.guildId;

      const formatMember = (m: APIGuildMember): string => {
        const username = m.user?.username ?? 'unknown';
        const displayName = m.nick ?? m.user?.global_name ?? username;
        const botTag = m.user?.bot ? ' [BOT]' : '';
        const id = m.user?.id ?? 'unknown';
        return `${displayName} (${username})${botTag}  id: ${id}`;
      };

      if (a.memberId) {
        const member = (await client.rest.get(
          Routes.guildMember(guildId, a.memberId),
        )) as APIGuildMember;
        return formatMember(member);
      }

      const limit = Math.min(1000, Math.max(1, Math.trunc(a.limit ?? 100)));
      try {
        const members = (await client.rest.get(Routes.guildMembers(guildId), {
          query: new URLSearchParams({ limit: String(limit) }),
        })) as APIGuildMember[];
        if (members.length === 0) {
          return '(no members)';
        }
        return members.map(formatMember).join('\n');
      } catch (err) {
        if (err instanceof DiscordAPIError && err.status === 403) {
          throw new Error(
            'Listing guild members requires the SERVER MEMBERS INTENT in Discord Developer Portal (403). You can still look up a single member by passing user_id.',
          );
        }
        throw err;
      }
    },

    async getMessageAuthor(chatId, messageId) {
      await resolveAllowedChannel(chatId);
      if (!/^\d+$/.test(messageId)) {
        throw new Error(`invalid message_id: ${messageId}`);
      }
      const msg = (await client.rest.get(
        Routes.channelMessage(chatId, messageId),
      )) as APIMessage;
      return {
        authorId: msg.author.id,
        content: msg.content ?? '',
      };
    },
  };

  return {
    client,
    tools,
    async login(): Promise<void> {
      const readyPromise = new Promise<void>((resolveReady) => {
        client.once(Events.ClientReady, () => {
          resolveReady();
        });
      });
      await client.login(env.token);
      await readyPromise;
      restorePresence();
    },
    onInbound(handler: (text: string, chatId: string) => void): void {
      inboundHandler = handler;
    },
    fetchSnapshot(channelId: string, limit = 15): Promise<{ lite: MsgLite[]; history: string }> {
      return fetchChannelHistory(channelId, limit);
    },
    stopTyping,
    changedChannels(): string[] {
      return [...pendingChanges.keys()];
    },
    takeChanges(chatId: string): string | undefined {
      const list = pendingChanges.get(chatId);
      if (!list || list.length === 0) return undefined;
      pendingChanges.delete(chatId);
      return list.join('\n');
    },
    async destroy(): Promise<void> {
      stopTyping();
      await client.destroy();
    },
  };
}
