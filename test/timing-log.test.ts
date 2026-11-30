import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installFileLog, logFilePath } from '../src/log-file.ts';
import { startToolServer } from '../src/tool-server.ts';

const dirs: string[] = [];
const originals = { log: console.log, warn: console.warn, error: console.error };
afterEach(() => {
  console.log = originals.log;
  console.warn = originals.warn;
  console.error = originals.error;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tempDir = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'timing-'));
  dirs.push(d);
  return d;
};

describe('installFileLog', () => {
  test('console.log の内容を日付ごとのファイルに追記する', () => {
    const dir = tempDir();
    console.log = () => {};
    console.error = () => {};
    installFileLog(dir);
    console.log('一行目', 1);
    console.error('二行目');
    expect(readFileSync(logFilePath(dir), 'utf8')).toBe('一行目 1\n二行目\n');
  });
});

describe('startToolServer onToolCall', () => {
  test('ツール 1 回ごとに名前・時間・成否を渡す', async () => {
    const calls: Array<{ name: string; ms: number; ok: boolean }> = [];
    const tools = {
      react: async () => 'reacted',
    } as unknown as Parameters<typeof startToolServer>[0]['tools'];
    const stateDir = tempDir();
    const server = startToolServer({
      tools,
      stateDir,
      workspace: stateDir,
      getConfig: () => ({ channels: {} }) as never,
      onToolCall: (name, ms, ok) => calls.push({ name, ms, ok }),
    });
    try {
      const info = JSON.parse(readFileSync(join(stateDir, 'tool-server.json'), 'utf8')) as { token: string };
      const res = await fetch(`http://127.0.0.1:${server.port}/tool/react`, {
        method: 'POST',
        headers: { authorization: `Bearer ${info.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ chat_id: '1', message_id: '2', emoji: 'x' }),
      });
      expect(((await res.json()) as { ok: boolean }).ok).toBe(true);
      expect(calls).toHaveLength(1);
      expect(calls[0]!.name).toBe('react');
      expect(calls[0]!.ok).toBe(true);
      expect(calls[0]!.ms).toBeGreaterThanOrEqual(0);
    } finally {
      server.stop();
    }
  });
});
