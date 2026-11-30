# discord-agent

`discord.js` を使って単体で動作する Discord ボットです。
3 つの頭脳モード（Claude Agent SDK による自律セッション / webhook + 外部エージェント連携 / ACP）に対応し、チャンネル・メンバー単位のアクセス制御、メッセージ分割送信、添付ファイルのダウンロード・送信、履歴取得などの機能を備えています。

bot の人格やスキル・ルールはリポジトリ本体ではなく、環境変数 `BOT_WORKSPACE` で指定する任意のワークスペースディレクトリに配置します。

> [!WARNING]
> **Claude Code 側の Discord プラグインと同時に動かさないでください**
> 本ボットは `claude` モード時に `settingSources: ['project', 'local']` を指定してグローバル設定を読み込まないようにしていますが、同じボットトークンで別クライアント（Claude Code の Discord プラグインなど）を同時に起動するとメッセージの二重受信・二重応答が発生します。同じトークンを使う他プロセスは停止してください。

> [!CAUTION]
> **`BOT_PERMISSION_MODE=bypassPermissions` の注意**
> 既定値の `BOT_PERMISSION_MODE=bypassPermissions` では、承認プロンプトなしでワークスペース内のファイル編集やシェルコマンド実行が許可されます。信頼できるチャンネル・メンバーのみを `config.json` に登録し、必要に応じて `default` や `acceptEdits` などより制限の強いモードを検討してください。

---

## 必要環境

- [Bun](https://bun.sh/) 1.3 以上
- Discord Bot トークン（[Discord Developer Portal](https://discord.com/developers/applications) で発行し、**MESSAGE CONTENT INTENT** を有効化）
- ワークスペース用ディレクトリ（空でも可。`CLAUDE.md` や `.claude/skills/` を置くと `claude` モードで自動読込されます）
- `claude` モードを使う場合: Claude Agent SDK が利用できる認証環境（Claude Code のログイン済み環境や `ANTHROPIC_API_KEY` など）
- `ACP` モードを使う場合: ACP が利用できるサービス（Claude Code, Codex, Antigravity, OpenCode等）

---

## セットアップ

1. 依存関係をインストールします。
   ```bash
   bun install
   ```
2. `.env.example` をコピーして `.env` を作成し、少なくとも `DISCORD_BOT_TOKEN` と `BOT_WORKSPACE` を設定します。
   ```bash
   cp .env.example .env
   ```
   - `DISCORD_BOT_TOKEN`: Discord Developer Portal で取得したボットトークン
   - `BOT_WORKSPACE`: エージェントに作業させるワークスペースディレクトリのパス
3. `config.example.json` をコピーして `config.json` を作成し、許可するチャンネル ID・DM 許可 ID・モード管理者の ID などを設定します。
   ```bash
   cp config.example.json config.json
   ```
   > **補足（Claude Code Discord プラグインからの移行）**: 既存の `access.json`（既定: `~/.claude/channels/discord/access.json`）から変換したい場合は `bun scripts/import-access.ts [access.json のパス] [--force]` も利用できます。
4. ボットを起動します。
   ```bash
   bun run start
   ```
   （または `bun src/main.ts`）

---

## 3 つの頭脳モード（`BOT_BRAIN`）

`BOT_BRAIN` 環境変数で応答を生成する頭脳を切り替えられます。

### 1. Claude Agent SDK モード（`BOT_BRAIN=claude`、既定）

- `@anthropic-ai/claude-agent-sdk` の `query()` を `BOT_WORKSPACE` をカレントディレクトリとして常駐実行します。
- 受信メッセージはインプロセス MCP サーバー（`plugin_discord_discord`）経由でモデルに渡され、応答・リアクション・履歴取得などを行います。
- セッション ID は `.state/session.json` に保存され、再起動やエラー復旧時に自動再開します（`BOT_FRESH_SESSION=1` で初回のみ新規開始）。

### 2. webhook + 外部エージェントモード（`BOT_BRAIN=webhook`）

- bot プロセス自体は LLM を呼ばず、Discord の送受信・アクセス制御・ローカル HTTP ツールサーバー（`127.0.0.1:<port>`）・定期巡回（`BOT_PATROL_MINUTES`）を担当します。
- 受信メッセージや巡回スナップショットは `.state/pending/` に JSON として保存され、`BOT_WEBHOOK_URL` へ通知（`POST`）を送ります。
- 外部エージェント（例: T3 Code の予約タスクで動く Gemini など）は `scripts/take.ts` で受信を 1 件ずつ取り出し、`scripts/tool.ts` 経由で返信や各種操作を実行します。
- `take.ts --wait <秒>` で待ち受け中は `.state/resident.json` に心拍が記録され、その間の冗長な webhook 通知を省略します。
- 外部エージェントに与える指示書のひな形は [GEMINI_BRAIN.md](GEMINI_BRAIN.md) を参照してください。

### 3. ACP モード（`BOT_BRAIN=acp`）

- ACP（Agent Client Protocol）対応のエージェントを bot 自身が子プロセスとして起動し、1 つのセッションを開いたまま、着信・巡回ごとに `session/prompt` を直列に送ります（JSON-RPC 2.0 over stdio を自前実装。外部ライブラリ不要）。
- エージェントは webhook モードと同じく、ローカル HTTP ツールサーバー経由で `scripts/tool.ts` を実行して返信・リアクションを行います。権限確認（`session/request_permission`）には bot が自動で許可を返します。
- セッション ID は `.state/acp-session.json` に保存され、エージェントが `session/resume` / `session/load` に対応していれば再起動後も会話を引き継ぎます。子プロセスが落ちたら間隔を空けて自動で再起動します。
- 起動中に `tool.ts list_models` / `set_model` でモデル（エフォート）を切り替えられます（`set_model` は `modeAdmins` のメッセージのみ受け付け、選んだモデルは `.state/acp-model.json` に保存）。
- `BOT_ACP_COMMAND` の例:
  - Antigravity: `agy acp`
  - Gemini CLI: `gemini --experimental-acp`
  - Claude Code: `npx -y @agentclientprotocol/claude-agent-acp`
  - OpenCode: `opencode acp`
- Discord に接続せずに疎通だけ確かめるには: `BOT_ACP_COMMAND="agy acp" bun scripts/acp-smoke.ts`

---

## 環境変数

| 変数名 | 必須 | 既定値 | 説明 |
| --- | --- | --- | --- |
| `DISCORD_BOT_TOKEN` | 必須 | — | Discord ボットのトークン（`smoke.ts` では不要） |
| `BOT_WORKSPACE` | 必須 | — | エージェントの作業ディレクトリ（存在するディレクトリを指定） |
| `BOT_BRAIN` | 任意 | `claude` | 頭脳モード（`claude` / `webhook` / `acp`） |
| `BOT_WEBHOOK_URL` | `webhook` 時必須 | — | `BOT_BRAIN=webhook` 時に起床通知を送る URL |
| `BOT_MODEL` | 任意 | SDK 既定 | `claude` モードで使用するモデル名 |
| `BOT_PERMISSION_MODE` | 任意 | `bypassPermissions` | SDK の権限モード（`default` / `acceptEdits` / `bypassPermissions` / `plan` / `dontAsk` / `auto`） |
| `BOT_STATE_DIR` | 任意 | `.state` | セッション情報・受信添付ファイル・キュー等の保存先 |
| `BOT_CONFIG` | 任意 | `config.json` | 許可設定 JSON ファイルのパス（変更時は mtime を見て自動再読込） |
| `BOT_FRESH_SESSION` | 任意 | 未設定 (`0`) | `1` を指定すると初回起動時のみ保存済みセッションを引き継がず新規開始 |
| `BOT_PATROL_MINUTES` | 任意 | `0` | `webhook` / `acp` モード時の定期巡回間隔（分）。`0` または未設定で無効、有効時は `1` 以上 |
| `BOT_ACP_COMMAND` | `acp` 時必須 | — | 子プロセスとして起動する ACP エージェントのコマンド |
| `BOT_ACP_CWD` | 任意 | `BOT_WORKSPACE` | ACP エージェントの作業ディレクトリ |
| `BOT_ACP_MODEL` | 任意 | エージェント既定 | 起動時に指定するモデル ID（エージェントが返した一覧にある場合のみ適用） |
| `BOT_ACP_EFFORT` | 任意 | エージェント既定 | 思考の深さ（例: `low`）。エージェントが configOptions に思考レベル（`thought_level` / `effort`）の項目を出す場合だけ適用（OpenCode など）。モデル切り替え後にも再適用 |
| `BOT_ACP_PERMISSION` | 任意 | `allowlist` | エージェントの権限確認の扱い。`allowlist` は下の許可リストに合う操作だけ許可し、ほかは拒否（OpenCode には `OPENCODE_CONFIG_CONTENT` で全操作を確認させる）。`allow-all` はすべて許可 |
| `BOT_ACP_ALLOW_COMMANDS` | 任意 | （空） | `tool.ts` のほかに実行を許可するスクリプト（カンマ区切り、ワークスペース相対または絶対）。`bun`/`python <script> ...` の形だけ通り、`;` `&&` `\|` `>` `$(` などは拒否 |
| `BOT_ACP_ALLOW_WRITE` | 任意 | （空） | `<repo>/.state/work` のほかに書き込みを許可するファイル・ディレクトリ（カンマ区切り） |
| `BOT_ACP_ALLOW_READ` | 任意 | （空） | ワークスペース・リポジトリのほかに読み込みを許可するディレクトリ（`.env`・`.state/`（`work`/`inbox` を除く）・`Context/cache` は常に不可） |
| `BOT_ACP_ALLOW_TOOLS` | 任意 | （空） | 条件なしで許可するツール名（カンマ区切り。例: `invoke_subagent`） |
| `BOT_ACP_ALLOW_WEBSEARCH` | 任意 | `1` | Web 検索を許可するか |
| `BOT_ACP_ALLOW_WEBFETCH` | 任意 | `0` | Web ページの取得を許可するか |
| `BOT_ACP_INSTRUCTIONS` | 任意 | `<repo>/GEMINI_BRAIN.md` | 新規セッションの最初に読ませる指示書の絶対パス |
| `BOT_ACP_PROMPT_TIMEOUT_SEC` | 任意 | `300` | 1 ターンのタイムアウト秒数（超えたら `session/cancel`） |
| `BOT_ACP_MAX_TURNS` | 任意 | `200` | セッションを作り直すまでのターン数 |
| `BOT_JOURNAL_TIME` | 任意 | `23:55` | `webhook` / `acp` モードで日誌を書く毎日の時刻（`HH:MM`、JST）。空文字で無効 |
| `BOT_JOURNAL_ON_EXIT` | 任意 | `1` | `acp` モードの終了時（SIGINT / SIGTERM）に日誌を書いてから終了するか（`0` で無効） |
| `BOT_JOURNAL_EXIT_TIMEOUT_SEC` | 任意 | `120` | 終了時の日誌を待つ最大秒数 |
| `BOT_TOPIC_ACP_COMMAND` | 任意 | `opencode acp` | 話題集め（ネタ帳）で話題を選ばせる ACP エージェントのコマンド。本体とは別のセッションで、ツールは一切使わせない |
| `BOT_TOPIC_ACP_MODEL` | 任意 | `opencode/deepseek-v4.1-flash-free` | 話題を選ばせるモデル |
| `BOT_LOG_FILE` | 任意 | `1` | ログを `.state/logs/bot-YYYY-MM-DD.log`（JST の日付）にも残すか。`0` で画面のみ。ツール 1 回ごとの時間と、ターンごとの内訳（ツール・起動・モデル等）も記録される |
| `BOT_EMOJI_VIEW` | 任意 | `1` | `view_emoji` / `view_sticker`（カスタム絵文字・ステッカーの画像を `.state/inbox` に保存して見せる）を使えるか。`0` でオフ（`list_emojis` / `list_stickers` は常に使える） |

---

## 人らしく居座るための機能

- **リンクのプレビュー**: Discord が付けたリンクのプレビュー（サイト名・タイトル・説明）を、受信と履歴に `[リンク: …]` として添えます。リンク付きの発言は、プレビューが付くまで最大 3 秒待ってから頭脳に渡します。リンク先そのものは取得しません。
- **ステッカー**: 受信と履歴に `[ステッカー: 名前 (id)]` を添えます。`list_stickers` で一覧、`view_sticker` で画像を `.state/inbox` に保存、`reply --sticker <id>` で送信（最大 3）。
- **ステータス**: `set_status` でカスタムステータス（または「プレイ中」など）とオンライン状態を変えます。最後の設定は `{stateDir}/presence.json` に保存され、起動時に戻ります。
- **分けて送る**: `reply --split 1` で、本文を空行ごとの 2〜3 通に分け、入力中を出しながら 0.8〜3 秒の間を空けて送ります。
- **編集・削除の通知**: bot が見ていた（キャッシュにある）許可チャンネルのメッセージが編集・削除されたら、次の巡回でそのチャンネルの履歴の後ろに添えます（新着が無くても巡回に含めます）。

---

## 話題集め（ネタ帳、acp モード）

`config.json` の `topics.keywords` に関心語を書くと、1 日数回（`topics.times`、JST）話題を集めて `{stateDir}/topics.json` に溜めます。

1. **取得**: Yahoo!リアルタイム検索の人気順で、関心語ごとに直近 `maxAgeDays` 日の投稿を 20 件取ります（公開仕様ではない API のため、止まったら何もしません）。**関心語はそのまま外部に送られるので、一般的な語だけにしてください。**
2. **絞り込み（機械的）**: センシティブ・`#PR` などの宣伝・いいねが `minLikes` 未満・一度選別に回した投稿を外します。
3. **選別**: 本体とは別の ACP セッション（`BOT_TOPIC_ACP_COMMAND` / `BOT_TOPIC_ACP_MODEL`、既定 DeepSeek）に、話題を最大 5 件、JSON で選ばせます。ツールは一切許可しません。URL はモデルに書かせず、選ばれた番号から bot が元データの URL を付けます。
4. **本体での利用**: 巡回の発言に未使用の話題の見出しを添えます。頭脳は `list_topics` で詳細を見て、使ったら `use_topic` で使用済みにします。いいねが `buzzLikes` 以上の話題だけ URL を貼ってよい扱いです。
5. **X の特定アカウント（`x_profile` / `x_posts` ツール）**: FxTwitter API（認証不要）で、アカウントのプロフィールと最近の投稿（最大 20 件、センシティブは除外）を取ります。`search_x` と合わせて 10 分に 10 回までです。
6. **会話中の X 検索（`search_x` ツール）**: 頭脳が「X で〇〇の反応見て」などを頼まれたとき、同じ Yahoo!リアルタイム検索を人気順・新着順で引けます（最大 20 件、センシティブは除外、10 分に 10 回まで。`topics` の設定が無くても使えます）。
7. **静かなときの話題振り**: `quietChannel` が `activeHours` の時間帯に `quietMinutes` 分以上静かで、最後の発言が bot 自身でなければ、1 日 1 回まで話題振りを頭脳に依頼します（振るかどうかは頭脳が決めます）。

| 項目 | 既定 | 説明 |
|---|---|---|
| `keywords` | `[]` | 関心語（空なら無効） |
| `times` | `["09:00","15:00","21:00"]` | 集める時刻（JST）。過ぎてから 1 時間以内なら実行。起動時、前回から 8 時間以上たっていればすぐ 1 回集める |
| `minLikes` | `30` | これ未満のいいね数の投稿は捨てる |
| `buzzLikes` | `1000` | これ以上なら「バズ」（URL を貼ってよい） |
| `maxAgeDays` | `7` | 取得する期間と、話題を残す日数 |
| `quietChannel` | なし | 静かなときに話題を振ってよいチャンネル（未指定なら振らない） |
| `quietMinutes` | `180` | 最後の発言からこの分数で「静か」 |
| `activeHours` | `"10:00-23:00"` | 話題振りをしてよい時間帯（JST） |

---

## 日誌機能（webhook / acp モード）

`BOT_BRAIN=webhook` または `BOT_BRAIN=acp` のとき、巡回対象チャンネル（`patrolChannels`、未設定時は `channels` 全体）の直近発言をまとめ、`{workspace}/Context/日誌/YYYY-MM-DD.md` へ `write_journal` ツールで記録します（`BOT_BRAIN=claude` では無効）。

- **毎日の定時日誌（`BOT_JOURNAL_TIME`）**: 既定 `23:55`（JST）。前回記録時刻（`{stateDir}/journal-last.json` の `at`、無ければ当日の JST 0 時）以降の新規発言がある場合のみ日誌依頼を出します。スリープ等で定時を過ぎた場合、1 時間以内であれば復帰時に実行し、1 時間超遅れた場合はその日を飛ばします。空文字を指定すると無効になります。
- **日誌の読み返し（`BOT_BRAIN=acp`）**: 新しいセッションの準備ターン（準備に失敗したときは最初の 1 件）に、直近 3 日分の日誌（1 日あたり末尾 6000 字まで）を添付します。前のセッションまでの出来事を覚えている状態で話せるようにするためです。
- **終了時日誌（`BOT_BRAIN=acp` のみ、`BOT_JOURNAL_ON_EXIT`）**: `1`（既定）のとき、SIGINT / SIGTERM 受信時に巡回・新規受信を止めた上で終了前日誌をキューへ入れ、処理完了まで最大 `BOT_JOURNAL_EXIT_TIMEOUT_SEC` 秒（既定 `120`）待機してから終了します（新規発言が 0 件なら待たずに終了、待機中に再度シグナルを送ると即終了）。

---

## `config.json` の各項目

```json
{
  "channels": {
    "123456789012345678": {
      "requireMention": true,
      "allowFrom": ["987654321098765432"]
    }
  },
  "dmAllowFrom": ["987654321098765432"],
  "allowBots": [],
  "mentionPatterns": ["\\bbot\\b"],
  "ackReaction": "👀",
  "replyToMode": "first",
  "chunkMode": "newline",
  "textChunkLimit": 2000,
  "patrolChannels": [],
  "modeAdmins": ["987654321098765432"]
}
```

| 項目 | 型 | 既定値 | 説明 |
| --- | --- | --- | --- |
| `channels` | `Record<string, ChannelPolicy>` | `{}` | 許可するサーバーチャンネル ID ごとの設定。スレッド内のメッセージは親チャンネル ID で判定されます。 |
| `channels.<id>.requireMention` | `boolean` | `true` | `true` の場合、ボットへのメンション・ボット発言への返信・`mentionPatterns` 一致のいずれかに該当したときだけ応答します。 |
| `channels.<id>.allowFrom` | `string[]` | `[]` | 空でない場合、この配列に含まれるアカウント ID の発言のみ受け付けます。空なら全員許可。 |
| `dmAllowFrom` | `string[]` | `[]` | DM の送受信を許可するアカウント ID の配列。空の場合は DM を受け付けません。 |
| `allowBots` | `string[]` | `[]` | 発言を受け付ける他ボットのアカウント ID 一覧（自分自身の発言は常に無視されます）。 |
| `mentionPatterns` | `string[]` | `[]` | 本文が一致したときにメンション扱いとする正規表現文字列（大文字小文字無視、不正な正規表現は無視）。 |
| `ackReaction` | `string` (任意) | 未設定 | 受信メッセージを受け付けた際に即座に付ける絵文字リアクション（失敗時は無視）。 |
| `replyToMode` | `'off' \| 'first' \| 'all'` | `'first'` | `reply` ツールで `reply_to` が渡されたとき、返信参照を付けない (`off`) / 最初のチャンクのみ (`first`) / 全チャンク (`all`) を指定します。 |
| `chunkMode` | `'length' \| 'newline'` | `'newline'` | 送信メッセージ分割モード。`newline` は改行位置を優先して分割、連続改行を除去します。 |
| `textChunkLimit` | `number` | `2000` | 1 メッセージあたりの最大文字数（`1`〜`2000` に丸められます）。 |
| `topics` | object | なし | 話題集め（ネタ帳、`BOT_BRAIN=acp` のみ）。下の「話題集め」を参照。未設定なら無効 |
| `patrolChannels` | `string[]` | `[]` | 定期巡回（`BOT_PATROL_MINUTES`）の対象とするチャンネル ID の配列。空なら `channels` の全キーを巡回します（指定時は `channels` にも含まれる ID のみ対象）。 |
| `modeAdmins` | `string[]` | `[]` | `set_state` ツールによる状態切り替えを許可する Discord アカウント ID の配列。 |

> [!NOTE]
> `list_members` ツールでサーバー内のメンバー一覧を取得するには Discord Developer Portal で **SERVER MEMBERS INTENT** を有効にする必要があります（Gateway 接続自体は `GuildMembers` intent を使わないため未許可でも起動します）。

---

## ツール一覧

`claude` モードでは内蔵 MCP サーバー（`plugin_discord_discord`）から、また `webhook` モードでは `bun scripts/tool.ts <tool_name> ...` 経由で以下のツールを呼び出せます。

### Discord 操作ツール（両モード共通）

| ツール名 | 主な用途 | 制限・補足 |
| --- | --- | --- |
| `reply` | メッセージ送信・返信（`--files` でファイル添付可） | `textChunkLimit` に従い自動分割。添付は最初の 1 通のみ（最大 10 個・各 25MB まで）。`.env` / `config.json` / `inbox/` 外の `stateDir` ファイルは送信不可 |
| `react` | 指定メッセージへの絵文字リアクション追加 | 許可済みチャンネルのみ対象 |
| `edit_message` | bot 自身が送ったメッセージの編集 | 許可済みチャンネルのみ対象 |
| `download_attachment` | 添付ファイルを `{stateDir}/inbox/` へ保存 | 1 ファイル最大 25MB |
| `fetch_messages` | チャンネルの直近履歴を取得 | 既定 20 件、最大 100 件（検索 API なし） |
| `list_members` | サーバーメンバー一覧または指定 ID の 1 人を取得 | サーバー内チャンネル専用。一覧は Server Members Intent が必要（`user_id` 指定の単体取得は不要） |

### ワークスペース連携ツール（`tool.ts` / ローカルツールサーバー専用）

| ツール名 | 主な用途 | 制限・補足 |
| --- | --- | --- |
| `set_state` | `{workspace}/現在の状態.md` の指定キーを更新 | 指示メッセージの送信者が `modeAdmins` に含まれる場合のみ実行可。キーが `ペルソナ` のときは `{workspace}/ペルソナ/<名前>.md` の存在を確認 |
| `add_person` | `{workspace}/Context/人物一覧.csv` に新規行を追加 | 重複 ID/名前を拒否。名前 50 字・解説 400 字まで |
| `note_person` | `{workspace}/Context/人物一覧.csv` の既存人物の解説へ追記 | 日付自動付与。追記 150 字まで |

---

## テスト・スモークチェックの実行方法

- **型チェック (`tsc --noEmit`)**
  ```bash
  bun run check
  ```
- **単体テスト (`bun test`)**
  ```bash
  bun test
  ```
- **スモークテスト (`scripts/smoke.ts`)**
  Discord に接続せず、ワークスペースの `CLAUDE.md` 読み込み・スキル解決・ダミー MCP ツール登録のみを確認します（`DISCORD_BOT_TOKEN` 不要、`BOT_WORKSPACE` のみ必要）。
  ```bash
  bun run smoke
  ```

---

## ライセンス

[MIT License](LICENSE)
