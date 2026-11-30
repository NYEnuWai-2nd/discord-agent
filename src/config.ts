import { readFileSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PermissionMode } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';

/** このリポジトリのルートディレクトリ（import.meta.url 基準） */
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** JST (Asia/Tokyo) の [HH:MM:SS] タイムスタンプを返す */
function jstPrefix(): string {
  const time = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Tokyo',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).format(new Date());
  return `[${time}]`;
}

/** チャンネル単位の受信ポリシー */
export type ChannelPolicy = { requireMention?: boolean; allowFrom?: string[] };

/** ボット設定 */
export type BotConfig = {
  channels: Record<string, ChannelPolicy>;
  dmAllowFrom: string[];
  allowBots: string[];
  mentionPatterns: string[];
  ackReaction?: string;
  replyToMode: 'off' | 'first' | 'all';
  chunkMode: 'length' | 'newline';
  textChunkLimit: number;
  patrolChannels?: string[];
  modeAdmins: string[];
  /** 話題集め（ネタ帳）。未設定なら無効 */
  topics?: TopicsConfig;
};

/** 話題集め（ネタ帳）の設定 */
export type TopicsConfig = {
  /** Yahoo!リアルタイム検索に送る関心語（一般的な語だけにする） */
  keywords: string[];
  /** 集める時刻（JST、HH:MM） */
  times: string[];
  /** これ未満のいいね数の投稿は捨てる */
  minLikes: number;
  /** これ以上のいいね数なら「バズ」扱い（URL を貼ってよい） */
  buzzLikes: number;
  /** 投稿日からこの日数を過ぎた話題は消す */
  maxAgeDays: number;
  /** 静かなときに自分から話題を振ってよいチャンネル（未指定なら振らない） */
  quietChannel?: string;
  /** 最後の発言からこの分数たったら「静か」とみなす */
  quietMinutes: number;
  /** 静かなときに話題を振ってよい時間帯（JST、HH:MM-HH:MM） */
  activeHours: string;
};

const topicsSchema = z.object({
  keywords: z.array(z.string().min(1)).default([]),
  times: z.array(z.string().regex(/^\d{2}:\d{2}$/)).default(['09:00', '15:00', '21:00']),
  minLikes: z.number().finite().nonnegative().default(30),
  buzzLikes: z.number().finite().nonnegative().default(1000),
  maxAgeDays: z.number().finite().positive().default(7),
  quietChannel: z.string().regex(/^\d+$/).optional(),
  quietMinutes: z.number().finite().positive().default(180),
  activeHours: z
    .string()
    .regex(/^\d{2}:\d{2}-\d{2}:\d{2}$/)
    .default('10:00-23:00'),
});

const channelPolicySchema = z.object({
  requireMention: z.boolean().default(true),
  allowFrom: z.array(z.string()).default([]),
});

const botConfigSchema = z.object({
  channels: z.record(z.string(), channelPolicySchema).default({}),
  dmAllowFrom: z.array(z.string()).default([]),
  allowBots: z.array(z.string()).default([]),
  mentionPatterns: z.array(z.string()).default([]),
  ackReaction: z.string().optional(),
  replyToMode: z.enum(['off', 'first', 'all']).default('first'),
  chunkMode: z.enum(['length', 'newline']).default('newline'),
  textChunkLimit: z
    .number()
    .finite()
    .default(2000)
    .transform((n) => Math.min(2000, Math.max(1, Math.trunc(n)))),
  patrolChannels: z.array(z.string()).default([]),
  modeAdmins: z.array(z.string()).default([]),
  topics: topicsSchema.optional(),
});

/**
 * 設定オブジェクトを検証し、欠けた項目に既定値を埋めて返す。
 * 型が違う値がある場合は項目名を含む Error を投げる。
 */
export function parseConfig(raw: unknown): BotConfig {
  const result = botConfigSchema.safeParse(raw);
  if (!result.success) {
    const details = result.error.issues
      .map((issue) => {
        const path = issue.path.length > 0 ? issue.path.join('.') : '(root)';
        return `${path}: ${issue.message}`;
      })
      .join('; ');
    throw new Error(`Invalid config: ${details}`);
  }
  return result.data;
}

/**
 * Claude Code の Discord プラグイン用 access.json を BotConfig 形式に変換する。
 */
export function convertAccessJson(raw: unknown): BotConfig {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error('Invalid access.json: root must be an object');
  }
  const obj = raw as Record<string, unknown>;

  const channels: Record<string, unknown> = {};
  if (obj.groups !== undefined) {
    if (typeof obj.groups !== 'object' || obj.groups === null || Array.isArray(obj.groups)) {
      throw new Error('Invalid access.json: groups must be an object');
    }
    for (const [id, entry] of Object.entries(obj.groups as Record<string, unknown>)) {
      if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
        throw new Error(`Invalid access.json: groups.${id} must be an object`);
      }
      const record = entry as Record<string, unknown>;
      // requireMention か allowFrom を持つエントリだけを取り込む（channels 配列のみのサーバー単位メモは捨てる）
      const hasRequireMention =
        Object.hasOwn(record, 'requireMention') && record.requireMention !== undefined;
      const hasAllowFrom = Object.hasOwn(record, 'allowFrom') && record.allowFrom !== undefined;
      if (hasRequireMention || hasAllowFrom) {
        channels[id] = entry;
      }
    }
  }

  const mapped: Record<string, unknown> = {
    channels,
    chunkMode: obj.chunkMode ?? 'newline',
  };
  if (obj.allowFrom !== undefined) mapped.dmAllowFrom = obj.allowFrom;
  if (obj.allowBots !== undefined) mapped.allowBots = obj.allowBots;
  if (obj.mentionPatterns !== undefined) mapped.mentionPatterns = obj.mentionPatterns;
  if (obj.ackReaction !== undefined) mapped.ackReaction = obj.ackReaction;
  if (obj.replyToMode !== undefined) mapped.replyToMode = obj.replyToMode;
  if (obj.textChunkLimit !== undefined) mapped.textChunkLimit = obj.textChunkLimit;

  return parseConfig(mapped);
}

type CachedConfig = {
  mtimeMs: number;
  config: BotConfig;
};

const configCache = new Map<string, CachedConfig>();
const warnedMissingPaths = new Set<string>();

/**
 * 設定ファイルを読み込む。mtime が前回と同じ場合はキャッシュを返す。
 * ファイルが存在しない場合は 1 回だけ警告を出して空設定を返す。
 */
export function loadConfig(path: string): BotConfig {
  let mtimeMs: number;
  try {
    mtimeMs = statSync(path).mtimeMs;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      if (!warnedMissingPaths.has(path)) {
        warnedMissingPaths.add(path);
        console.error(`${jstPrefix()} 警告: 設定ファイルが見つかりません (${path})。空の設定で続行します。`);
      }
      return parseConfig({});
    }
    throw err;
  }

  const cached = configCache.get(path);
  if (cached && cached.mtimeMs === mtimeMs) {
    return cached.config;
  }

  try {
    const rawText = readFileSync(path, 'utf8');
    const parsedJson: unknown = JSON.parse(rawText);
    const config = parseConfig(parsedJson);
    configCache.set(path, { mtimeMs, config });
    warnedMissingPaths.delete(path);
    return config;
  } catch (err) {
    if (cached) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`${jstPrefix()} 警告: 設定ファイルの読み込みに失敗したため前回の設定を維持します (${path}): ${msg}`);
      return cached.config;
    }
    throw err;
  }
}

/** 解決済みの環境変数 */
export type Env = {
  token: string;
  workspace: string;
  model?: string;
  permissionMode: PermissionMode;
  stateDir: string;
  configPath: string;
  fresh: boolean;
  patrolMinutes: number;
  journalTime?: string;
  journalOnExit: boolean;
  journalExitTimeoutSec: number;
  /** カスタム絵文字の画像を取得して見られるか（BOT_EMOJI_VIEW、既定 1）。未指定は true 扱い */
  emojiView?: boolean;
  /** ログを {stateDir}/logs にも残すか（BOT_LOG_FILE、既定 1）。未指定は true 扱い */
  logFile?: boolean;
  /** 話題の選別に使う ACP エージェントのコマンド（BOT_TOPIC_ACP_COMMAND、既定 opencode acp） */
  topicAcpCommand?: string;
  /** 話題の選別に使うモデル（BOT_TOPIC_ACP_MODEL、既定 opencode/deepseek-v4.1-flash-free） */
  topicAcpModel?: string;
};

/** 頭脳モード */
export type BrainKind = 'claude' | 'webhook' | 'acp';

/** ACP モード用の解決済み設定 */
export type AcpEnv = {
  command: string;
  cwd: string;
  instructionsPath: string;
  model?: string;
  effort?: string;
  /** 権限の扱い（BOT_ACP_PERMISSION: allowlist / allow-all） */
  permission: 'allowlist' | 'allow-all';
  allowCommands: string[];
  allowWrite: string[];
  allowRead: string[];
  allowTools: string[];
  allowWebSearch: boolean;
  allowWebFetch: boolean;
  promptTimeoutSec: number;
  maxTurns: number;
};

const VALID_PERMISSION_MODES: readonly PermissionMode[] = [
  'default',
  'acceptEdits',
  'bypassPermissions',
  'plan',
  'dontAsk',
  'auto',
];

/**
 * 環境変数を検証・解決して返す。
 */
export function loadEnv(env: Record<string, string | undefined> = process.env): Env {
  const token = env.DISCORD_BOT_TOKEN?.trim();
  if (!token) {
    throw new Error('DISCORD_BOT_TOKEN is required');
  }

  const rawWorkspace = env.BOT_WORKSPACE?.trim();
  if (!rawWorkspace) {
    throw new Error('BOT_WORKSPACE is required');
  }
  const workspace = resolve(rawWorkspace);
  let isDir = false;
  try {
    isDir = statSync(workspace).isDirectory();
  } catch {
    isDir = false;
  }
  if (!isDir) {
    throw new Error(`BOT_WORKSPACE is not an existing directory: ${workspace}`);
  }

  const rawMode = env.BOT_PERMISSION_MODE?.trim();
  const permissionMode: PermissionMode = (rawMode || 'bypassPermissions') as PermissionMode;
  if (!VALID_PERMISSION_MODES.includes(permissionMode)) {
    throw new Error(
      `Invalid BOT_PERMISSION_MODE "${permissionMode}". Expected one of: ${VALID_PERMISSION_MODES.join(', ')}`,
    );
  }

  const rawStateDir = env.BOT_STATE_DIR?.trim();
  const stateDir = rawStateDir ? resolve(REPO_ROOT, rawStateDir) : resolve(REPO_ROOT, '.state');

  const rawConfigPath = env.BOT_CONFIG?.trim();
  const configPath = rawConfigPath ? resolve(REPO_ROOT, rawConfigPath) : resolve(REPO_ROOT, 'config.json');

  const model = env.BOT_MODEL?.trim() || undefined;
  const fresh = env.BOT_FRESH_SESSION === '1';

  const rawPatrolMinutes = env.BOT_PATROL_MINUTES?.trim();
  let patrolMinutes = 0;
  if (rawPatrolMinutes && rawPatrolMinutes !== '0') {
    const parsed = Number(rawPatrolMinutes);
    if (!Number.isFinite(parsed)) {
      throw new Error(`Invalid BOT_PATROL_MINUTES "${rawPatrolMinutes}": must be a number`);
    }
    if (parsed < 1) {
      throw new Error(`Invalid BOT_PATROL_MINUTES "${rawPatrolMinutes}": must be 0 or >= 1`);
    }
    patrolMinutes = parsed;
  }

  let journalTime: string | undefined = '23:55';
  if (env.BOT_JOURNAL_TIME !== undefined) {
    const rawJournalTime = env.BOT_JOURNAL_TIME.trim();
    if (rawJournalTime === '') {
      journalTime = undefined;
    } else {
      const m = /^(\d{2}):(\d{2})$/.exec(rawJournalTime);
      if (!m) {
        throw new Error(`Invalid BOT_JOURNAL_TIME "${rawJournalTime}": must be HH:MM or empty`);
      }
      const hour = Number(m[1]);
      const minute = Number(m[2]);
      if (hour < 0 || hour > 23 || minute < 0 || minute > 59) {
        throw new Error(`Invalid BOT_JOURNAL_TIME "${rawJournalTime}": must be 00:00-23:59`);
      }
      journalTime = rawJournalTime;
    }
  }

  const rawJournalOnExit = env.BOT_JOURNAL_ON_EXIT?.trim();
  let journalOnExit = true;
  if (rawJournalOnExit !== undefined && rawJournalOnExit !== '') {
    if (rawJournalOnExit === '1') {
      journalOnExit = true;
    } else if (rawJournalOnExit === '0') {
      journalOnExit = false;
    } else {
      throw new Error(`Invalid BOT_JOURNAL_ON_EXIT "${rawJournalOnExit}": must be 0 or 1`);
    }
  }

  let journalExitTimeoutSec = 120;
  const rawJournalExitTimeout = env.BOT_JOURNAL_EXIT_TIMEOUT_SEC?.trim();
  if (rawJournalExitTimeout) {
    const parsed = Number(rawJournalExitTimeout);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      throw new Error(
        `Invalid BOT_JOURNAL_EXIT_TIMEOUT_SEC "${rawJournalExitTimeout}": must be > 0`,
      );
    }
    journalExitTimeoutSec = parsed;
  }

  const rawEmojiView = env.BOT_EMOJI_VIEW?.trim();
  let emojiView = true;
  if (rawEmojiView !== undefined && rawEmojiView !== '') {
    if (rawEmojiView === '1') {
      emojiView = true;
    } else if (rawEmojiView === '0') {
      emojiView = false;
    } else {
      throw new Error(`Invalid BOT_EMOJI_VIEW "${rawEmojiView}": must be 0 or 1`);
    }
  }

  const rawLogFile = env.BOT_LOG_FILE?.trim();
  let logFile = true;
  if (rawLogFile !== undefined && rawLogFile !== '') {
    if (rawLogFile === '1') {
      logFile = true;
    } else if (rawLogFile === '0') {
      logFile = false;
    } else {
      throw new Error(`Invalid BOT_LOG_FILE "${rawLogFile}": must be 0 or 1`);
    }
  }

  return {
    token,
    workspace,
    ...(model !== undefined ? { model } : {}),
    permissionMode,
    stateDir,
    configPath,
    fresh,
    patrolMinutes,
    ...(journalTime !== undefined ? { journalTime } : {}),
    journalOnExit,
    journalExitTimeoutSec,
    emojiView,
    logFile,
    topicAcpCommand: env.BOT_TOPIC_ACP_COMMAND?.trim() || 'opencode acp',
    topicAcpModel: env.BOT_TOPIC_ACP_MODEL?.trim() || 'opencode/deepseek-v4.1-flash-free',
  };
}

/**
 * BOT_BRAIN の値を解決する（省略時は 'claude'）。
 */
export function resolveBrainKind(env: Record<string, string | undefined> = process.env): BrainKind {
  const raw = env.BOT_BRAIN?.trim() || 'claude';
  if (raw === 'claude' || raw === 'webhook' || raw === 'acp') {
    return raw;
  }
  throw new Error(`Invalid BOT_BRAIN "${raw}". Expected one of: claude, webhook, acp`);
}

/**
 * BOT_BRAIN=acp 用の環境変数を検証・解決して返す。
 */
export function loadAcpEnv(
  workspace: string,
  env: Record<string, string | undefined> = process.env,
): AcpEnv {
  const command = env.BOT_ACP_COMMAND?.trim();
  if (!command) {
    throw new Error('BOT_BRAIN=acp には BOT_ACP_COMMAND が必要です');
  }

  const rawCwd = env.BOT_ACP_CWD?.trim();
  const cwd = rawCwd ? resolve(REPO_ROOT, rawCwd) : workspace;
  let isDir = false;
  try {
    isDir = statSync(cwd).isDirectory();
  } catch {
    isDir = false;
  }
  if (!isDir) {
    throw new Error(`BOT_ACP_CWD is not an existing directory: ${cwd}`);
  }

  const rawInstructions = env.BOT_ACP_INSTRUCTIONS?.trim();
  const instructionsPath = (
    rawInstructions ? resolve(REPO_ROOT, rawInstructions) : resolve(REPO_ROOT, 'GEMINI_BRAIN.md')
  ).replace(/\\/g, '/');

  const model = env.BOT_ACP_MODEL?.trim() || undefined;
  const effort = env.BOT_ACP_EFFORT?.trim() || undefined;

  const rawPermission = (env.BOT_ACP_PERMISSION?.trim() || 'allowlist').toLowerCase();
  if (rawPermission !== 'allowlist' && rawPermission !== 'allow-all') {
    throw new Error(`Invalid BOT_ACP_PERMISSION "${rawPermission}": allowlist または allow-all`);
  }
  const permission = rawPermission as 'allowlist' | 'allow-all';
  const list = (v: string | undefined): string[] =>
    (v ?? '').split(',').map((s) => s.trim()).filter((s) => s.length > 0);
  const flag = (v: string | undefined, def: boolean): boolean => {
    const t = v?.trim();
    if (!t) return def;
    return t !== '0' && t.toLowerCase() !== 'false';
  };

  let promptTimeoutSec = 300;
  const rawTimeout = env.BOT_ACP_PROMPT_TIMEOUT_SEC?.trim();
  if (rawTimeout) {
    const parsed = Number(rawTimeout);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      throw new Error(`Invalid BOT_ACP_PROMPT_TIMEOUT_SEC "${rawTimeout}": must be > 0`);
    }
    promptTimeoutSec = parsed;
  }

  let maxTurns = 200;
  const rawMaxTurns = env.BOT_ACP_MAX_TURNS?.trim();
  if (rawMaxTurns) {
    const parsed = Number(rawMaxTurns);
    if (!Number.isInteger(parsed) || parsed < 1) {
      throw new Error(`Invalid BOT_ACP_MAX_TURNS "${rawMaxTurns}": must be an integer >= 1`);
    }
    maxTurns = parsed;
  }

  return {
    command,
    cwd,
    instructionsPath,
    ...(model !== undefined ? { model } : {}),
    ...(effort !== undefined ? { effort } : {}),
    permission,
    allowCommands: list(env.BOT_ACP_ALLOW_COMMANDS),
    allowWrite: list(env.BOT_ACP_ALLOW_WRITE),
    allowRead: list(env.BOT_ACP_ALLOW_READ),
    allowTools: list(env.BOT_ACP_ALLOW_TOOLS),
    allowWebSearch: flag(env.BOT_ACP_ALLOW_WEBSEARCH, true),
    allowWebFetch: flag(env.BOT_ACP_ALLOW_WEBFETCH, false),
    promptTimeoutSec,
    maxTurns,
  };
}
