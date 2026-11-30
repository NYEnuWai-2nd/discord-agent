import { basename, isAbsolute, resolve } from 'node:path';

/**
 * ACP エージェントからの `session/request_permission` を、許可リストで判定する。
 *
 * - allowlist（既定）: 下の規則に合うものだけ許可し、ほかは拒否する。
 * - allow-all: すべて許可する（従来の動き）。
 */
export type PermissionMode = 'allowlist' | 'allow-all';

export type PermissionPolicy = {
  mode: PermissionMode;
  /** 読み込みを許可するディレクトリ（絶対パス） */
  readRoots: string[];
  /** 書き込みを許可するディレクトリ（絶対パス）。読み込みも許可される */
  writeRoots: string[];
  /** denyPaths の中でも読み込みを許可するパス（例: 添付の保存先 .state/inbox） */
  readOverrides: string[];
  /** 読み書きを拒否するパス（ファイルまたはディレクトリ。writeRoots の中は除く） */
  denyPaths: string[];
  /** 実行を許可するスクリプト（絶対パス）。`bun <script> ...` / `python <script> ...` の形だけ通す */
  commandScripts: string[];
  /** 条件なしで許可するツール名 */
  extraTools: string[];
  allowWebSearch: boolean;
  allowWebFetch: boolean;
  /** 相対パスを解決する基準（エージェントの cwd） */
  cwd: string;
};

export type PermissionDecision = { allow: boolean; reason: string };

type ToolCallLike = {
  name?: unknown;
  title?: unknown;
  kind?: unknown;
  locations?: unknown;
  rawInput?: unknown;
};

const INTERPRETERS = new Set(['bun', 'bun.exe', 'python', 'python.exe', 'python3', 'python3.exe', 'py', 'py.exe']);
const READ_NAMES = new Set(['read', 'glob', 'grep', 'list', 'ls', 'view', 'read_file', 'find']);
const EDIT_NAMES = new Set(['write', 'edit', 'patch', 'multiedit', 'apply_patch', 'write_file']);
const EXEC_NAMES = new Set(['shell', 'bash', 'powershell', 'terminal', 'run_command', 'execute']);
const SEARCH_NAMES = new Set(['websearch', 'web_search', 'search_web']);
const FETCH_NAMES = new Set(['webfetch', 'web_fetch', 'fetch', 'read_url_content']);

/** 比較用にパスを正規化する（区切りを / に、Windows では小文字に） */
export function normalizePath(p: string, cwd: string): string {
  const abs = isAbsolute(p) || /^[A-Za-z]:[\\/]/.test(p) ? resolve(p) : resolve(cwd, p);
  let n = abs.replace(/\\/g, '/').replace(/\/+$/, '');
  if (process.platform === 'win32' || /^[A-Za-z]:\//.test(n)) n = n.toLowerCase();
  return n;
}

function isUnder(path: string, root: string): boolean {
  return path === root || path.startsWith(root + '/');
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

/**
 * シェルのコマンド文字列を単語に分ける。危険な記法があれば `error` を返す。
 * - 引用符の外: ; & | < > ` $ ( ) と改行を拒否
 * - ダブルクォートの中: $ と ` を拒否（展開されるため）
 * - シングルクォートの中: 何でも可
 */
export function tokenizeCommand(cmd: string): { tokens: string[] } | { error: string } {
  const tokens: string[] = [];
  let cur = '';
  let hasCur = false;
  let i = 0;
  while (i < cmd.length) {
    const c = cmd[i]!;
    if (c === "'") {
      const end = cmd.indexOf("'", i + 1);
      if (end < 0) return { error: '閉じていないシングルクォート' };
      cur += cmd.slice(i + 1, end);
      hasCur = true;
      i = end + 1;
      continue;
    }
    if (c === '"') {
      let j = i + 1;
      let buf = '';
      while (j < cmd.length && cmd[j] !== '"') {
        const d = cmd[j]!;
        if (d === '$' || d === '`') return { error: `ダブルクォート内の ${d}` };
        if (d === '\\' && j + 1 < cmd.length && (cmd[j + 1] === '"' || cmd[j + 1] === '\\')) {
          buf += cmd[j + 1];
          j += 2;
          continue;
        }
        buf += d;
        j += 1;
      }
      if (j >= cmd.length) return { error: '閉じていないダブルクォート' };
      cur += buf;
      hasCur = true;
      i = j + 1;
      continue;
    }
    if (c === ' ' || c === '\t') {
      if (hasCur) tokens.push(cur);
      cur = '';
      hasCur = false;
      i += 1;
      continue;
    }
    if (';&|<>`$()\r\n'.includes(c)) {
      return { error: `記号 ${JSON.stringify(c)}` };
    }
    cur += c;
    hasCur = true;
    i += 1;
  }
  if (hasCur) tokens.push(cur);
  return { tokens };
}

function decideCommand(cmd: string, cwd: string, policy: PermissionPolicy): PermissionDecision {
  const t = tokenizeCommand(cmd.trim());
  if ('error' in t) return { allow: false, reason: `使えない記法（${t.error}）` };
  const tokens = t.tokens;
  if (tokens.length < 2) return { allow: false, reason: '許可されていないコマンド' };
  const interp = basename(tokens[0]!.replace(/\\/g, '/')).toLowerCase();
  if (!INTERPRETERS.has(interp)) return { allow: false, reason: `許可されていないコマンド（${tokens[0]}）` };
  let idx = 1;
  if (interp.startsWith('bun')) {
    if (tokens[idx] === 'run') idx += 1;
  } else {
    // python のオプション（-X utf8 / -u / -I / -B）だけ読み飛ばす
    while (idx < tokens.length && tokens[idx]!.startsWith('-')) {
      const opt = tokens[idx]!;
      if (opt === '-X') {
        idx += 2;
      } else if (opt === '-u' || opt === '-I' || opt === '-B' || /^-X\S+$/.test(opt)) {
        idx += 1;
      } else {
        return { allow: false, reason: `許可されていない python オプション（${opt}）` };
      }
    }
  }
  const script = tokens[idx];
  if (!script) return { allow: false, reason: 'スクリプトの指定がない' };
  const scriptPath = normalizePath(script, cwd);
  const ok = policy.commandScripts.some((s) => normalizePath(s, policy.cwd) === scriptPath);
  if (!ok) return { allow: false, reason: `許可されていないスクリプト（${script}）` };
  return { allow: true, reason: `スクリプト ${basename(scriptPath)}` };
}

function collectPaths(tc: ToolCallLike): string[] {
  const out: string[] = [];
  if (Array.isArray(tc.locations)) {
    for (const loc of tc.locations) {
      if (typeof loc === 'object' && loc !== null) {
        const p = str((loc as Record<string, unknown>).path);
        if (p) out.push(p);
      }
    }
  }
  if (out.length === 0 && typeof tc.rawInput === 'object' && tc.rawInput !== null) {
    const ri = tc.rawInput as Record<string, unknown>;
    for (const key of ['path', 'filePath', 'file_path', 'absolutePath', 'directory', 'dir']) {
      const p = str(ri[key]);
      if (p) out.push(p);
    }
  }
  return out;
}

function decidePaths(paths: string[], write: boolean, policy: PermissionPolicy): PermissionDecision {
  const targets = paths.length > 0 ? paths : [policy.cwd];
  const writeRoots = policy.writeRoots.map((r) => normalizePath(r, policy.cwd));
  const readRoots = policy.readRoots.map((r) => normalizePath(r, policy.cwd));
  const deny = policy.denyPaths.map((r) => normalizePath(r, policy.cwd));
  const overrides = policy.readOverrides.map((r) => normalizePath(r, policy.cwd));
  for (const raw of targets) {
    const p = normalizePath(raw, policy.cwd);
    const inWrite = writeRoots.some((r) => isUnder(p, r));
    if (write) {
      if (!inWrite) return { allow: false, reason: `書き込み先が許可範囲の外（${raw}）` };
      continue;
    }
    if (inWrite || overrides.some((r) => isUnder(p, r))) continue;
    if (deny.some((d) => isUnder(p, d))) return { allow: false, reason: `読めない場所（${raw}）` };
    if (!readRoots.some((r) => isUnder(p, r))) return { allow: false, reason: `読み込み先が許可範囲の外（${raw}）` };
  }
  return { allow: true, reason: write ? '書き込み' : '読み込み' };
}

/** 1 件の権限確認を判定する */
export function decidePermission(toolCall: unknown, policy: PermissionPolicy): PermissionDecision {
  if (policy.mode === 'allow-all') return { allow: true, reason: 'allow-all' };
  const tc = (typeof toolCall === 'object' && toolCall !== null ? toolCall : {}) as ToolCallLike;
  const name = (str(tc.name) ?? '').toLowerCase();
  const kind = (str(tc.kind) ?? '').toLowerCase();
  const ri = (typeof tc.rawInput === 'object' && tc.rawInput !== null ? tc.rawInput : {}) as Record<string, unknown>;

  if (name && policy.extraTools.map((t) => t.toLowerCase()).includes(name)) {
    return { allow: true, reason: `許可済みツール ${name}` };
  }
  if (SEARCH_NAMES.has(name)) {
    return policy.allowWebSearch ? { allow: true, reason: 'Web 検索' } : { allow: false, reason: 'Web 検索は無効' };
  }
  if (FETCH_NAMES.has(name) || kind === 'fetch') {
    return policy.allowWebFetch ? { allow: true, reason: 'Web 取得' } : { allow: false, reason: 'Web 取得（サイトの中身の取得）は無効' };
  }
  if (EXEC_NAMES.has(name) || kind === 'execute') {
    const cmd = str(ri.command) ?? str(ri.cmd) ?? str(ri.CommandLine) ?? str(tc.title);
    if (!cmd) return { allow: false, reason: 'コマンドが読み取れない' };
    const cwd = str(ri.cwd) ?? policy.cwd;
    return decideCommand(cmd, cwd, policy);
  }
  if (EDIT_NAMES.has(name) || kind === 'edit' || kind === 'delete' || kind === 'move') {
    return decidePaths(collectPaths(tc), true, policy);
  }
  if (READ_NAMES.has(name) || kind === 'read' || kind === 'search') {
    return decidePaths(collectPaths(tc), false, policy);
  }
  return { allow: false, reason: `許可リストにないツール（${name || kind || '不明'}）` };
}

/** 許可リスト用の既定ポリシーを組み立てる */
export function buildPermissionPolicy(opts: {
  mode: PermissionMode;
  repoRoot: string;
  workspace: string;
  cwd: string;
  extraCommands?: string[];
  extraWrite?: string[];
  extraRead?: string[];
  extraTools?: string[];
  allowWebSearch?: boolean;
  allowWebFetch?: boolean;
}): PermissionPolicy {
  const ws = (p: string): string => (isAbsolute(p) || /^[A-Za-z]:[\\/]/.test(p) ? p : resolve(opts.workspace, p));
  return {
    mode: opts.mode,
    readRoots: [opts.workspace, opts.repoRoot, opts.cwd, ...(opts.extraRead ?? []).map(ws)],
    writeRoots: [resolve(opts.repoRoot, '.state/work'), ...(opts.extraWrite ?? []).map(ws)],
    readOverrides: [resolve(opts.repoRoot, '.state/inbox')],
    denyPaths: [
      resolve(opts.repoRoot, '.env'),
      resolve(opts.repoRoot, '.state'),
      resolve(opts.repoRoot, '.git'),
      resolve(opts.workspace, '.env'),
      resolve(opts.workspace, '.git'),
      resolve(opts.workspace, 'Context/cache'),
    ],
    commandScripts: [resolve(opts.repoRoot, 'scripts/tool.ts'), ...(opts.extraCommands ?? []).map(ws)],
    extraTools: opts.extraTools ?? [],
    allowWebSearch: opts.allowWebSearch ?? true,
    allowWebFetch: opts.allowWebFetch ?? false,
    cwd: opts.cwd,
  };
}

/** allowlist のとき、OpenCode にすべての操作を確認させる設定（子プロセスの環境変数） */
export const OPENCODE_ASK_ALL_CONFIG = JSON.stringify({ permission: { '*': 'ask' } });
