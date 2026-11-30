import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { formatAcpPrompt, formatWarmupPrompt } from '../src/acp-brain.ts';
import { partDelayMs, splitIntoParts } from '../src/chunk.ts';
import type { DiscordTools } from '../src/discord.ts';
import { formatEmbed, formatHistoryLine, formatInbound } from '../src/format.ts';
import { readRecentJournals } from '../src/journal.ts';
import { handleToolRequest } from '../src/tool-server.ts';
import { parseToolArgs } from '../scripts/tool.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('リンクのプレビューとステッカーの表示', () => {
  test('受信メッセージの本文の後ろに付く', () => {
    const text = formatInbound({
      chatId: '1',
      messageId: '2',
      authorName: 'a',
      displayName: 'A',
      authorId: '3',
      ts: '2026-11-30T00:00:00.000Z',
      attachments: [],
      content: 'これ見て https://example.com/x',
      embeds: [{ title: '記事の題', description: '説明文', url: 'https://example.com/x', siteName: 'Example' }],
      stickers: [{ id: '444', name: 'ねこ' }],
    });
    expect(text).toContain('これ見て https://example.com/x\n[ステッカー: ねこ (id: 444)]\n[リンク: Example「記事の題」 — 説明文 (https://example.com/x)]');
  });

  test('ステッカーだけの発言も本文になる', () => {
    const text = formatInbound({
      chatId: '1',
      messageId: '2',
      authorName: 'a',
      displayName: 'A',
      authorId: '3',
      ts: 't',
      attachments: [],
      content: '',
      stickers: [{ id: '444', name: 'ねこ' }],
    });
    expect(text).toContain('>\n[ステッカー: ねこ (id: 444)]\n</channel>');
  });

  test('履歴の 1 行にも付き、中身のない埋め込みは省く', () => {
    const line = formatHistoryLine({
      iso: 'T',
      who: 'a',
      content: 'url',
      id: '9',
      attachmentCount: 0,
      embeds: [{ title: null, description: null, url: 'https://x' }, { title: '題', url: null }],
      stickers: [{ id: '5', name: 's' }],
    });
    expect(line).toBe('[T] a: url [ステッカー: s (id: 5)] [リンク: 「題」]  (id: 9)');
    expect(formatEmbed({ title: '', description: '' })).toBeUndefined();
  });
});

describe('分割送信', () => {
  test('空行で分け、4 つ目以降は最後の 1 通にまとめる', () => {
    expect(splitIntoParts('a\n\nb')).toEqual(['a', 'b']);
    expect(splitIntoParts('a\n \n\nb\n\nc\n\nd')).toEqual(['a', 'b', 'c\n\nd']);
    expect(splitIntoParts('一行目\n二行目')).toEqual(['一行目\n二行目']);
    expect(splitIntoParts('\n\n')).toEqual([]);
  });
  test('間は 0.8〜3 秒', () => {
    expect(partDelayMs('短')).toBe(800);
    expect(partDelayMs('あ'.repeat(30))).toBe(1400);
    expect(partDelayMs('あ'.repeat(500))).toBe(3000);
  });
});

describe('直近の日誌', () => {
  test('今日までの新しい 3 日分を古い順に返す', () => {
    const ws = mkdtempSync(join(tmpdir(), 'journal-'));
    dirs.push(ws);
    const dir = join(ws, 'Context', '日誌');
    mkdirSync(dir, { recursive: true });
    for (const d of ['2026-11-25', '2026-11-26', '2026-11-28', '2026-11-29', '2026-12-01']) {
      writeFileSync(join(dir, `${d}.md`), `# 日誌 ${d}\n`, 'utf8');
    }
    writeFileSync(join(dir, 'memo.txt'), 'x', 'utf8');
    const text = readRecentJournals(ws, 3, new Date('2026-11-30T03:00:00Z'))!;
    expect(text.match(/^--- (\S+) ---$/gm)).toEqual(['--- 2026-11-26 ---', '--- 2026-11-28 ---', '--- 2026-11-29 ---']);
    expect(text).not.toContain('2026-12-01');
  });
  test('日誌が無ければ undefined', () => {
    const ws = mkdtempSync(join(tmpdir(), 'journal-'));
    dirs.push(ws);
    expect(readRecentJournals(ws)).toBeUndefined();
  });
  test('準備ターンと、準備に失敗したときの最初の件に添える', () => {
    expect(formatWarmupPrompt('I.md', 'S', '--- 2026-11-29 ---\nメモ')).toContain('=== 直近の日誌');
    const item = { kind: 'patrol' as const, channels: [{ chatId: '1', history: 'h' }] };
    expect(formatAcpPrompt(item, 'I.md', true, 'S', 'メモ')).toContain('直近の日誌');
    expect(formatAcpPrompt(item, 'I.md', false, 'S', 'メモ')).not.toContain('直近の日誌');
  });
});

describe('tool.ts の引数', () => {
  test('--sticker は配列、--split は真偽値', () => {
    expect(parseToolArgs(['reply', '--chat_id', '1', '--text', '', '--sticker', '11', '--sticker', '22', '--split', '1'])).toEqual({
      name: 'reply',
      args: { chat_id: '1', text: '', stickers: ['11', '22'], split: true },
    });
    expect(() => parseToolArgs(['reply', '--split', 'yes'])).toThrow();
  });
});

describe('ツールサーバー', () => {
  const token = 't0k3n';
  const call = (tools: Partial<DiscordTools>, name: string, body: unknown) =>
    handleToolRequest(
      new Request(`http://127.0.0.1/tool/${name}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
      }),
      { tools: tools as DiscordTools, token },
    );

  test('reply は本文なしでもステッカーだけで呼べる', async () => {
    let got: unknown;
    const res = await call({ reply: async (a) => ((got = a), 'sent') }, 'reply', { chat_id: '1', stickers: ['11'] });
    expect(res.status).toBe(200);
    expect(got).toEqual({ chat_id: '1', stickers: ['11'], text: '' });
  });

  test('set_status は種類を検証する', async () => {
    const ok = await call({ setStatus: async () => 'status set' }, 'set_status', { text: '作業中', type: 'playing' });
    expect(ok.status).toBe(200);
    const bad = await call({ setStatus: async () => 'status set' }, 'set_status', { text: 'x', type: 'sleeping' });
    expect(bad.status).toBe(400);
  });
});
