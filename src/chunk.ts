/** 分割送信の最大通数 */
export const MAX_SPLIT_PARTS = 3;

/**
 * 「分けて送る」ときの区切り: 空行で分け、MAX_SPLIT_PARTS を超えた分は最後の 1 通にまとめる。
 */
export function splitIntoParts(text: string, maxParts = MAX_SPLIT_PARTS): string[] {
  const parts = text
    .split(/\n[ \t]*\n+/)
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  if (parts.length <= maxParts) return parts;
  return [...parts.slice(0, maxParts - 1), parts.slice(maxParts - 1).join('\n\n')];
}

/** 次の 1 通を送るまでの間（打っているように見せる。0.8〜3 秒） */
export function partDelayMs(part: string): number {
  return Math.min(3000, Math.max(800, 500 + part.length * 30));
}

/**
 * メッセージを指定文字数以下で分割する。
 */
export function splitMessage(text: string, limit: number, mode: 'length' | 'newline'): string[] {
  const safeLimit = Math.max(1, Math.floor(limit));
  if (text.length <= safeLimit) {
    return [text];
  }

  const chunks: string[] = [];
  let remaining = text;

  while (remaining.length > safeLimit) {
    let cut = safeLimit;
    let skipSpace = false;

    if (mode === 'newline') {
      const window = remaining.slice(0, safeLimit);
      const half = safeLimit / 2;
      const doubleNl = window.lastIndexOf('\n\n');
      if (doubleNl > half) {
        cut = doubleNl;
      } else {
        const singleNl = window.lastIndexOf('\n');
        if (singleNl > half) {
          cut = singleNl;
        } else {
          const space = window.lastIndexOf(' ');
          if (space > 0) {
            cut = space;
            skipSpace = true;
          }
        }
      }
    }

    const chunk = remaining.slice(0, cut);
    if (chunk.length > 0) {
      chunks.push(chunk);
    }
    remaining = remaining.slice(skipSpace ? cut + 1 : cut).replace(/^\n+/, '');
  }

  if (remaining.length > 0) {
    chunks.push(remaining);
  }

  return chunks;
}
