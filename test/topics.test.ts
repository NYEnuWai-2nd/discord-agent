import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TopicsConfig } from '../src/config.ts';
import {
  collectTopics,
  dueSlot,
  filterPosts,
  formatSelectionPrompt,
  formatTopicHeadlines,
  formatTopicList,
  inActiveHours,
  loadTopicStore,
  markTopicUsed,
  parseSelection,
  saveTopicStore,
  shouldOfferQuietTopic,
  snowflakeMs,
  type RealtimePost,
  type TopicStore,
} from '../src/topics.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tempDir = () => {
  const d = mkdtempSync(join(tmpdir(), 'topics-'));
  dirs.push(d);
  return d;
};

const NOW = new Date('2026-11-30T03:00:00Z'); // JST 12:00
const post = (id: string, over: Partial<RealtimePost> = {}): RealtimePost => ({
  id,
  keyword: 'Arcaea',
  createdAt: Math.trunc(NOW.getTime() / 1000) - 3600,
  likes: 100,
  rt: 10,
  url: `https://x.com/a/status/${id}`,
  text: `投稿 ${id}`,
  sensitive: false,
  ...over,
});
const config: TopicsConfig = {
  keywords: ['Arcaea'],
  times: ['09:00', '15:00', '21:00'],
  minLikes: 30,
  buzzLikes: 1000,
  maxAgeDays: 7,
  quietChannel: '111222333444555666',
  quietMinutes: 180,
  activeHours: '10:00-23:00',
};

describe('絞り込み', () => {
  test('センシティブ・いいね不足・宣伝・既読・重複を外す', () => {
    const posts = [
      post('1'),
      post('2', { sensitive: true }),
      post('3', { likes: 5 }),
      post('4', { text: 'MacBook Air 10%オフ #PR' }),
      post('5', { text: 'セール PR https://x' }),
      post('6'),
      post('1'),
      post('7', { text: 'PROLED ディスプレイ' }),
    ];
    expect(filterPosts(posts, { minLikes: 30, seen: new Set(['6']) }).map((p) => p.id)).toEqual(['1', '7']);
  });
});

describe('選別結果の読み取り', () => {
  const posts = [post('10'), post('11', { likes: 5000 })];
  test('前後の文章やコードブロックの印があっても JSON を読み、URL は元データから付ける', () => {
    const out = 'はい。\n```json\n[{"n": 2, "title": "コラボ", "summary": "要約", "reason": "盛り上がる", "caution": ""}, {"n": 2, "title": "重複", "summary": "x"}, {"n": 9, "title": "範囲外", "summary": "x"}, {"n": 1, "title": "", "summary": "題なし"}]\n```';
    const topics = parseSelection(out, posts, { buzzLikes: 1000, now: NOW });
    expect(topics).toHaveLength(1);
    expect(topics[0]).toMatchObject({ id: '11', title: 'コラボ', url: 'https://x.com/a/status/11', buzz: true });
  });
  test('JSON でなければ空', () => {
    expect(parseSelection('良いものはありません', posts, { buzzLikes: 1000 })).toEqual([]);
  });
  test('指示文に番号付きのデータと既存の話題が入る', () => {
    const p = formatSelectionPrompt(posts, '2026-11-30', ['既存の話題']);
    expect(p).toContain('[2] 検索語=Arcaea');
    expect(p).toContain('既にネタ帳にある話題（同じ話題は選ばない）: 既存の話題');
  });
});

describe('いつ動くか', () => {
  test('時刻枠を過ぎて 1 時間以内なら 1 回だけ', () => {
    const at = (hhmm: string) => new Date(`2026-11-30T${hhmm}:00+09:00`);
    expect(dueSlot(config.times, at('09:10'), undefined)).toBe('2026-11-30 09:00');
    expect(dueSlot(config.times, at('09:10'), '2026-11-30 09:00')).toBeUndefined();
    expect(dueSlot(config.times, at('10:30'), undefined)).toBeUndefined();
    expect(dueSlot(config.times, at('08:59'), undefined)).toBeUndefined();
  });
  test('時間帯の判定（日付またぎも）', () => {
    const at = (hhmm: string) => new Date(`2026-11-30T${hhmm}:00+09:00`);
    expect(inActiveHours('10:00-23:00', at('09:59'))).toBe(false);
    expect(inActiveHours('10:00-23:00', at('10:00'))).toBe(true);
    expect(inActiveHours('10:00-23:00', at('23:00'))).toBe(false);
    expect(inActiveHours('22:00-02:00', at('01:00'))).toBe(true);
  });
  test('Snowflake から作成時刻', () => {
    expect(new Date(snowflakeMs('175928847299117063')).toISOString()).toBe('2016-04-30T11:18:25.796Z');
  });
});

describe('静かなときの話題振り', () => {
  const store: TopicStore = {
    topics: [
      {
        id: '1',
        title: 't',
        summary: 's',
        reason: '',
        caution: '',
        url: 'u',
        keyword: 'k',
        postedAt: NOW.toISOString(),
        likes: 50,
        buzz: false,
        collectedAt: NOW.toISOString(),
      },
    ],
    seenPostIds: [],
  };
  // 4 時間前の発言の ID
  const oldId = String((BigInt(NOW.getTime() - 4 * 3600_000) - 1420070400000n) << 22n);
  const recentId = String((BigInt(NOW.getTime() - 30 * 60_000) - 1420070400000n) << 22n);
  test('時間帯内・未使用の話題あり・最後が他人で 3 時間以上静か、のときだけ', () => {
    const base = { store, config, now: NOW };
    expect(shouldOfferQuietTopic({ ...base, lastMessage: { id: oldId, isSelf: false } })).toBe(true);
    expect(shouldOfferQuietTopic({ ...base, lastMessage: { id: recentId, isSelf: false } })).toBe(false);
    expect(shouldOfferQuietTopic({ ...base, lastMessage: { id: oldId, isSelf: true } })).toBe(false);
    expect(shouldOfferQuietTopic({ ...base, store: { ...store, quietDate: '2026-11-30' }, lastMessage: { id: oldId, isSelf: false } })).toBe(false);
    expect(shouldOfferQuietTopic({ ...base, now: new Date('2026-11-30T15:00:00Z'), lastMessage: { id: oldId, isSelf: false } })).toBe(false);
  });
});

describe('話題集め 1 回分と保存', () => {
  test('取得 → 絞り込み → 選別 → 保存。選別に回した投稿は次から見ない', async () => {
    const stateDir = tempDir();
    const entries = [
      { id: '100', url: 'https://x.com/a/status/100?utm_source=yjrealtime', displayText: 'Arcaea\tSTART\t×\tEND\tコラボ', createdAt: Math.trunc(NOW.getTime() / 1000) - 60, likesCount: 1200, rtCount: 5 },
      { id: '101', url: 'https://x.com/b/status/101', displayText: '独り言', createdAt: Math.trunc(NOW.getTime() / 1000) - 60, likesCount: 40, rtCount: 0 },
      { id: '102', url: 'https://x.com/c/status/102', displayText: '少ない', createdAt: 0, likesCount: 1, rtCount: 0 },
    ];
    const fetchFn = (async () => Response.json({ timeline: { entry: entries } })) as unknown as typeof fetch;
    let prompt = '';
    const select = async (p: string) => {
      prompt = p;
      return '[{"n": 1, "title": "Arcaea×コラボ", "summary": "コラボが話題。", "reason": "盛り上がる", "caution": ""}]';
    };
    const logs: string[] = [];
    const picked = await collectTopics({ stateDir, config, select, fetchFn, log: (m) => logs.push(m), now: NOW });
    expect(picked.map((t) => t.id)).toEqual(['100']);
    // 強調の印（\tSTART\t / \tEND\t）は外れ、いいね不足の投稿は渡らない
    expect(prompt).toContain('[1] 検索語=Arcaea');
    expect(prompt).toContain('Arcaea×コラボ');
    expect(prompt).not.toContain('少ない');
    const store = loadTopicStore(stateDir);
    expect(store.topics[0]).toMatchObject({ id: '100', url: 'https://x.com/a/status/100', buzz: true });
    expect(store.seenPostIds.sort()).toEqual(['100', '101']);
    expect(logs.at(-1)).toContain('絞り込み 2 件 → 選別 1 件');

    // 2 回目は同じ投稿を選別に回さない
    let called = false;
    await collectTopics({ stateDir, config, select: async () => ((called = true), '[]'), fetchFn, log: () => {}, now: NOW });
    expect(called).toBe(false);
  });

  test('使用済みにすると見出し・一覧から消える。URL の扱いはバズかどうかで変わる', () => {
    const stateDir = tempDir();
    const t = (id: string, buzz: boolean) => ({
      id,
      title: `話題${id}`,
      summary: '要約',
      reason: '',
      caution: id === 'a' ? '期限あり' : '',
      url: `https://x.com/s/${id}`,
      keyword: 'k',
      postedAt: NOW.toISOString(),
      likes: buzz ? 2000 : 50,
      buzz,
      collectedAt: NOW.toISOString(),
    });
    saveTopicStore(stateDir, { topics: [t('a', false), t('b', true)], seenPostIds: [] });
    const list = formatTopicList(loadTopicStore(stateDir));
    expect(list).toContain('URL（バズ。貼ってよい）: https://x.com/s/b');
    expect(list).toContain('URL（基本は貼らない。聞かれたら出す）: https://x.com/s/a');
    expect(list).toContain('注意: 期限あり');
    expect(formatTopicHeadlines(loadTopicStore(stateDir))).toBe('- [b] 話題b（バズ）\n- [a] 話題a');
    expect(markTopicUsed(stateDir, 'b', NOW)).toContain('使用済みにしました');
    expect(formatTopicHeadlines(loadTopicStore(stateDir))).toBe('- [a] 話題a');
    expect(() => markTopicUsed(stateDir, 'zzz')).toThrow();
  });
});

describe('search_x ツール', () => {
  const token = 't';
  const entries = [
    { id: '1', url: 'https://x.com/a/status/1?utm_source=yjrealtime', screenName: 'official', displayText: '新曲\tSTART\t発表\tEND\t', createdAt: 1796000000, likesCount: 500, rtCount: 50 },
    { id: '2', url: 'https://x.com/b/status/2', screenName: 'b', displayText: 'センシティブ', createdAt: 1796000000, likesCount: 1, rtCount: 0, possiblySensitive: true },
  ];
  let lastUrl = '';
  const fetchFn = (async (url: string) => {
    lastUrl = url;
    return Response.json({ timeline: { entry: entries } });
  }) as unknown as typeof fetch;
  const call = async (body: unknown) => {
    const { handleToolRequest } = await import('../src/tool-server.ts');
    const res = await handleToolRequest(
      new Request('http://127.0.0.1/tool/search_x', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
      }),
      { tools: {} as never, token, fetchFn },
    );
    return (await res.json()) as { ok: boolean; result?: string; error?: string };
  };

  test('人気順で取り、センシティブを除き、URL の追跡用の引数を外す', async () => {
    const r = await call({ query: ' Arcaea  新曲 ', limit: 50 });
    expect(r.ok).toBe(true);
    expect(lastUrl).toContain('md=h');
    expect(lastUrl).toContain('results=20');
    expect(r.result).toContain('「Arcaea 新曲」の X の投稿 1 件（人気順、日時は JST、センシティブ 1 件は除外）');
    expect(r.result).toContain('@official ♥500 RT50\n  新曲発表\n  https://x.com/a/status/1');
    const latest = await call({ query: 'x', order: 'latest' });
    expect(latest.ok).toBe(true);
    expect(lastUrl).not.toContain('md=h');
  });

  test('空や長すぎる検索語は断り、10 分に 10 回を超えたら止める', async () => {
    expect((await call({ query: '  ' })).ok).toBe(false);
    expect((await call({ query: 'あ'.repeat(101) })).ok).toBe(false);
    let error = '';
    for (let i = 0; i < 12 && !error; i++) {
      const r = await call({ query: `q${i}` });
      if (!r.ok) error = r.error ?? '';
    }
    expect(error).toContain('10 分に 10 回まで');
  });
});
