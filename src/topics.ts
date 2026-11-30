import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AcpClient } from './acp-client.ts';
import type { BotConfig, TopicsConfig } from './config.ts';
import { formatJstDate, writeFileAtomic } from './workspace-tools.ts';

/**
 * 話題集め（ネタ帳）。
 * 1. Yahoo!リアルタイム検索で関心語の人気投稿を取り、機械的に絞り込む
 * 2. 別の ACP セッション（既定 DeepSeek）に話題を選ばせる（URL は bot が元データから付ける）
 * 3. {stateDir}/topics.json に溜め、本体には巡回のときに見出しを添える
 */

const REALTIME_API = 'https://search.yahoo.co.jp/realtime/api/v1/pagination';
const POSTS_PER_KEYWORD = 20;
const MAX_TOPICS_PER_RUN = 5;
const MAX_STORED_TOPICS = 30;
const MAX_SEEN_IDS = 2000;
/** 集める時刻を過ぎてからこの時間内なら実行する（スリープ明けなど） */
const SLOT_GRACE_MS = 60 * 60_000;
/** 起動時、前回からこれ以上たっていたらすぐ集める */
const STARTUP_STALE_MS = 8 * 60 * 60_000;
const TICK_MS = 60_000;
const QUIET_CHECK_MS = 10 * 60_000;
const SELECT_TIMEOUT_SEC = 180;

export type RealtimePost = {
  id: string;
  keyword: string;
  /** 投稿者の ID（@ の後ろ） */
  author?: string;
  /** 投稿日時（UNIX 秒） */
  createdAt: number;
  likes: number;
  rt: number;
  url: string;
  text: string;
  sensitive: boolean;
};

export type Topic = {
  /** 出典の投稿 ID */
  id: string;
  title: string;
  summary: string;
  reason: string;
  caution: string;
  url: string;
  keyword: string;
  /** 出典の投稿日時（ISO） */
  postedAt: string;
  likes: number;
  /** いいねが buzzLikes 以上（URL を貼ってよい） */
  buzz: boolean;
  collectedAt: string;
  usedAt?: string;
};

export type TopicStore = {
  topics: Topic[];
  /** 一度選別に回した投稿 ID（同じ投稿を何度も見ない） */
  seenPostIds: string[];
  lastRunAt?: string;
  /** 最後に実行した時刻枠（`YYYY-MM-DD HH:MM`） */
  lastSlot?: string;
  /** 静かなときに話題を振った日（JST） */
  quietDate?: string;
};

// ---------------------------------------------------------------------------
// 取得と絞り込み

type RawEntry = {
  id?: unknown;
  url?: unknown;
  screenName?: unknown;
  displayText?: unknown;
  createdAt?: unknown;
  likesCount?: unknown;
  rtCount?: unknown;
  possiblySensitive?: unknown;
};

export type RealtimeOrder = 'top' | 'latest';

/** Yahoo!リアルタイム検索で投稿を探す（top: 人気順 / latest: 新着順） */
export async function searchRealtime(
  query: string,
  opts: { order?: RealtimeOrder; count?: number; sinceSec?: number },
  fetchFn: typeof fetch = fetch,
): Promise<RealtimePost[]> {
  const params = new URLSearchParams({
    p: query,
    results: String(Math.min(40, Math.max(1, Math.trunc(opts.count ?? POSTS_PER_KEYWORD)))),
  });
  if ((opts.order ?? 'top') === 'top') params.set('md', 'h');
  if (opts.sinceSec !== undefined) params.set('since', String(Math.trunc(opts.sinceSec)));
  const res = await fetchFn(`${REALTIME_API}?${params}`, { headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error(`Yahoo!リアルタイム検索 HTTP ${res.status}`);
  const data = (await res.json()) as { timeline?: { entry?: RawEntry[] } };
  const entries = data.timeline?.entry ?? [];
  const posts: RealtimePost[] = [];
  for (const e of entries) {
    if (typeof e.id !== 'string' || typeof e.url !== 'string' || typeof e.displayText !== 'string') continue;
    posts.push({
      id: e.id,
      keyword: query,
      ...(typeof e.screenName === 'string' ? { author: e.screenName } : {}),
      createdAt: typeof e.createdAt === 'number' ? e.createdAt : 0,
      likes: typeof e.likesCount === 'number' ? e.likesCount : 0,
      rt: typeof e.rtCount === 'number' ? e.rtCount : 0,
      url: e.url.replace(/\?utm_source=.*$/, ''),
      text: e.displayText.replace(/\tSTART\t|\tEND\t/g, '').replace(/\s+/g, ' ').trim(),
      sensitive: e.possiblySensitive === true,
    });
  }
  return posts;
}

/** 話題集め用: 関心語の人気順で、sinceSec 以降の投稿を取る */
export function fetchRealtimePosts(
  keyword: string,
  sinceSec: number,
  fetchFn: typeof fetch = fetch,
): Promise<RealtimePost[]> {
  return searchRealtime(keyword, { order: 'top', count: POSTS_PER_KEYWORD, sinceSec }, fetchFn);
}

/** search_x の結果（センシティブは除く。1 件 1〜2 行） */
export function formatSearchResults(query: string, order: RealtimeOrder, posts: RealtimePost[]): string {
  const shown = posts.filter((p) => !p.sensitive);
  if (shown.length === 0) return `「${query}」の投稿は見つからなかった（${order === 'top' ? '人気順' : '新着順'}）`;
  const lines = shown.map((p) => {
    const text = p.text.length > 160 ? `${p.text.slice(0, 160)}…` : p.text;
    return `[${jstDateTime(p.createdAt)}] ${p.author ? `@${p.author} ` : ''}♥${p.likes} RT${p.rt}\n  ${text}\n  ${p.url}`;
  });
  const hidden = posts.length - shown.length;
  return [
    `「${query}」の X の投稿 ${shown.length} 件（${order === 'top' ? '人気順' : '新着順'}、日時は JST${hidden > 0 ? `、センシティブ ${hidden} 件は除外` : ''}）:`,
    ...lines,
  ].join('\n');
}

/** 宣伝・アフィリエイト・懸賞らしい投稿 */
const PROMO_RE =
  /#PR(?![A-Za-z])|(?<![A-Za-z])PR(?![A-Za-z])|#ad(?![A-Za-z])|#sponsored|アフィリエイト|プレゼントキャンペーン|懸賞|フォロー&RT|フォロー＆RT/i;

/** センシティブ・宣伝・いいねの少ない投稿・既に見た投稿を外す（同じ投稿の重複も外す） */
export function filterPosts(
  posts: RealtimePost[],
  opts: { minLikes: number; seen: Set<string> },
): RealtimePost[] {
  const out: RealtimePost[] = [];
  const ids = new Set<string>();
  for (const p of posts) {
    if (p.sensitive) continue;
    if (p.likes < opts.minLikes) continue;
    if (PROMO_RE.test(p.text)) continue;
    if (opts.seen.has(p.id) || ids.has(p.id)) continue;
    ids.add(p.id);
    out.push(p);
  }
  return out;
}

// ---------------------------------------------------------------------------
// 選別

function jstDateTime(sec: number): string {
  const d = new Date(sec * 1000 + 9 * 60 * 60_000);
  return d.toISOString().slice(0, 16).replace('T', ' ');
}

/** 選別用の指示文（番号付きのデータと、JSON だけを返す形式） */
export function formatSelectionPrompt(posts: RealtimePost[], today: string, existingTitles: string[]): string {
  const lines = posts.map(
    (p, i) => `[${i + 1}] 検索語=${p.keyword} 日時=${jstDateTime(p.createdAt)} ♥${p.likes} RT${p.rt}\n    ${p.text}`,
  );
  const interests = [...new Set(posts.map((p) => p.keyword))].join('・');
  const existing =
    existingTitles.length > 0
      ? `\n既にネタ帳にある話題（同じ話題は選ばない）: ${existingTitles.join(' / ')}\n`
      : '';
  return [
    'これは話題選びの作業です。ツールは一切使わない（検索・ファイルの読み書き・コマンド実行をしない）。下のデータだけを読んで答える。',
    '',
    `今日は ${today}（JST）。下は X の投稿（Yahoo!リアルタイム検索の人気順・直近）です。${interests} に関心のある人が集まる Discord サーバーの雑談で、bot が話題として振れそうなものを最大 ${MAX_TOPICS_PER_RUN} 件選ぶ。`,
    '',
    '決まり:',
    '- データに書いてあることだけを書く。推測で補わない。',
    '- 一般の人の日常の独り言・個人的な出来事（「壊れた」「買った」等）は選ばない。複数の人が関心を持てる出来事（発表・コラボ・イベント・セール・公募・新作・話題の投稿など）を選ぶ。',
    '- 特定の一般人を晒す・からかう内容、政治・宗教の対立、炎上中の個人攻撃、成人向けは選ばない。',
    '- 宣伝・アフィリエイトらしいものは選ばない。',
    '- 良いものが無ければ空の配列でよい。',
    existing,
    '出力は JSON の配列だけ（前後に文章やコードブロックの印を付けない）:',
    '[{"n": <データの番号>, "title": "<一言。20 字以内>", "summary": "<2 文以内>", "reason": "<雑談で使える理由。15 字程度>", "caution": "<真偽不明・期限・宣伝の疑いなど。無ければ空文字>"}]',
    '',
    'データ:',
    ...lines,
  ].join('\n');
}

function clipText(v: unknown, max: number): string {
  if (typeof v !== 'string') return '';
  const flat = v.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/** モデルの返答から JSON の配列を取り出し、元データと突き合わせて話題にする（不正な項目は捨てる） */
export function parseSelection(
  output: string,
  posts: RealtimePost[],
  opts: { buzzLikes: number; now?: Date },
): Topic[] {
  const start = output.indexOf('[');
  const end = output.lastIndexOf(']');
  if (start < 0 || end <= start) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(output.slice(start, end + 1));
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const collectedAt = (opts.now ?? new Date()).toISOString();
  const topics: Topic[] = [];
  const used = new Set<number>();
  for (const item of parsed) {
    if (topics.length >= MAX_TOPICS_PER_RUN) break;
    if (typeof item !== 'object' || item === null) continue;
    const r = item as Record<string, unknown>;
    const n = typeof r.n === 'number' ? r.n : Number(r.n);
    if (!Number.isInteger(n) || n < 1 || n > posts.length || used.has(n)) continue;
    const title = clipText(r.title, 40);
    const summary = clipText(r.summary, 200);
    if (!title || !summary) continue;
    used.add(n);
    const post = posts[n - 1]!;
    topics.push({
      id: post.id,
      title,
      summary,
      reason: clipText(r.reason, 40),
      caution: clipText(r.caution, 80),
      url: post.url,
      keyword: post.keyword,
      postedAt: new Date(post.createdAt * 1000).toISOString(),
      likes: post.likes,
      buzz: post.likes >= opts.buzzLikes,
      collectedAt,
    });
  }
  return topics;
}

/** 別の ACP セッションを起動して 1 回だけ選別させ、返答の文章を返す */
export async function selectWithAcp(opts: {
  command: string;
  model?: string;
  stateDir: string;
  prompt: string;
  log: (msg: string) => void;
}): Promise<string> {
  const workDir = join(opts.stateDir, 'topics-acp');
  mkdirSync(workDir, { recursive: true });
  const client = new AcpClient({
    command: opts.command,
    cwd: workDir,
    stateDir: workDir,
    ...(opts.model ? { model: opts.model } : {}),
    fresh: true,
    promptTimeoutSec: SELECT_TIMEOUT_SEC,
    // 選別ではツールを一切使わせない
    decidePermission: () => ({ allow: false, reason: '話題の選別ではツールを使わない' }),
    childEnv: { OPENCODE_CONFIG_CONTENT: JSON.stringify({ permission: { '*': 'deny' } }) },
    log: (msg) => opts.log(`話題集め: ${msg}`),
  });
  try {
    await client.start();
    const res = await client.prompt(opts.prompt);
    return res.output;
  } finally {
    await client.stop().catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// 保存

function storePath(stateDir: string): string {
  return join(stateDir, 'topics.json');
}

export function loadTopicStore(stateDir: string): TopicStore {
  try {
    const raw = JSON.parse(readFileSync(storePath(stateDir), 'utf8')) as Partial<TopicStore>;
    return {
      topics: Array.isArray(raw.topics) ? raw.topics : [],
      seenPostIds: Array.isArray(raw.seenPostIds) ? raw.seenPostIds : [],
      ...(typeof raw.lastRunAt === 'string' ? { lastRunAt: raw.lastRunAt } : {}),
      ...(typeof raw.lastSlot === 'string' ? { lastSlot: raw.lastSlot } : {}),
      ...(typeof raw.quietDate === 'string' ? { quietDate: raw.quietDate } : {}),
    };
  } catch {
    return { topics: [], seenPostIds: [] };
  }
}

export function saveTopicStore(stateDir: string, store: TopicStore): void {
  writeFileAtomic(storePath(stateDir), JSON.stringify(store, null, 1));
}

/** 古い話題を消し、件数と既読 ID の上限を守る */
export function pruneTopics(store: TopicStore, maxAgeDays: number, now: Date = new Date()): TopicStore {
  const limit = now.getTime() - maxAgeDays * 24 * 60 * 60_000;
  const topics = store.topics.filter((t) => Date.parse(t.postedAt) >= limit).slice(-MAX_STORED_TOPICS);
  return { ...store, topics, seenPostIds: store.seenPostIds.slice(-MAX_SEEN_IDS) };
}

/** まだ使っていない話題（新しい順） */
export function unusedTopics(store: TopicStore): Topic[] {
  return store.topics.filter((t) => !t.usedAt).reverse();
}

/** 巡回に添える見出し（未使用が無ければ undefined） */
export function formatTopicHeadlines(store: TopicStore, max = 5): string | undefined {
  const list = unusedTopics(store).slice(0, max);
  if (list.length === 0) return undefined;
  return list.map((t) => `- [${t.id}] ${t.title}${t.buzz ? '（バズ）' : ''}`).join('\n');
}

/** list_topics の結果（未使用の話題の詳細） */
export function formatTopicList(store: TopicStore): string {
  const list = unusedTopics(store);
  if (list.length === 0) return '(ネタ帳は空)';
  return list
    .map((t) => {
      const date = jstDateTime(Date.parse(t.postedAt) / 1000);
      const urlNote = t.buzz ? `URL（バズ。貼ってよい）: ${t.url}` : `URL（基本は貼らない。聞かれたら出す）: ${t.url}`;
      return [
        `[${t.id}] ${t.title}（${date} ♥${t.likes} 検索語: ${t.keyword}）`,
        `  要約: ${t.summary}`,
        ...(t.caution ? [`  注意: ${t.caution}`] : []),
        `  ${urlNote}`,
      ].join('\n');
    })
    .join('\n');
}

/** 話題を使用済みにする */
export function markTopicUsed(stateDir: string, id: string, now: Date = new Date()): string {
  const store = loadTopicStore(stateDir);
  const topic = store.topics.find((t) => t.id === id);
  if (!topic) throw new Error(`ネタ帳に無い話題です: ${id}`);
  if (topic.usedAt) return `既に使用済み: ${topic.title}`;
  topic.usedAt = now.toISOString();
  saveTopicStore(stateDir, store);
  return `使用済みにしました: ${topic.title}`;
}

// ---------------------------------------------------------------------------
// いつ動くか

function jstParts(now: Date): { date: string; hhmm: string; minutes: number } {
  const d = new Date(now.getTime() + 9 * 60 * 60_000);
  const hh = d.getUTCHours();
  const mm = d.getUTCMinutes();
  return {
    date: formatJstDate(now),
    hhmm: `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`,
    minutes: hh * 60 + mm,
  };
}

function toMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  return (h ?? 0) * 60 + (m ?? 0);
}

/** 実行すべき時刻枠があればそのキー（`YYYY-MM-DD HH:MM`）を返す */
export function dueSlot(times: string[], now: Date, lastSlot: string | undefined): string | undefined {
  const { date, minutes } = jstParts(now);
  const graceMin = SLOT_GRACE_MS / 60_000;
  for (const t of [...times].sort().reverse()) {
    const start = toMinutes(t);
    if (minutes >= start && minutes < start + graceMin) {
      const key = `${date} ${t}`;
      return key === lastSlot ? undefined : key;
    }
  }
  return undefined;
}

/** 今が activeHours（JST、`HH:MM-HH:MM`）の中か */
export function inActiveHours(activeHours: string, now: Date): boolean {
  const [from, to] = activeHours.split('-');
  const cur = jstParts(now).minutes;
  const a = toMinutes(from ?? '00:00');
  const b = toMinutes(to ?? '24:00');
  return a <= b ? cur >= a && cur < b : cur >= a || cur < b;
}

/** Discord の Snowflake ID から作成時刻（ミリ秒）を出す */
export function snowflakeMs(id: string): number {
  return Number((BigInt(id) >> 22n) + 1420070400000n);
}

// ---------------------------------------------------------------------------
// 実行

export type CollectDeps = {
  stateDir: string;
  config: TopicsConfig;
  select: (prompt: string) => Promise<string>;
  fetchFn?: typeof fetch;
  log: (msg: string) => void;
  now?: Date;
};

/** 1 回分の話題集め（取得 → 絞り込み → 選別 → 保存） */
export async function collectTopics(deps: CollectDeps): Promise<Topic[]> {
  const now = deps.now ?? new Date();
  const startMs = Date.now();
  let store = loadTopicStore(deps.stateDir);
  const since = Math.trunc(now.getTime() / 1000) - deps.config.maxAgeDays * 24 * 60 * 60;
  const all: RealtimePost[] = [];
  for (const keyword of deps.config.keywords) {
    try {
      all.push(...(await fetchRealtimePosts(keyword, since, deps.fetchFn)));
    } catch (err) {
      deps.log(`話題集め: 「${keyword}」の取得に失敗: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const seen = new Set(store.seenPostIds);
  const posts = filterPosts(all, { minLikes: deps.config.minLikes, seen });
  store.lastRunAt = now.toISOString();
  let picked: Topic[] = [];
  if (posts.length > 0) {
    const prompt = formatSelectionPrompt(
      posts,
      formatJstDate(now),
      unusedTopics(store).map((t) => t.title),
    );
    const output = await deps.select(prompt);
    picked = parseSelection(output, posts, { buzzLikes: deps.config.buzzLikes, now });
    // 選別に回した投稿は、選ばれなかったものも次から見ない
    store.seenPostIds.push(...posts.map((p) => p.id));
    const known = new Set(store.topics.map((t) => t.id));
    store.topics.push(...picked.filter((t) => !known.has(t.id)));
  }
  store = pruneTopics(store, deps.config.maxAgeDays, now);
  saveTopicStore(deps.stateDir, store);
  const sec = ((Date.now() - startMs) / 1000).toFixed(1);
  deps.log(
    `話題集め: ${deps.config.keywords.length} 語 ${all.length} 件 → 絞り込み ${posts.length} 件 → 選別 ${picked.length} 件（${sec} 秒）${picked.length > 0 ? `: ${picked.map((t) => t.title).join(' / ')}` : ''}`,
  );
  return picked;
}

/** 静かなときの話題振りを出すかどうか（出すならその日の印を付けて true） */
export function shouldOfferQuietTopic(opts: {
  store: TopicStore;
  config: TopicsConfig;
  lastMessage: { id: string; isSelf: boolean } | undefined;
  now: Date;
}): boolean {
  const { store, config, lastMessage, now } = opts;
  if (!config.quietChannel) return false;
  if (!inActiveHours(config.activeHours, now)) return false;
  if (store.quietDate === formatJstDate(now)) return false;
  if (unusedTopics(store).length === 0) return false;
  // 誰もいないところに 2 回続けて話しかけない
  if (!lastMessage || lastMessage.isSelf) return false;
  return now.getTime() - snowflakeMs(lastMessage.id) >= config.quietMinutes * 60_000;
}

export function startTopicScheduler(opts: {
  stateDir: string;
  getConfig: () => BotConfig;
  command: string;
  model?: string;
  log: (msg: string) => void;
  /** 静かなときの確認用: チャンネルの最新発言 */
  fetchLatest: (chatId: string) => Promise<{ lastMessage?: { id: string; isSelf: boolean }; history: string }>;
  /** 静かなときの話題振りを頭脳に渡す */
  offerQuietTopic: (chatId: string, history: string, topicList: string) => boolean;
}): { stop(): void } {
  let running = false;
  let stopped = false;
  let lastQuietCheck = 0;

  const run = async (slot: string | undefined) => {
    const config = opts.getConfig().topics;
    if (!config || config.keywords.length === 0) return;
    running = true;
    try {
      if (slot) {
        const s = loadTopicStore(opts.stateDir);
        saveTopicStore(opts.stateDir, { ...s, lastSlot: slot });
      }
      await collectTopics({
        stateDir: opts.stateDir,
        config,
        select: (prompt) =>
          selectWithAcp({ command: opts.command, model: opts.model, stateDir: opts.stateDir, prompt, log: opts.log }),
        log: opts.log,
      });
    } catch (err) {
      opts.log(`話題集め: 失敗: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      running = false;
    }
  };

  const checkQuiet = async (config: TopicsConfig) => {
    if (!config.quietChannel) return;
    const now = new Date();
    const store = loadTopicStore(opts.stateDir);
    // 時間帯などの安い条件を先に見て、通るときだけ Discord を取りに行く
    if (!inActiveHours(config.activeHours, now) || store.quietDate === formatJstDate(now)) return;
    if (unusedTopics(store).length === 0) return;
    const latest = await opts.fetchLatest(config.quietChannel);
    if (!shouldOfferQuietTopic({ store, config, lastMessage: latest.lastMessage, now })) return;
    if (opts.offerQuietTopic(config.quietChannel, latest.history, formatTopicList(store))) {
      saveTopicStore(opts.stateDir, { ...store, quietDate: formatJstDate(now) });
      opts.log(`話題集め: 静かなので話題振りを依頼 (${config.quietChannel})`);
    }
  };

  const tick = async () => {
    if (stopped || running) return;
    const config = opts.getConfig().topics;
    if (!config || config.keywords.length === 0) return;
    const store = loadTopicStore(opts.stateDir);
    const slot = dueSlot(config.times, new Date(), store.lastSlot);
    if (slot) {
      await run(slot);
    }
    if (Date.now() - lastQuietCheck >= QUIET_CHECK_MS) {
      lastQuietCheck = Date.now();
      try {
        await checkQuiet(config);
      } catch (err) {
        opts.log(`話題集め: 静かさの確認に失敗: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  };

  // 起動時、前回から時間がたっていればすぐ 1 回集める
  {
    const config = opts.getConfig().topics;
    const last = loadTopicStore(opts.stateDir).lastRunAt;
    if (config && config.keywords.length > 0 && (!last || Date.now() - Date.parse(last) >= STARTUP_STALE_MS)) {
      void run(undefined);
    }
  }
  const timer = setInterval(() => void tick(), TICK_MS);
  return {
    stop(): void {
      stopped = true;
      clearInterval(timer);
    },
  };
}
