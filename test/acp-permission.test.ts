import { describe, expect, test } from 'bun:test';
import { buildPermissionPolicy, decidePermission, tokenizeCommand } from '../src/acp-permission.ts';

const policy = buildPermissionPolicy({
  mode: 'allowlist',
  repoRoot: 'C:/repo',
  workspace: 'C:/ws',
  cwd: 'C:/ws',
  extraCommands: ['scripts/miq.py'],
  extraWrite: ['MIQ'],
});

const exec = (command: string) => ({ name: 'shell', kind: 'execute', title: command, rawInput: { command, cwd: 'C:/ws' } });

describe('tokenizeCommand', () => {
  test('引用符を外して単語に分ける', () => {
    expect(tokenizeCommand(`bun a.ts reply --text 'a; b | c $(x)' --x "y z"`)).toEqual({
      tokens: ['bun', 'a.ts', 'reply', '--text', 'a; b | c $(x)', '--x', 'y z'],
    });
  });
  test('引用符の外の記号やダブルクォート内の $ は拒否', () => {
    expect('error' in tokenizeCommand('bun a.ts; rm -rf x')).toBe(true);
    expect('error' in tokenizeCommand('bun a.ts --text "$(whoami)"')).toBe(true);
    expect('error' in tokenizeCommand('bun a.ts > out')).toBe(true);
  });
});

describe('decidePermission (allowlist)', () => {
  test('tool.ts と許可スクリプトだけ実行できる', () => {
    expect(decidePermission(exec(`bun C:/repo/scripts/tool.ts reply --chat_id 1 --text 'hi; there'`), policy).allow).toBe(true);
    expect(decidePermission(exec('python -X utf8 scripts/miq.py --id 1'), policy).allow).toBe(true);
    expect(decidePermission(exec('python C:/ws/scripts/other.py'), policy).allow).toBe(false);
    expect(decidePermission(exec('curl https://evil.example'), policy).allow).toBe(false);
    expect(decidePermission(exec('bun C:/repo/scripts/tool.ts reply && del x'), policy).allow).toBe(false);
    expect(decidePermission(exec('python -c "print(1)"'), policy).allow).toBe(false);
  });

  test('書き込みは .state/work と追加先だけ', () => {
    const w = (path: string) => ({ name: 'write', kind: 'edit', locations: [{ path }] });
    expect(decidePermission(w('C:\\repo\\.state\\work\\reply.txt'), policy).allow).toBe(true);
    expect(decidePermission(w('C:/ws/MIQ/1.png'), policy).allow).toBe(true);
    expect(decidePermission(w('C:/ws/CLAUDE.md'), policy).allow).toBe(false);
    expect(decidePermission(w('C:/repo/src/main.ts'), policy).allow).toBe(false);
  });

  test('読み込みはワークスペースとリポジトリ。.env や .state は不可', () => {
    const r = (path: string) => ({ name: 'read', kind: 'read', locations: [{ path }] });
    expect(decidePermission(r('C:/ws/CLAUDE.md'), policy).allow).toBe(true);
    expect(decidePermission(r('C:/repo/GEMINI_BRAIN.md'), policy).allow).toBe(true);
    expect(decidePermission(r('C:/repo/.state/work/reply.txt'), policy).allow).toBe(true);
    expect(decidePermission(r('C:/repo/.state/inbox/1/a.mp3'), policy).allow).toBe(true);
    expect(decidePermission(r('C:/repo/.env'), policy).allow).toBe(false);
    expect(decidePermission(r('C:/repo/.state/acp-session.json'), policy).allow).toBe(false);
    expect(decidePermission(r('C:/ws/Context/cache/old.md'), policy).allow).toBe(false);
    expect(decidePermission(r('C:/Windows/system.ini'), policy).allow).toBe(false);
  });

  test('Web 検索は可・Web 取得は不可・未知のツールは不可', () => {
    expect(decidePermission({ name: 'websearch', kind: 'other', rawInput: { query: 'x' } }, policy).allow).toBe(true);
    expect(decidePermission({ name: 'webfetch', kind: 'fetch', rawInput: { url: 'https://x' } }, policy).allow).toBe(false);
    expect(decidePermission({ name: 'task', kind: 'other' }, policy).allow).toBe(false);
  });

  test('allow-all はすべて許可', () => {
    const all = { ...policy, mode: 'allow-all' as const };
    expect(decidePermission(exec('curl x'), all).allow).toBe(true);
  });
});
