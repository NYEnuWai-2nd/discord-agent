/** 添付ファイルのメタ情報 */
export type AttachmentInfo = {
  name: string;
  contentType: string | null;
  sizeBytes: number;
};

/** リンクのプレビュー（Discord が付ける埋め込み）の要約 */
export type EmbedInfo = {
  title?: string | null;
  description?: string | null;
  url?: string | null;
  siteName?: string | null;
};

/** ステッカーの要約 */
export type StickerInfo = {
  id: string;
  name: string;
};

const EMBED_TITLE_MAX = 100;
const EMBED_DESC_MAX = 150;

function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/**
 * 埋め込み 1 件を 1 行の要約にする（中身が無ければ undefined）。
 * 例: `[リンク: YouTube「曲名」 — 説明… (https://...)]`
 */
export function formatEmbed(e: EmbedInfo): string | undefined {
  const title = e.title ? clip(e.title, EMBED_TITLE_MAX) : '';
  const desc = e.description ? clip(e.description, EMBED_DESC_MAX) : '';
  if (!title && !desc) return undefined;
  const site = e.siteName ? `${clip(e.siteName, 40)}` : '';
  const head = title ? `${site}「${title}」` : site;
  const body = [head, desc].filter((s) => s).join(' — ');
  const url = e.url ? ` (${e.url})` : '';
  return `[リンク: ${body}${url}]`;
}

/** 埋め込みの要約を並べる（無ければ空配列） */
export function formatEmbeds(embeds: EmbedInfo[] | undefined): string[] {
  return (embeds ?? []).map(formatEmbed).filter((s): s is string => s !== undefined);
}

/** ステッカーを `[ステッカー: 名前 (id: 1)]` の形にする */
export function formatStickers(stickers: StickerInfo[] | undefined): string[] {
  return (stickers ?? []).map((s) => `[ステッカー: ${clip(s.name, 60)} (id: ${s.id})]`);
}

/** 受信メッセージのメタ情報 */
export type InboundMeta = {
  chatId: string;
  messageId: string;
  authorName: string;
  displayName: string;
  authorId: string;
  ts: string;
  replyToMessageId?: string | null;
  attachments: AttachmentInfo[];
  content: string;
  embeds?: EmbedInfo[];
  stickers?: StickerInfo[];
};

/** 履歴行のメタ情報 */
export type HistoryLine = {
  iso: string;
  who: string;
  content: string;
  id: string;
  attachmentCount: number;
  replyTo?: string | null;
  embeds?: EmbedInfo[];
  stickers?: StickerInfo[];
};

/**
 * 添付ファイル名に含まれる区切り文字・制御文字を `_` に置き換える。
 */
export function sanitizeAttachmentName(name: string): string {
  return name.replace(/[\[\]\r\n;"<>]/g, '_');
}

/**
 * XML/チャンネルタグ属性値を安全化する。
 * 連続する改行を半角スペース 1 つに、`"` を `'` に置き換える。
 */
export function escapeAttr(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').replace(/"/g, "'");
}

/**
 * Discord 受信メッセージを `<channel source="plugin:discord:discord" ...>` 形式に整形する。
 */
export function formatInbound(m: InboundMeta): string {
  const attrs: string[] = [
    `source="plugin:discord:discord"`,
    `chat_id="${escapeAttr(m.chatId)}"`,
    `message_id="${escapeAttr(m.messageId)}"`,
    `user="${escapeAttr(m.authorName)}"`,
    `display_name="${escapeAttr(m.displayName)}"`,
    `user_id="${escapeAttr(m.authorId)}"`,
    `ts="${escapeAttr(m.ts)}"`,
  ];

  if (m.replyToMessageId) {
    attrs.push(`reply_to_message_id="${escapeAttr(m.replyToMessageId)}"`);
  }

  if (m.attachments.length > 0) {
    const list = m.attachments
      .map((att) => {
        const kb = (att.sizeBytes / 1024).toFixed(0);
        const type = att.contentType ?? 'unknown';
        return `${sanitizeAttachmentName(att.name)} (${type}, ${kb}KB)`;
      })
      .join('; ');
    attrs.push(`attachment_count="${escapeAttr(String(m.attachments.length))}"`);
    attrs.push(`attachments="${escapeAttr(list)}"`);
  }

  const extras = [...formatStickers(m.stickers), ...formatEmbeds(m.embeds)];
  const mainBody = m.content !== '' ? m.content : m.attachments.length > 0 ? '(attachment)' : '';
  const rawBody = [mainBody, ...extras].filter((s) => s !== '').join('\n');
  // 本文内の <channel / </channel によるタグ偽造を防止する
  const body = rawBody.replace(/<(\/?channel)/gi, '\u2039$1');

  return `<channel ${attrs.join(' ')}>\n${body}\n</channel>`;
}

/**
 * fetch_messages 用の 1 行履歴文字列を整形する。
 */
export function formatHistoryLine(h: HistoryLine): string {
  const extras = [...formatStickers(h.stickers), ...formatEmbeds(h.embeds)];
  const text = [h.content, ...extras].filter((s) => s !== '').join(' ').replace(/[\r\n]+/g, ' ⏎ ');
  const att = h.attachmentCount >= 1 ? ` +${h.attachmentCount}att` : '';
  const re = h.replyTo ? ` re:${h.replyTo}` : '';
  return `[${h.iso}] ${h.who}: ${text}  (id: ${h.id}${att}${re})`;
}
