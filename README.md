# discord-agent

`discord.js` で単体動作する Bun + TypeScript 製の Discord bot です。応答を作る頭脳は `claude`・`webhook`・`acp` の 3 モードから選べます。チャンネルやアカウント単位のアクセス制御、長いメッセージの自動分割、添付ファイルの送受信、履歴取得、定期巡回、日誌、話題集めに対応しています。

bot の人格やルール、スキルはこのリポジトリに含めず、環境変数 `BOT_WORKSPACE` で指定するワークスペースディレクトリに配置します。

> [!WARNING]
> **同じボットトークンで Claude Code の Discord プラグインと同時起動しないでください。**
> `claude` モードでは `settingSources: ['project', 'local']` を指定してグローバル設定を読まないようにしていますが、同じトークンを使う別クライアントが同時に動いているとメッセージの二重受信や二重応答が起きます。起動前に他プロセスを停止してください。

> [!CAUTION]
> **`BOT_PERMISSION_MODE=bypassPermissions`（`claude` モードの既定値）では、承認プロンプトなしでワークスペース内のファイル編集やシェルコマンドが実行されます。**
> `config.json` には信頼できるチャンネルとメンバーだけを登録し、必要に応じて `default` や `acceptEdits` へ切り替えてください。

## 必要環境

- [Bun](https://bun.sh/) 1.3 以上
- Discord Bot トークン（[Discord Developer Portal](https://discord.com/developers/applications) で発行し、**MESSAGE CONTENT INTENT** を有効化）
- ワークスペース用ディレクトリ（空でも起動する。`claude` モードでは配下の `CLAUDE.md` や `.claude/skills/` を自動で読む）
- `claude` モードで使う場合の Claude Agent SDK 認証環境（ログイン済みの Claude Code または `ANTHROPIC_API_KEY`）
- `acp` モードで使う場合の ACP 対応エージェント（Antigravity、Gemini CLI、Claude Code、OpenCode、Codex 等）

## セットアップ

1. 依存パッケージをインストールします。
   ```bash
   bun install
   ```
2. `.env.example` を `.env` にコピーし、`DISCORD_BOT_TOKEN` にボットトークン、`BOT_WORKSPACE` にワークスペースのパスを設定します。
   ```bash
   cp .env.example .env
   ```
3. `config.example.json` を `config.json` にコピーし、許可するチャンネル ID・DM 許可 ID・管理者 ID（`modeAdmins`）を設定します。
   ```bash
   cp config.example.json config.json
   ```
   Claude Code の Discord プラグインで使っていた `access.json`（既定 `~/.claude/channels/discord/access.json`）から変換したい場合は、`bun scripts/import-access.ts [access.json のパス] [--force]` を実行します。
4. bot を起動します。
   ```bash
   bun run start
   ```
   `bun src/main.ts` でも同じ処理を実行できます。

## 頭脳モード（`BOT_BRAIN`）

環境変数 `BOT_BRAIN` で、応答を生成する仕組みを切り替えます。

### `claude` モード（既定）

`@anthropic-ai/claude-agent-sdk` の `query()` を `BOT_WORKSPACE` で常駐実行します。受信メッセージは内蔵 MCP サーバー `plugin_discord_discord` を通じてモデルに渡され、モデルがツールを呼んで返信やリアクションを実行します。

セッション ID は `<stateDir>/session.json` に保存され、再起動やエラー復旧時に再開します。初回起動時だけ新しいセッションを始めたい場合は `BOT_FRESH_SESSION=1` を指定します。

### `webhook` モード

bot プロセス自体は LLM を呼び出さず、Discord の送受信・アクセス制御・ローカル HTTP ツールサーバー（`127.0.0.1:<port>`）・定期巡回（`BOT_PATROL_MINUTES`）・定時日誌（`BOT_JOURNAL_TIME`）を担当します。受信メッセージや巡回スナップショット、日誌依頼は `<stateDir>/pending/` に JSON で保存し、`BOT_WEBHOOK_URL` へ POST で起床通知を送ります。

外部エージェントは `bun scripts/take.ts` で受信を 1 件ずつ取り出し、`bun scripts/tool.ts` で返信や各種操作を実行します。`bun scripts/take.ts --wait <秒>`（上限 300 秒）の待ち受け中は `<stateDir>/resident.json` に心拍が記録され、bot は心拍が新しい間 webhook 通知を省きます。外部エージェント向け指示書のひな形は [GEMINI_BRAIN.md](GEMINI_BRAIN.md) にあります。

### `acp` モード

bot が ACP（Agent Client Protocol）対応エージェントを子プロセスとして起動し、改行区切りの JSON-RPC 2.0 over stdio で 1 つのセッションを維持します。着信・日誌・巡回をキューで直列に処理し、着信が複数溜まったときは最大 5 件まとめて `session/prompt` を送ります。エージェントはローカル HTTP ツールサーバー経由で `scripts/tool.ts` を実行して Discord を操作します。

権限確認（`session/request_permission`）は、既定の `BOT_ACP_PERMISSION=allowlist` で許可リストと照合し、条件に合わない操作を拒否します。すべて自動許可したい場合のみ `BOT_ACP_PERMISSION=allow-all` を指定します。

セッション ID は `<stateDir>/acp-session.json` に保存され、エージェントが `session/resume` または `session/load` に対応していれば再起動後も会話を引き継ぎます（`BOT_FRESH_SESSION=1` で初回のみ新規開始）。子プロセスが終了した場合は間隔を空けて再起動します。

稼働中に `scripts/tool.ts list_models` と `set_model` でモデルを切り替えられます。`set_model` は `modeAdmins` のアカウントが送ったメッセージからの指示だけを受け付け、選んだモデル ID を `<stateDir>/acp-model.json` に保存します。`BOT_ACP_EFFORT` を設定している場合、エージェントが `configOptions` に思考レベル項目を返すときに限り、起動時とモデル切り替え後に適用します。

代表的な ACP エージェントの `BOT_ACP_COMMAND` の例です。

| エージェント | `BOT_ACP_COMMAND` の例 |
| --- | --- |
| Antigravity | `agy acp` |
| Gemini CLI | `gemini --experimental-acp` |
| Claude Code | `npx -y @agentclientprotocol/claude-agent-acp` |
| OpenCode | `opencode acp` |

Discord に接続せず ACP エージェント単体の疎通を確かめるには、`BOT_ACP_COMMAND="agy acp" bun scripts/acp-smoke.ts` を実行します。

## 環境変数

| 変数名 | 必須 | 既定値 | 説明 |
| --- | --- | --- | --- |
| `DISCORD_BOT_TOKEN` | 必須 | — | Discord bot のトークン。`scripts/smoke.ts` と `scripts/acp-smoke.ts` では不要 |
| `BOT_WORKSPACE` | 必須 | — | エージェントに作業させる既存ディレクトリのパス |
| `BOT_BRAIN` | 任意 | `claude` | 頭脳モード。`claude`・`webhook`・`acp` のいずれか |
| `BOT_WEBHOOK_URL` | `webhook` 時必須 | — | `BOT_BRAIN=webhook` のときに起床通知を POST する URL |
| `BOT_MODEL` | 任意 | SDK 既定 | `claude` モードで使用するモデル名 |
| `BOT_PERMISSION_MODE` | 任意 | `bypassPermissions` | `claude` モードの権限モード。`default`・`acceptEdits`・`bypassPermissions`・`plan`・`dontAsk`・`auto` のいずれか |
| `BOT_STATE_DIR` | 任意 | `.state` | セッション情報・受信添付・キュー・ログ等の保存先（以下 `<stateDir>`）。相対パスは `<repo>` 基準 |
| `BOT_CONFIG` | 任意 | `config.json` | 許可設定 JSON ファイルのパス。相対パスは `<repo>` 基準で、変更時は mtime を見て自動再読込する |
| `BOT_FRESH_SESSION` | 任意 | `0`（未設定） | `1` を指定すると初回起動時のみ保存済みセッションを引き継がず新規開始する（`claude` / `acp` モード） |
| `BOT_PATROL_MINUTES` | 任意 | `0` | `webhook` / `acp` モードの定期巡回間隔（分）。`0` または未設定で無効、有効時は `1` 以上 |
| `BOT_ACP_COMMAND` | `acp` 時必須 | — | 子プロセスとして起動する ACP エージェントのコマンド |
| `BOT_ACP_CWD` | 任意 | `BOT_WORKSPACE` | ACP エージェントの作業ディレクトリ。相対パスは `<repo>` 基準 |
| `BOT_ACP_MODEL` | 任意 | エージェント既定 | ACP 起動時に指定するモデル ID。エージェントが返した利用可能一覧に含まれる場合のみ適用する |
| `BOT_ACP_EFFORT` | 任意 | エージェント既定 | 思考の深さ（例 `low`）。エージェントが `configOptions` に `thought_level` または `effort` 項目を返す場合のみ適用し、モデル切り替え後にも再適用する |
| `BOT_ACP_PERMISSION` | 任意 | `allowlist` | ACP の権限確認の扱い。`allowlist` は許可リストに合う操作だけ許可し、OpenCode には `OPENCODE_CONFIG_CONTENT` で全操作の確認を要求する。`allow-all` はすべて許可する |
| `BOT_ACP_ALLOW_COMMANDS` | 任意 | 空 | `scripts/tool.ts` 以外に実行を許可するスクリプト（カンマ区切り、絶対パスまたは `<workspace>` 相対）。`bun` / `python` 経由の実行のみ許可し、`;` `&` `\|` `<` `>` `` ` `` `$` `(` `)` や改行は拒否する |
| `BOT_ACP_ALLOW_WRITE` | 任意 | 空 | `<repo>/.state/work` 以外に書き込みを許可するファイル・ディレクトリ（カンマ区切り、絶対パスまたは `<workspace>` 相対） |
| `BOT_ACP_ALLOW_READ` | 任意 | 空 | `<workspace>`・`<repo>`・`BOT_ACP_CWD` 以外に読み込みを許可するディレクトリ（カンマ区切り、絶対パスまたは `<workspace>` 相対）。`.env`・`.git`・`.state/`（`work` と `inbox` を除く）・`Context/cache` は常に拒否する |
| `BOT_ACP_ALLOW_TOOLS` | 任意 | 空 | 条件なしで許可するツール名（カンマ区切り、例 `invoke_subagent`） |
| `BOT_ACP_ALLOW_WEBSEARCH` | 任意 | `1` | ACP エージェントの Web 検索ツールを許可するか（`0` または `false` で拒否） |
| `BOT_ACP_ALLOW_WEBFETCH` | 任意 | `0` | ACP エージェントの Web ページ取得ツールを許可するか（`0` または `false` 以外で許可） |
| `BOT_ACP_INSTRUCTIONS` | 任意 | `<repo>/GEMINI_BRAIN.md` | 新規セッションの最初に読ませる指示書のパス。相対パスは `<repo>` 基準 |
| `BOT_ACP_PROMPT_TIMEOUT_SEC` | 任意 | `300` | ACP 1 ターンのタイムアウト秒数。超過すると `session/cancel` を送る |
| `BOT_ACP_MAX_TURNS` | 任意 | `200` | ACP セッションを作り直すまでのターン数上限 |
| `BOT_JOURNAL_TIME` | 任意 | `23:55` | `webhook` / `acp` モードで定時日誌を書く毎日の時刻（`HH:MM`、JST）。空文字で無効 |
| `BOT_JOURNAL_ON_EXIT` | 任意 | `1` | `acp` モードで SIGINT / SIGTERM を受けたときに終了前日誌を書いてから終了するか（`0` で無効） |
| `BOT_JOURNAL_EXIT_TIMEOUT_SEC` | 任意 | `120` | 終了前日誌の完了を待つ最大秒数 |
| `BOT_TOPIC_ACP_COMMAND` | 任意 | `opencode acp` | 話題集めの選別に使う ACP エージェントのコマンド。本体とは別セッションで動かし、ツールは一切許可しない |
| `BOT_TOPIC_ACP_MODEL` | 任意 | `opencode/deepseek-v4.1-flash-free` | 話題集めの選別に使うモデル ID |
| `BOT_LOG_FILE` | 任意 | `1` | 標準出力の内容を `<stateDir>/logs/bot-YYYY-MM-DD.log`（JST 日付）にも追記するか（`0` で画面のみ）。ツール 1 回ごとの所要時間や `acp` モードのターン内訳もログに出る |
| `BOT_EMOJI_VIEW` | 任意 | `1` | `view_emoji` と `view_sticker` を使えるか（`0` で無効。`list_emojis` と `list_stickers` は常に使える） |

## `config.json` の設定項目

設定ファイルのひな形は [config.example.json](config.example.json) にあります。

```json
{
  "channels": {
    "123456789012345678": {
      "requireMention": true,
      "allowFrom": ["987654321098765432"]
    },
    "234567890123456789": {
      "requireMention": false,
      "allowFrom": []
    }
  },
  "dmAllowFrom": ["987654321098765432"],
  "allowBots": [],
  "mentionPatterns": ["\\bbot\\b"],
  "replyToMode": "first",
  "chunkMode": "newline",
  "textChunkLimit": 2000,
  "patrolChannels": [],
  "modeAdmins": ["987654321098765432"],
  "topics": {
    "keywords": ["音ゲー", "Mac"],
    "times": ["09:00", "15:00", "21:00"],
    "minLikes": 30,
    "buzzLikes": 1000,
    "maxAgeDays": 7,
    "quietChannel": "234567890123456789",
    "quietMinutes": 180,
    "activeHours": "10:00-23:00"
  }
}
```

| 項目 | 型 | 既定値 | 説明 |
| --- | --- | --- | --- |
| `channels` | `Record<string, ChannelPolicy>` | `{}` | 許可するサーバーチャンネル ID ごとの設定。スレッド内のメッセージは親チャンネル ID で判定する |
| `channels.<id>.requireMention` | `boolean` | `true` | `true` のとき、bot へのメンション・bot の発言への返信・`mentionPatterns` 一致のいずれかに該当した発言だけ受け付ける |
| `channels.<id>.allowFrom` | `string[]` | `[]` | 空でない場合、この配列に含まれるアカウント ID の発言だけ受け付ける。空なら全員許可 |
| `dmAllowFrom` | `string[]` | `[]` | DM の送受信を許可するアカウント ID の配列。空なら DM を受け付けない |
| `allowBots` | `string[]` | `[]` | 発言を受け付ける他 bot のアカウント ID 一覧。bot 自身の発言は常に無視する |
| `mentionPatterns` | `string[]` | `[]` | 本文が一致したときにメンション扱いとする正規表現文字列（大文字小文字を区別しない。不正な正規表現は無視） |
| `ackReaction` | `string` | 未設定 | 受信メッセージを受け付けた際にすぐ付ける絵文字リアクション。Unicode 絵文字またはカスタム絵文字文字列を指定する（失敗時は無視） |
| `replyToMode` | `'off' \| 'first' \| 'all'` | `'first'` | `reply` で `reply_to` を渡したとき、返信参照を付けない（`off`）・最初のチャンクだけ付ける（`first`）・全チャンクに付ける（`all`）を指定する |
| `chunkMode` | `'length' \| 'newline'` | `'newline'` | 送信メッセージの分割方法。`newline` は段落区切り・改行・空白の位置を優先して分割し、分割位置の改行を除く |
| `textChunkLimit` | `number` | `2000` | 1 メッセージあたりの最大文字数（`1`〜`2000` に丸める） |
| `patrolChannels` | `string[]` | `[]` | 定期巡回（`BOT_PATROL_MINUTES`）と日誌の対象とするチャンネル ID の配列。空なら `channels` の全キーを対象にする（指定時は `channels` にも含まれる ID のみ有効） |
| `modeAdmins` | `string[]` | `[]` | `set_state` による状態切り替えと、`set_model` による ACP モデル切り替えを許可する Discord アカウント ID の配列 |
| `topics` | `object` | 未設定 | 話題集め（ネタ帳、`acp` モードのみ）の設定。詳細は「話題集め（ネタ帳）と X 参照」に記載 |

> [!NOTE]
> `list_members` でサーバーのメンバー一覧を取得するには、Discord Developer Portal で **SERVER MEMBERS INTENT** を有効にする必要があります。Gateway 接続自体は `GuildMembers` intent を使わないため、未許可のままでも bot は起動します。

## 応答と表示の機能

### リンクのプレビュー

Discord がメッセージに付けた埋め込み（サイト名・タイトル・説明）を、受信内容と履歴に `[リンク: ...]` の形式で添えます。URL を含む発言は、プレビューが付くまで最大 3 秒待ってから頭脳へ渡します。bot はリンク先の中身自体を取得しません。

### ステッカーとカスタム絵文字

受信内容と履歴に `[ステッカー: 名前 (id: ...)]` を添えます。`list_stickers` と `list_emojis` でサーバー内の一覧を取得でき、`view_sticker` と `view_emoji` で画像を `<stateDir>/inbox/` に保存して確認できます（`BOT_EMOJI_VIEW=0` で画像保存のみ無効化）。`reply` の `stickers`（CLI は `--sticker`）で最後の 1 通に最大 3 個までステッカーを添付できます。

### ステータス表示

`set_status` でカスタムステータスやアクティビティ種別、オンライン状態を変更します。最後の設定は `<stateDir>/presence.json` に保存され、次回起動時に復元されます。

### 分割送信

`reply` で `split`（CLI は `--split 1`）を指定すると、本文を空行ごとに最大 3 通へ分け、入力中表示を出しながら 0.8〜3 秒の間を空けて順に送信します。

### 編集・削除の通知

`BOT_PATROL_MINUTES` が有効なとき、bot のキャッシュにある許可済みサーバーチャンネルの他者発言が編集または削除されると、次の巡回でそのチャンネルの履歴末尾に添えます。新着発言が無くても、編集・削除があったチャンネルは巡回対象に含めます。

## 話題集め（ネタ帳）と X 参照

`acp` モードで `config.json` の `topics.keywords` に関心語を設定すると、1 日数回（`topics.times`、JST）話題を集めて `<stateDir>/topics.json` に保存します。

1. Yahoo!リアルタイム検索の人気順で、関心語ごとに直近 `maxAgeDays` 日の投稿を最大 20 件取得します。公開仕様ではない API を参照するため、取得に失敗しても処理を飛ばすだけで bot 本体は停止しません。**関心語はそのまま外部へ送られるため、個人情報や内輪の固有名詞を避け、一般的な語だけを書いてください。**
2. センシティブ投稿、`#PR` 等の宣伝、いいね数が `minLikes` 未満の投稿、過去に選別へ回した投稿を機械的に除きます。
3. 本体とは別の ACP セッション（`BOT_TOPIC_ACP_COMMAND` / `BOT_TOPIC_ACP_MODEL`）を起動し、最大 5 件の話題を JSON で選ばせます。選別セッションではツールを一切許可せず、URL はモデルに書かせず元データから bot が付けます。
4. 巡回の末尾に未使用の話題の見出しを最大 5 件添えます。頭脳は `list_topics` で詳細を確認し、使った話題を `use_topic` で使用済みにします。いいね数が `buzzLikes` 以上の話題だけ URL を貼ってよい扱いです。

`quietChannel` を設定している場合、`activeHours` の時間帯に `quietMinutes` 分以上発言がなく、最後の発言が bot 自身でなければ、1 日 1 回まで頭脳へ話題振りを依頼します。実際に発言するかどうかは頭脳が判断します。

`config.json` の `topics` には次の項目を設定できます。

| 項目 | 既定値 | 説明 |
| --- | --- | --- |
| `keywords` | `[]` | 検索に送る関心語。空配列なら無効 |
| `times` | `["09:00", "15:00", "21:00"]` | 収集する時刻（JST、`HH:MM`）。予定時刻から 1 時間以内なら実行し、起動時に前回から 8 時間以上経過していればすぐ 1 回収集する |
| `minLikes` | `30` | このいいね数未満の投稿を除外する |
| `buzzLikes` | `1000` | このいいね数以上をバズ扱い（URL を貼ってよい）にする |
| `maxAgeDays` | `7` | 取得対象とする期間と、話題を保持する日数 |
| `quietChannel` | 未設定 | 静かなときに話題を振ってよいチャンネル ID。未指定なら振らない |
| `quietMinutes` | `180` | 最後の発言からこの分数が経過したら静かとみなす |
| `activeHours` | `"10:00-23:00"` | 静かなときの話題振りを行う時間帯（JST、`HH:MM-HH:MM`） |

### 会話中の X 検索とアカウント参照

`webhook` / `acp` モードでは、会話中に `scripts/tool.ts` から X の情報を直接引けます。`search_x` は Yahoo!リアルタイム検索を人気順または新着順で最大 20 件取得し、`topics` が未設定でも使えます。`x_profile` と `x_posts` は認証不要の FxTwitter API で特定アカウントのプロフィールと最近の投稿（最大 20 件）を取得します。いずれもセンシティブ投稿を除外し、3 ツール合わせて 10 分間に 10 回までの回数制限があります。

## 日誌機能

`webhook` / `acp` モードでは、巡回対象チャンネル（`patrolChannels`、未設定時は `channels` 全体）の直近発言を集め、頭脳が `write_journal` ツールで `<workspace>/Context/日誌/YYYY-MM-DD.md` に記録します（`claude` モードでは無効）。

定時日誌は `BOT_JOURNAL_TIME`（既定 `23:55`、JST）に実行します。前回の記録時刻（`<stateDir>/journal-last.json` の `at`、無ければ当日の JST 0 時）より後に新規発言があるときだけ依頼を出します。スリープ等で定時を過ぎた場合、1 時間以内なら復帰時に実行し、1 時間超遅れたらその日は飛ばします。空文字を設定すると無効になります。

`acp` モードでは、新しいセッションの準備ターン（準備に失敗したときは最初の 1 件）に、直近 3 日分の日誌を 1 日あたり末尾 6000 字まで添付します。

`acp` モードで `BOT_JOURNAL_ON_EXIT=1`（既定）のとき、SIGINT または SIGTERM を受けると巡回と新規受信を止めて終了前日誌をキューに入れ、完了まで最大 `BOT_JOURNAL_EXIT_TIMEOUT_SEC` 秒（既定 `120`）待ってから終了します。新規発言が 0 件なら待たずに終了し、待機中にもう一度シグナルを送ると即座に終了します。

## ツール一覧

`claude` モードでは内蔵 MCP サーバー `plugin_discord_discord` から、`webhook` / `acp` モードではローカル HTTP ツールサーバー経由の `bun scripts/tool.ts <ツール名> --引数 値 ...` から各ツールを呼び出します。`scripts/tool.ts` では `--files` と `--sticker`（内部の引数名は `stickers`）を複数回指定でき、`reply`・`edit_message`・`write_journal` では本文をファイルから読み込む `--text-file <path>` も使えます。

### Discord 操作ツール（全モード共通）

| ツール名 | 主な引数 | 用途 | 制限・補足 |
| --- | --- | --- | --- |
| `reply` | `chat_id`, `text`, `reply_to`, `files`, `split`, `stickers`（CLI は `--sticker`） | メッセージ送信・返信 | `textChunkLimit` に従い自動分割。添付は最初の 1 通に最大 10 個・各 25MB まで（`.env`・`config.json`・`inbox/` 外の `<stateDir>` 内ファイルは不可）。ステッカーは最後の 1 通に最大 3 個まで |
| `react` | `chat_id`, `message_id`, `emoji` | 絵文字リアクション追加 | 許可済みチャンネルのみ対象 |
| `edit_message` | `chat_id`, `message_id`, `text` | bot 自身の発言を編集 | 許可済みチャンネルのみ対象 |
| `download_attachment` | `chat_id`, `message_id` | 添付ファイルを `<stateDir>/inbox/` へ保存 | 1 ファイル最大 25MB |
| `fetch_messages` | `channel`, `limit` | チャンネルの直近履歴を取得 | 既定 20 件、最大 100 件（Discord bot 向け検索 API はなし） |
| `list_members` | `channel`, `user_id`, `limit` | サーバーメンバー一覧または指定 1 人を取得 | サーバー内チャンネル専用。既定 100 件、最大 1000 件。一覧には SERVER MEMBERS INTENT が必要（`user_id` 指定の単体取得は不要） |
| `list_emojis` | `channel` | サーバーのカスタム絵文字一覧を取得 | サーバー内チャンネル専用 |
| `view_emoji` | `emoji` | カスタム絵文字画像を `<stateDir>/inbox/` に保存 | `<:name:id>` または ID を指定。`BOT_EMOJI_VIEW=0` で無効 |
| `list_stickers` | `channel` | サーバーのステッカー一覧を取得 | サーバー内チャンネル専用 |
| `view_sticker` | `sticker` | ステッカー画像を `<stateDir>/inbox/` に保存 | ステッカー ID を指定。Lottie 形式は非対応。`BOT_EMOJI_VIEW=0` で無効 |
| `set_status` | `text`, `type`, `status` | ステータス表示とオンライン状態を変更 | `text` は最大 128 字（空文字で解除）。`type` は `custom` / `playing` / `listening` / `watching` / `competing`、`status` は `online` / `idle` / `dnd` |

### ワークスペース・X・管理ツール（`webhook` / `acp` モードの `tool.ts` 専用）

| ツール名 | 主な引数 | 用途 | 制限・補足 |
| --- | --- | --- | --- |
| `set_state` | `chat_id`, `message_id`, `key`, `value` | `<workspace>/現在の状態.md` の指定キーを更新 | 指示メッセージの送信者が `modeAdmins` に含まれる場合のみ実行可。`value` は 1 行・200 字まで。キーが `ペルソナ` のときは `<workspace>/ペルソナ/<名前>.md` の存在を確認 |
| `add_person` | `name`, `user_id`, `description` | `<workspace>/Context/人物一覧.csv` に新規行を追加 | `user_id` は数字の Discord ID または `不明`。重複 ID・名前は拒否。名前 50 字・解説 400 字まで |
| `note_person` | `user_id`, `note` | `<workspace>/Context/人物一覧.csv` の既存人物へ追記 | `user_id` は数字の Discord ID。JST 日付を自動付与。`note` は 1 行・150 字まで |
| `write_journal` | `text`, `date` | `<workspace>/Context/日誌/YYYY-MM-DD.md` へ追記 | `text` は 1〜6000 字。`date` 省略時は JST 当日（未来日は不可） |
| `search_x` | `query`, `order`, `limit` | Yahoo!リアルタイム検索で X の投稿を検索 | `query` は 100 字まで、`order` は `top`（既定）/ `latest`、`limit` は既定 10・最大 20。センシティブ除外。X 系 3 ツール合計で 10 分間に 10 回まで |
| `x_profile` | `account` | X アカウントのプロフィールを取得 | `@name`、`name`、プロフィール URL に対応（FxTwitter API）。回数制限は `search_x` と共通 |
| `x_posts` | `account`, `limit` | X アカウントの最近の投稿を取得 | `limit` は既定 10・最大 20。センシティブ除外。回数制限は `search_x` と共通 |
| `list_topics` | なし | `<stateDir>/topics.json` の未使用の話題一覧を表示 | 自動収集は `acp` モードのみ |
| `use_topic` | `id` | 指定した話題 ID を使用済みにする | `<stateDir>/topics.json` を更新 |
| `list_models` | なし | 現在のモデルと利用可能なモデル ID 一覧を表示 | `acp` モード専用 |
| `set_model` | `chat_id`, `message_id`, `model` | 使用するモデルを切り替え | `acp` モード専用。指示メッセージの送信者が `modeAdmins` に含まれる場合のみ実行可 |

## テストと動作確認

型チェックは `bun run check`（`tsc --noEmit`）、単体テストは `bun test` で実行します。

Discord に接続せず `claude` モードのワークスペース構成（`CLAUDE.md` の読み込み・スキル解決・ダミー MCP ツール登録）だけを確かめるときは、`BOT_WORKSPACE` を設定したうえで `bun run smoke` を実行します（`DISCORD_BOT_TOKEN` は不要）。ACP エージェント単体の疎通確認には `BOT_ACP_COMMAND="agy acp" bun scripts/acp-smoke.ts` を使います。

## ライセンス

[MIT License](LICENSE)
