import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { format } from 'node:util';

/** JST の日付（YYYY-MM-DD） */
function jstDate(now: Date): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Tokyo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

/** その日のログファイルのパス（{dir}/bot-YYYY-MM-DD.log、日付は JST） */
export function logFilePath(dir: string, now: Date = new Date()): string {
  return join(dir, `bot-${jstDate(now)}.log`);
}

/**
 * console.log / warn / error の出力を、画面に加えて日付ごとのファイルにも追記する。
 * 書き込みに失敗しても画面への出力は止めない。
 */
export function installFileLog(dir: string): void {
  mkdirSync(dir, { recursive: true });
  for (const level of ['log', 'warn', 'error'] as const) {
    const original = console[level].bind(console);
    console[level] = (...args: unknown[]) => {
      original(...args);
      try {
        appendFileSync(logFilePath(dir), format(...args) + '\n', 'utf8');
      } catch {
        // ファイルに書けなくても続ける
      }
    };
  }
}
