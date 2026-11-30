import { z } from 'zod';

/**
 * Discord 操作ツールの引数スキーマ定義。
 * MCP サーバー（tools.ts）と HTTP ツールサーバー（tool-server.ts）で共有し、仕様のズレを防ぐ。
 */
export const toolShapes = {
  reply: {
    chat_id: z.string().describe('Target Discord channel ID'),
    text: z.string().optional().describe('Message text to send (may be empty when sending only files or stickers)'),
    reply_to: z.string().optional().describe('Optional message ID to reply to'),
    files: z
      .array(z.string())
      .optional()
      .describe('Optional list of local file paths to attach (max 10 files, 25MB each)'),
    split: z
      .boolean()
      .optional()
      .describe('Split the text at blank lines into up to 3 messages, sent with short typing pauses'),
    stickers: z
      .array(z.string())
      .optional()
      .describe('Optional server sticker IDs to attach to the last message (max 3)'),
  },
  react: {
    chat_id: z.string().describe('Discord channel ID'),
    message_id: z.string().describe('Target message ID'),
    emoji: z.string().describe('Unicode emoji or custom emoji string'),
  },
  edit_message: {
    chat_id: z.string().describe('Discord channel ID'),
    message_id: z.string().describe('Bot message ID to edit'),
    text: z.string().describe('Replacement message text'),
  },
  download_attachment: {
    chat_id: z.string().describe('Discord channel ID'),
    message_id: z.string().describe('Message ID with attachments'),
  },
  fetch_messages: {
    channel: z.string().describe('Discord channel ID'),
    limit: z
      .number()
      .optional()
      .describe('Number of recent messages to fetch (default 20, max 100)'),
  },
  list_members: {
    channel: z.string().describe('Server Discord channel ID'),
    user_id: z.string().optional().describe('Optional Discord user ID to look up directly'),
    limit: z
      .number()
      .optional()
      .describe('Maximum number of members to list (default 100, max 1000)'),
  },
  list_emojis: {
    channel: z.string().describe('Server Discord channel ID'),
  },
  view_emoji: {
    emoji: z.string().describe('Custom emoji string <:name:id> or emoji ID'),
  },
  list_stickers: {
    channel: z.string().describe('Server Discord channel ID'),
  },
  view_sticker: {
    sticker: z.string().describe('Sticker ID'),
  },
  set_status: {
    text: z.string().describe('Status text (max 128 chars). Empty string clears it'),
    type: z
      .enum(['custom', 'playing', 'listening', 'watching', 'competing'])
      .optional()
      .describe('Activity type (default custom)'),
    status: z.enum(['online', 'idle', 'dnd']).optional().describe('Online status (default online)'),
  },
  set_state: {
    chat_id: z.string().describe('Discord channel ID where the instruction message was sent'),
    message_id: z.string().describe('Discord message ID instructing the state change'),
    key: z.string().describe('Top-level key name in 現在の状態.md'),
    value: z.string().describe('New state value (single line, max 200 chars)'),
  },
  add_person: {
    name: z.string().describe('Person name (max 50 chars)'),
    user_id: z.string().describe('Numeric Discord account ID or "不明"'),
    description: z.string().describe('Person description (max 400 chars)'),
  },
  note_person: {
    user_id: z.string().describe('Numeric Discord account ID'),
    note: z.string().describe('Note to append to description (single line, max 150 chars)'),
  },
  list_models: {},
  x_profile: {
    account: z.string().describe('X account ID (@name, name, or profile URL)'),
  },
  x_posts: {
    account: z.string().describe('X account ID (@name, name, or profile URL)'),
    limit: z.number().optional().describe('Number of recent posts (default 10, max 20)'),
  },
  list_topics: {},
  search_x: {
    query: z.string().describe('Search words (general terms only; max 100 chars)'),
    order: z.enum(['top', 'latest']).optional().describe('top = popular (default), latest = newest'),
    limit: z.number().optional().describe('Number of posts (default 10, max 20)'),
  },
  use_topic: {
    id: z.string().describe('Topic ID shown in the topic list'),
  },
  set_model: {
    chat_id: z.string().describe('Discord channel ID where the instruction message was sent'),
    message_id: z.string().describe('Discord message ID instructing the model change'),
    model: z.string().describe('Target model ID to switch to'),
  },
  write_journal: {
    text: z.string().describe('Journal entry body (1 to 6000 chars)'),
    date: z.string().optional().describe('Optional date in YYYY-MM-DD (JST, default: today)'),
  },
};
