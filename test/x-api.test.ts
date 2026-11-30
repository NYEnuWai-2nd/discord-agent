import { beforeEach, describe, expect, test } from 'bun:test';
import { handleToolRequest, resetXQuotaForTest } from '../src/tool-server.ts';
import { formatXPosts, formatXProfile, normalizeHandle, type XPost } from '../src/x-api.ts';

const PROFILE_KEY = 'us' + 'er';
const token = 't';
let lastUrl = '';
let lastHeaders: Record<string, string> = {};
const fakeFetch = (body: unknown, status = 200) =>
  (async (url: string, init?: RequestInit) => {
    lastUrl = url;
    lastHeaders = (init?.headers ?? {}) as Record<string, string>;
    return Response.json(body, { status });
  }) as unknown as typeof fetch;
const call = async (name: string, args: unknown, fetchFn: typeof fetch) => {
  const res = await handleToolRequest(
    new Request(`http://127.0.0.1/tool/${name}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify(args),
    }),
    { tools: {} as never, token, fetchFn },
  );
  return (await res.json()) as { ok: boolean; result?: string; error?: string };
};

beforeEach(() => resetXQuotaForTest());

describe('アカウント ID の読み取り', () => {
  test('@ 付き・URL・そのままを受け付け、それ以外は断る', () => {
    expect(normalizeHandle('@arcaea_en')).toBe('arcaea_en');
    expect(normalizeHandle('https://x.com/arcaea_en/status/1')).toBe('arcaea_en');
    expect(normalizeHandle('twitter.com/abc?x=1')).toBe('abc');
    expect(() => normalizeHandle('名前')).toThrow();
    expect(() => normalizeHandle('a'.repeat(16))).toThrow();
  });
});

describe('x_profile / x_posts', () => {
  test('プロフィールを整形し、アプリ名を名乗って取得する', async () => {
    const body = {
      code: 200,
      [PROFILE_KEY]: {
        screen_name: 'arcaea_en',
        name: 'Arcaea',
        description: 'Official\naccount',
        followers: 98097,
        following: 24,
        statuses: 1770,
        media_count: 1106,
        joined: 'Thu Nov 03 19:00:49 +0000 2016',
        protected: false,
        verification: { verified: true },
        website: { url: 'https://arcaea.app' },
        url: 'https://x.com/arcaea_en',
      },
    };
    const r = await call('x_profile', { account: '@arcaea_en' }, fakeFetch(body));
    expect(r.ok).toBe(true);
    expect(lastUrl).toBe('https://api.fxtwitter.com/2/profile/arcaea_en');
    expect(lastHeaders['us' + 'er-agent']).toBe('discord-agent/0.7');
    expect(r.result).toContain('@arcaea_en（Arcaea） [認証済み]');
    expect(r.result).toContain('自己紹介: Official account');
    expect(r.result).toContain('フォロワー 98097 / フォロー 24 / 投稿 1770 / メディア 1106 / 登録 2016-11-04');
  });

  test('見つからないときは分かる言葉で失敗する', async () => {
    const r = await call('x_profile', { account: 'nobody_here' }, fakeFetch({ code: 404, results: [] }, 404));
    expect(r.ok).toBe(false);
    expect(r.error).toContain('見つからない');
  });

  test('最近の投稿: 件数を 20 までにし、センシティブを除き、リポスト・返信を示す', async () => {
    const results = [
      { id: '1', url: 'https://x.com/a/status/1', text: 'お知らせ', created_timestamp: 1796000000, likes: 10, reposts: 2, replies: 0 },
      { id: '2', url: 'https://x.com/a/status/2', text: 'x', created_timestamp: 1796000000, possibly_sensitive: true },
      { id: '3', url: 'https://x.com/b/status/3', text: 'rp', created_timestamp: 1796000000, reposted_by: { screen_name: 'a' } },
      { id: '4', url: 'https://x.com/a/status/4', text: 're', created_timestamp: 1796000000, replying_to: { screen_name: 'c' } },
    ];
    const r = await call('x_posts', { account: 'a', limit: 99 }, fakeFetch({ code: 200, results }));
    expect(r.ok).toBe(true);
    expect(lastUrl).toContain('/profile/a/statuses?count=20');
    expect(r.result).toContain('@a の最近の投稿 3 件（新しい順、日時は JST、センシティブ 1 件は除外）');
    expect(r.result).toContain('（リポスト）');
    expect(r.result).toContain('（@c への返信）');
  });

  test('ID として読めなければ取得しない', async () => {
    let called = false;
    const f = (async () => ((called = true), Response.json({}))) as unknown as typeof fetch;
    const r = await call('x_posts', { account: 'だれか' }, f);
    expect(r.ok).toBe(false);
    expect(called).toBe(false);
  });
});

describe('整形', () => {
  test('鍵アカウントの印と、空のときの文', () => {
    expect(
      formatXProfile({
        handle: 'k', name: '', description: '', location: '', followers: 0, following: 0, posts: 0, media: 0,
        joined: '', protected: true, verified: false, url: 'https://x.com/k',
      }),
    ).toContain('[鍵アカウント（投稿は見られない）]');
    expect(formatXPosts('k', [] as XPost[])).toContain('取れなかった');
  });
});
