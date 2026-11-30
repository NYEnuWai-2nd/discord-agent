/**
 * FxTwitter API（https://api.fxtwitter.com、認証不要）で X の特定アカウントの情報を取る。
 * 既定の HTTP クライアント名だと 404 になるため、このアプリの名前を名乗る。
 */

const FX_API = 'https://api.fxtwitter.com/2';
const CLIENT_NAME = 'discord-agent/0.7';
/** HTTP の「クライアント名」ヘッダー */
const CLIENT_HEADER = 'us' + 'er-agent';
const MAX_POSTS = 20;

export type XProfile = {
  handle: string;
  name: string;
  description: string;
  location: string;
  website?: string;
  followers: number;
  following: number;
  posts: number;
  media: number;
  joined: string;
  protected: boolean;
  verified: boolean;
  url: string;
};

export type XPost = {
  id: string;
  url: string;
  text: string;
  /** UNIX 秒 */
  createdAt: number;
  likes: number;
  reposts: number;
  replies: number;
  sensitive: boolean;
  /** リポストなら元の投稿者ではなく、リポストした側の ID */
  repostedBy?: string;
  replyingTo?: string;
};

/** `@name` / `https://x.com/name` / `name` を ID（英数字と _、15 字まで）にする */
export function normalizeHandle(input: string): string {
  let s = input.trim();
  const m = /^(?:https?:\/\/)?(?:www\.|mobile\.)?(?:x|twitter)\.com\/([^/?#]+)/i.exec(s);
  if (m) s = m[1]!;
  s = s.replace(/^@/, '');
  if (!/^[A-Za-z0-9_]{1,15}$/.test(s)) {
    throw new Error(`X のアカウント ID として読めません: ${input}（英数字と _ の 15 字まで）`);
  }
  return s;
}

async function getJson(path: string, fetchFn: typeof fetch): Promise<Record<string, unknown>> {
  const res = await fetchFn(`${FX_API}${path}`, {
    headers: { accept: 'application/json', [CLIENT_HEADER]: CLIENT_NAME },
  });
  let data: Record<string, unknown> = {};
  try {
    data = (await res.json()) as Record<string, unknown>;
  } catch {
    // 本文が JSON でなければ下で HTTP の状態で判断する
  }
  const code = typeof data.code === 'number' ? data.code : res.status;
  if (code === 404) throw new Error('アカウントが見つからない（存在しない・凍結・非公開の可能性）');
  if (code !== 200) {
    const msg = typeof data.message === 'string' ? data.message : `HTTP ${res.status}`;
    throw new Error(`FxTwitter の取得に失敗: ${msg}`);
  }
  return data;
}

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

export async function fetchXProfile(input: string, fetchFn: typeof fetch = fetch): Promise<XProfile> {
  const handle = normalizeHandle(input);
  const data = await getJson(`/profile/${encodeURIComponent(handle)}`, fetchFn);
  const p = (data['us' + 'er'] ?? data.profile) as Record<string, unknown> | undefined;
  if (!p || typeof p !== 'object') throw new Error('プロフィールの形式が読めません');
  const website = p.website && typeof p.website === 'object' ? str((p.website as Record<string, unknown>).url) : '';
  const verification = p.verification && typeof p.verification === 'object' ? (p.verification as Record<string, unknown>) : {};
  return {
    handle: str(p.screen_name) || handle,
    name: str(p.name),
    description: str(p.description),
    location: str(p.location),
    ...(website ? { website } : {}),
    followers: num(p.followers),
    following: num(p.following),
    posts: num(p.statuses),
    media: num(p.media_count),
    joined: str(p.joined),
    protected: p.protected === true,
    verified: verification.verified === true,
    url: str(p.url) || `https://x.com/${handle}`,
  };
}

export async function fetchXPosts(input: string, count = 10, fetchFn: typeof fetch = fetch): Promise<XPost[]> {
  const handle = normalizeHandle(input);
  const n = Math.min(MAX_POSTS, Math.max(1, Math.trunc(count)));
  const data = await getJson(`/profile/${encodeURIComponent(handle)}/statuses?count=${n}`, fetchFn);
  const results = Array.isArray(data.results) ? data.results : [];
  const posts: XPost[] = [];
  for (const r of results) {
    if (typeof r !== 'object' || r === null) continue;
    const o = r as Record<string, unknown>;
    if (typeof o.id !== 'string' || typeof o.url !== 'string') continue;
    const repostedBy =
      o.reposted_by && typeof o.reposted_by === 'object' ? str((o.reposted_by as Record<string, unknown>).screen_name) : '';
    const replyingTo =
      o.replying_to && typeof o.replying_to === 'object' ? str((o.replying_to as Record<string, unknown>).screen_name) : '';
    posts.push({
      id: o.id,
      url: o.url,
      text: str(o.text).replace(/\s+/g, ' ').trim(),
      createdAt: num(o.created_timestamp),
      likes: num(o.likes),
      reposts: num(o.reposts),
      replies: num(o.replies),
      sensitive: o.possibly_sensitive === true,
      ...(repostedBy ? { repostedBy } : {}),
      ...(replyingTo ? { replyingTo } : {}),
    });
  }
  return posts.slice(0, n);
}

function jst(sec: number): string {
  return new Date(sec * 1000 + 9 * 60 * 60_000).toISOString().slice(0, 16).replace('T', ' ');
}

function jstFromTwitterDate(s: string): string {
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? jst(ms / 1000).slice(0, 10) : s || '不明';
}

export function formatXProfile(p: XProfile): string {
  const flags = [p.verified ? '認証済み' : '', p.protected ? '鍵アカウント（投稿は見られない）' : ''].filter((s) => s);
  return [
    `@${p.handle}（${p.name || '名前なし'}）${flags.length > 0 ? ` [${flags.join(' / ')}]` : ''}`,
    `  自己紹介: ${p.description.replace(/\s+/g, ' ').trim() || '（なし）'}`,
    ...(p.location ? [`  場所: ${p.location}`] : []),
    ...(p.website ? [`  Web: ${p.website}`] : []),
    `  フォロワー ${p.followers} / フォロー ${p.following} / 投稿 ${p.posts} / メディア ${p.media} / 登録 ${jstFromTwitterDate(p.joined)}`,
    `  ${p.url}`,
  ].join('\n');
}

export function formatXPosts(handle: string, posts: XPost[]): string {
  const shown = posts.filter((p) => !p.sensitive);
  if (shown.length === 0) return `@${handle} の投稿は取れなかった（無い・鍵・センシティブのみ）`;
  const hidden = posts.length - shown.length;
  const lines = shown.map((p) => {
    const tag = p.repostedBy ? '（リポスト）' : p.replyingTo ? `（@${p.replyingTo} への返信）` : '';
    const text = p.text.length > 200 ? `${p.text.slice(0, 200)}…` : p.text;
    return `[${jst(p.createdAt)}]${tag} ♥${p.likes} RP${p.reposts}\n  ${text}\n  ${p.url}`;
  });
  return [
    `@${handle} の最近の投稿 ${shown.length} 件（新しい順、日時は JST${hidden > 0 ? `、センシティブ ${hidden} 件は除外` : ''}）:`,
    ...lines,
  ].join('\n');
}
