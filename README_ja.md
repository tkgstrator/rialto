[![](https://img.shields.io/badge/🇬🇧-English-000aff?style=flat)](README.md)
[![](https://img.shields.io/badge/🇯🇵-日本語-bc002d?style=flat)](README_ja.md)
[![](https://img.shields.io/badge/🇨🇳-中文版-ff0000?style=flat)](README_zh.md)
[![Discord](https://img.shields.io/badge/Discord-%235865F2.svg?&logo=discord&logoColor=white)](https://discord.gg/rdftVMaUcS)
[![](https://img.shields.io/github/license/tkgstrator/rialto)](https://github.com/tkgstrator/rialto/blob/master/LICENSE)

<hr>

> LLM トラフィックのためのセルフホスト型ゲートウェイです。Anthropic、OpenAI、Gemini のワイヤ形式を受け付け、設定した上流アカウント（API キー、またはサブスクリプションにサインインしたベンダー純正の CLI）へ各リクエストを送ります。

## ✨ 機能

- **4 つのチャット形式**: Anthropic Messages、OpenAI Chat Completions、OpenAI Responses、Gemini `generateContent`。加えて OpenAI 形式の画像生成・画像編集。
- **モデルルート**: クライアントが指定できるモデル名と、それを提供するベンダーの順序を自分で決めます。
- **アカウントとフェイルオーバー**: ベンダーごとに複数アカウントを登録でき、優先度と残りクォータの順に使います。失敗したアカウントは休ませ、次のアカウントに回します。現在クォータを計測するのは `agy_cli` だけで、`claude_cli` と `codex_cli` のアカウントは優先度とクールダウンで順序が決まります。
- **API キーと CLI サブスクリプション**: Anthropic、OpenAI、Gemini、OpenAI 互換のキー、または Claude Code、Codex CLI、agy のアカウント。
- **アクセストークン**: クライアントごとのトークンに、使えるモデルの一覧、分あたりのリクエスト数・トークン数の上限、有効期限を設定でき、ローテーションもできます。
- **使用量**: トークン数、推定コスト、アカウントごとのクォータ、直近のリクエスト。
- **Docker Compose でのデプロイ**: Rialto と PostgreSQL。認証情報は暗号化して保存します。

## 🖥️ Web UI

ポート **3456** で提供し、利用には管理者サインインが必要です。画面は 3 つで、表示は英語です。

| 画面 | ルート | できること |
|---|---|---|
| **Usage** | `/` | トラフィック、モデル別コスト、アカウントのクォータ、直近のリクエストの確認 |
| **Tokens** | `/tokens` | クライアント用トークンの作成、編集、ローテーション、削除 |
| **Accounts**（ページ見出しは "Accounts & models"） | `/accounts` | 上流アカウントの追加、CLI アカウントのサインイン、モデルルートの定義 |

## 🚀 クイックスタート

[Docker](https://docs.docker.com/get-docker/)（Docker Compose v2 を含む）、`curl`、`openssl` が必要です。

### 1. `compose.yaml` を取得してシークレットを作る

```shell
mkdir -p ~/rialto-v4
cd ~/rialto-v4
curl -fsSL https://raw.githubusercontent.com/tkgstrator/rialto/master/compose.yaml -o compose.yaml

umask 077
cat > .env <<EOF
RIALTO_MASTER_KEY=$(openssl rand -base64 32)
RIALTO_ADMIN_TOKEN=$(openssl rand -hex 32)
POSTGRES_PASSWORD=$(openssl rand -hex 24)
RIALTO_APP_DB_PASSWORD=$(openssl rand -hex 32)
EOF
```

このブロックは一度だけ実行してください。`.env` は上書きされ、`RIALTO_MASTER_KEY` が変わると保存済みの認証情報は読めなくなります。

| 変数 | 用途 |
|---|---|
| `RIALTO_MASTER_KEY` | 保存するアカウント認証情報の暗号化鍵。安全な場所に控えを残してください |
| `RIALTO_ADMIN_TOKEN` | Web UI のサインインで入力する値 |
| `POSTGRES_PASSWORD` | データベース所有者のパスワード。起動時のマイグレーションにのみ使います |
| `RIALTO_APP_DB_PASSWORD` | サーバーが接続する `rialto_app` ロールのパスワード。`POSTGRES_PASSWORD` とは別の値にします |

データベースのパスワードは接続 URL に埋め込まれるため、URL でそのまま使える文字にしてください（上の hex 値は問題ありません）。シェルで export 済みの変数は `.env` より優先されるので、`DATABASE_URL` が設定されている場合は unset してください。

### 2. 起動する

```shell
docker compose up -d
curl --retry 30 --retry-delay 2 --retry-all-errors -fsS http://localhost:3456/health
```

2 行目はサーバーの起動を待ち、`{"status":"ok","version":"…"}` を表示します。表示されない場合は `docker compose logs rialto` を確認してください。

> **`ghcr.io/tkgstrator/rialto:4` を pull できない場合**（v4 のリリース公開前など）は、イメージを自分でビルドしてから `docker compose up -d` を再実行します。ビルドは GitHub Packages の `@qtmleap` パッケージを読むため、`read:packages` 権限のあるトークンが必要です。
>
> ```shell
> git clone https://github.com/tkgstrator/rialto.git rialto-src   # v4 のブランチかタグを checkout する
> export GH_TOKEN=$(gh auth token)
> docker build --secret id=gh_token,env=GH_TOKEN -t ghcr.io/tkgstrator/rialto:4 rialto-src
> ```

### 3. サインインする

<http://localhost:3456> を開き、次のコマンドで表示される値を入力します。

```shell
grep RIALTO_ADMIN_TOKEN .env
```

サインインはタブを閉じるまで有効です。

ポートは `127.0.0.1` にだけ公開されるため、この手順は Docker を動かしているマシン上で行います。他のマシンから使う場合は [外部への公開](#外部への公開) を参照してください。

### 4. アカウント、モデル、トークンを追加する

1. **Accounts → Accounts タブ → Add account**。名前を付け、Type に **API key**、次に Vendor を選び、キーを貼り付けて保存します。
2. **Accounts → Models タブ → Add model route**。**Model name clients send** に `my-model` と入力します。**Target 1** で同じ Vendor を選び、**Upstream model** にはそのキーで使えるモデル ID を入力して保存します。
3. **Tokens → Create token**。名前を付けて作成します。トークンは一度しか表示されないので、ここでコピーしてください。

### 5. 最初のリクエストを送る

```shell
export RIALTO_TOKEN='rialto_paste-your-token-here'

curl http://localhost:3456/v1/chat/completions \
  -H "Authorization: Bearer $RIALTO_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"model":"my-model","messages":[{"role":"user","content":"reply pong"}]}'
```

## 🔌 アカウント

| 種類 | ベンダー | 提供方法 |
|---|---|---|
| **API key** | Anthropic、OpenAI、Gemini、OpenAI-compatible | ベンダーの SDK を使います。OpenAI 互換アカウントにはベース URL が必要です |
| **CLI harness** | Claude CLI、Codex CLI、agy CLI | イメージに同梱されたベンダーの CLI を Rialto が実行します |

Anthropic、OpenAI、Gemini のアカウントに独自のベース URL を指定する場合は、公開された `https://` アドレスに限ります。ローカル、プライベートネットワーク、`http://` のサーバーは OpenAI 互換アカウントとして登録してください。保存したキーは差し替えられますが、読み出すことはできません。

CLI アカウントを追加したら、Accounts の表からサインインを開きます。

| ベンダー | サインイン方法 |
|---|---|
| Claude CLI | `claude setup-token` で得たトークン、または `.credentials.json` の内容 |
| Codex CLI | デバイスサインイン（リンクを開いてコードを入力）、または `auth.json` の内容 |
| agy CLI | リンクを開き、認可コードかコールバック URL を貼り付ける |

CLI のサインイン情報は Docker ボリューム `rialto_data` に保存されます。そのまま使える認証情報なので、このボリュームのコピーは Git や共有するバックアップに含めないでください。

> **CLI アカウントが扱えるのはテキストのチャットだけです。** ツール、添付ファイル、ツール履歴を含むリクエストは、そのモデルに API キーのターゲットがない限り **400** で拒否します。Claude Code や Codex CLI などのコーディングエージェントはツールを送るので、API キーのターゲットを用意してください。
>
> CLI では守ることを保証できない指定を含むリクエストも同様です。対象は、構造化出力（`response_format` の JSON）、停止シーケンス（`stop` / `stop_sequences`）、出力上限（`max_tokens` / `max_completion_tokens` / `max_output_tokens`）です。
>
> **`/v1/messages` が CLI アカウントに届くことはありません。** Anthropic のプロトコルでは、すべてのリクエストに `max_tokens` が必須です。そのため、CLI ターゲットしかないモデルは `/v1/messages` に **400** を返します。両方のターゲットがあるモデルでは、`/v1/messages` と、出力上限を指定したその他のリクエストは API キーのターゲットへ送られます。この場合はサブスクリプションではなく **従量課金** になります。

> **利用規約について:** 個人のサブスクリプションで他のアプリケーションにサービスを提供することは、ベンダーの利用ポリシーに違反する可能性があります。事前に確認し、自己責任で利用してください。

## 🧭 モデルルート、フェイルオーバー、制限

- **モデルルート** は、クライアントが送る名前を 1 つ以上のターゲット（ベンダー、アカウントまたは「任意のアカウント」、上流モデル、優先度）に対応付けます。優先度は値が小さいほど先に試します。
- クライアントは `openai/<モデル ID>` のような `vendor/model` 形式も送れます。ベンダーキーは `anthropic`、`openai`、`gemini`、`openai_compat`、`claude_cli`、`codex_cli`、`agy_cli` です。そのモデルのルートがあれば、そのうち指定ベンダーのターゲットだけを使います。ルートがなければ **404** で拒否します。`RIALTO_ALLOW_PASSTHROUGH=true` を設定した場合だけ、モデル ID をそのままそのベンダーへ送ります。どのルートにも一致せず、`..`、`?`、`#` を含むか `-` で始まるモデル名は **400** で拒否します。無効にしたルートは、どちらの形式でも使えません。
- 別のアカウントなら応答できる種類の上流エラーでは、待たずに次へ進みます。失敗したアカウントをクールダウン（認証情報が拒否された場合は無効扱い）にし、次のアカウント、次のターゲットの順に試します。
- **アクセストークン** ごとに、使えるモデル（それ以外は **403**）、分あたりのリクエスト数とトークン数（超過は `retry-after` 付きの **429**）、有効期限を設定できます。分あたりのカウンターはメモリ上にあり、再起動でリセットされます。
- Usage 画面のコストは、モデルルートに入力した価格から計算した推定値です。価格がなければ空欄のままです。

## 🚪 API エンドポイント

| メソッドとパス | 形式 |
|---|---|
| `POST /v1/messages`、`POST /v1/messages/count_tokens` | Anthropic |
| `POST /v1/chat/completions` | OpenAI Chat Completions |
| `POST /v1/responses` | OpenAI Responses |
| `POST /v1/images/generations`、`POST /v1/images/edits` | OpenAI Images（OpenAI、OpenAI 互換、Gemini の API キーアカウント） |
| `GET /v1/models`、`GET /v1/models/{id}` | OpenAI 形式の一覧。`anthropic-version` を送ると Anthropic 形式 |
| `POST /v1beta/models/{model}:generateContent`、`:streamGenerateContent`、`:countTokens` | Gemini |
| `GET /v1beta/models`、`GET /v1beta/models/{id}` | Gemini |
| `GET /health` | 認証なし。死活確認（liveness）：サーバーが動作していれば **200** |
| `GET /ready` | 認証なし。データベースの準備確認（readiness）：**200**、データベースが応答できない間は **503** |

`/v1` と `/v1beta` は、Tokens 画面で発行したトークンだけを受け付けます。`Authorization: Bearer`、`x-api-key`、`x-goog-api-key`、`?key=` のいずれかで送ります。エラーは呼び出し元 SDK の形式で返します。

**Claude Code**（API キーのターゲットと、要求されるモデルに対応するルート、ルートのあるモデルの `vendor/model` 名、または `RIALTO_ALLOW_PASSTHROUGH=true` が必要です）:

```shell
ANTHROPIC_BASE_URL=http://localhost:3456 ANTHROPIC_AUTH_TOKEN="$RIALTO_TOKEN" claude
```

**OpenAI SDK**: ベース URL を `http://localhost:3456/v1` にし、API キーとしてアクセストークンを指定します。

## ⚙️ 設定

Rialto は環境変数で設定します。アカウント、ルート、トークンは PostgreSQL に保存します。設定ファイルはありません。

| 変数 | 既定値 | 用途 |
|---|---|---|
| `RIALTO_MASTER_KEY` | 必須 | 32 バイト（base64 または hex） |
| `RIALTO_ADMIN_TOKEN` | 未設定 | UI と `/api/*` の管理者サインイン |
| `ACCESS_TEAM_DOMAIN`、`ACCESS_AUD` | 未設定 | `/api/*` で Cloudflare Access のサインインを受け付けます。両方必要です |
| `RIALTO_TRUST_LOCAL` | 未設定 | `true` にすると同じマシンのブラウザは認証なしで入れます。公開した Docker ポート、プロキシ、トンネル経由では効きません |
| `RIALTO_LOG_RETENTION_DAYS` | `90` | リクエスト履歴（PostgreSQL の `RequestLog` 行）の保持日数（1〜3650） |
| `LOG_RETENTION_DAYS` | `14` | ディスク上の日次 JSONL ログファイル（`~/.rialto/logs`）の保持日数（1〜3650） |
| `RIALTO_QUOTA_SNAPSHOT_RETENTION_DAYS` | `14` | クォータ履歴の保持日数（1〜3650） |
| `RIALTO_HARNESS_CONCURRENCY` | `4` | CLI ベンダーごとの同時リクエスト数 |
| `RIALTO_ENABLE_AGY_CLI` | `false` | `true` で `agy_cli` アカウントを有効にします。明示的に有効にするまで使えません |
| `RIALTO_ALLOW_PASSTHROUGH` | `false` | `true` にすると、ルートのないモデルにも `vendor/model` で送れます |
| `RIALTO_ALLOW_PRIVATE_UPSTREAMS` | `false` | `true` にすると、アカウントのベース URL にプライベート、ループバック、LAN のホスト（Ollama や Tailscale 上のホストなど）を指定できます。クラウドのメタデータとリンクローカルのアドレスは引き続きブロックします |
| `RIALTO_SHUTDOWN_DRAIN_MS` | `4000` | 停止時に処理中のリクエストを待つ時間（ミリ秒、0〜600000）。増やす場合はコンテナの停止猶予時間も延ばしてください |
| `DATABASE_URL` | 同梱の Postgres | 外部の PostgreSQL を使う場合に指定します |
| `MIGRATION_DATABASE_URL` | 指定があれば `DATABASE_URL` | `DATABASE_URL` を権限の小さいロールにする場合の、マイグレーション用の所有者ロール。同じデータベースで、パスワードは別にします |

`RIALTO_ADMIN_TOKEN`、Cloudflare Access、`RIALTO_TRUST_LOCAL` のいずれも設定しないと、管理 API には誰も入れません。

コンテナに渡るのは `compose.yaml` の `environment:` に書かれた変数だけです。`RIALTO_HARNESS_CONCURRENCY` を設定するには、そこの該当行のコメントを外してください。`LOG_RETENTION_DAYS` と `RIALTO_ENABLE_AGY_CLI` は記載済みなので、`.env` に設定するだけで反映されます。

### 外部への公開

`compose.yaml` はポート `3456` を `127.0.0.1` にだけ平文の HTTP で公開します。他のマシンから使うには、`tailscale serve` や Cloudflare Tunnel などで前段に TLS を置いてください。別のホストポートを使うには `.env` で `PORT` を設定します。全インターフェースに公開する場合は割り当てを `"${PORT:-3456}:3456"` に変えますが、信頼できるネットワークに限ってください。Cloudflare Access の背後に置く場合、API クライアントは Access のサインインを完了できないため、`/v1/*` と `/v1beta/*` は Access をバイパスさせます。これらはアクセストークンで保護されます。

### 運用

```shell
docker compose logs -f rialto                  # ログ
docker compose pull && docker compose up -d    # v4 内の更新
docker compose down                            # 停止（データは残る）
```

コンテナは非 root ユーザー（UID `10001`）で動きます。新しい `rialto_data` ボリュームは Docker がこのユーザーの所有で作るため、準備は不要です。

すでに `./rialto-data` のバインドマウントにサインイン情報がある場合、新しいボリュームには引き継がれません。このディレクトリを使い続けるには、`compose.yaml` を `./rialto-data:/data` に戻し、`sudo chown -R 10001:10001 ./rialto-data` を実行してください。

`.env`、データベース（`pg_dump`）、`rialto_data` ボリュームはまとめてバックアップしてください。ボリュームは次のコマンドでファイルにコピーできます。

```shell
docker compose exec -T rialto tar -C /data -cf - . > rialto-data.tar
```

`docker compose down -v` は、データベースと CLI のサインイン情報の両方のボリュームを削除します。

## ⬆️ v3 からのアップグレード

**v4 は v3 のデータベースをアップグレードできません。** スキーマは全面的に変わりました。`entrypoint.sh` は起動時に読み取り専用のチェックを行い、v3 のスキーマを見つけると、マイグレーションが手を付ける前に終了します。`restart: unless-stopped` のためコンテナは再起動を繰り返し、理由は `docker compose logs rialto` に出ます。

v4 は v3 と **並べて** デプロイします。

1. v3 をバックアップします。v3 のディレクトリで `docker compose exec postgres pg_dump -U postgres rialto > rialto-v3.sql`。
2. クイックスタートに従って **別のディレクトリ** に v4 を入れます。Compose が別のデータベースボリュームを作ります。v3 の `compose.yaml` をその場で置き換えないでください。
3. v3 がポート 3456 で動いたままなら、v4 の `.env` に `PORT=3457` を追加し、上の手順でもそのポートを使います。
4. アカウント、モデルルート、トークンを v4 で作り直します。何も取り込まれず、v3 のトークンは v4 では使えません。
5. クライアントを切り替えてから v3 を停止します。問題がないと確認できるまで、v3 のボリュームは残してください。

このほか v4 では、Redis、`config.json`、Plan（トークンごとのモデル制限とレート制限を使います）、`/codex` MCP サーバー、音声合成の中継、`provider,model` 形式（`vendor/model` かモデルルートを使います）、ポート 1455 のブラウザ OAuth サインインがなくなりました。

## 🛠️ 開発

必要なもの: Bun、PostgreSQL 17、`bun install` 用の `read:packages` 権限を持つ `GH_TOKEN`（`export GH_TOKEN=$(gh auth token)`）。devcontainer（`.devcontainer/`）は PostgreSQL を提供し、新しいボリュームには `rialto_test` データベースも作ります。

```shell
git submodule update --init      # Biome の GritQL プラグイン
bun install
cp .env.example .env             # データベース URL、RIALTO_MASTER_KEY、RIALTO_ADMIN_TOKEN を設定する
bun run db:migrate:deploy
bun run dev                      # :16175 の Vite が UI と API を提供
```

開発用 UI にはその `RIALTO_ADMIN_TOKEN` でサインインします。`RIALTO_TRUST_LOCAL=true` にすると、同じマシンからはサインインを省略できます。

### ビルドとテスト

テスト用データベースは別に用意し、名前に `test` を含める必要があります。以下は devcontainer の PostgreSQL を前提にしているので、環境に合わせてホストを変えてください。

```shell
export TEST_DATABASE_URL=postgres://postgres:password@postgres:5432/rialto_test

bun run db:migrate:test          # 初回と、マイグレーションを追加するたび
bun test                         # 全テスト（CI は RIALTO_SKIP_LIVE_TESTS=1 を付ける）

bun run browser:install          # 初回のみ: Playwright の Chromium
bun run build                    # E2E テストの前に必須
bun run test:e2e                 # dist/ から専用サーバーを :16199 で起動して実行
```

`TEST_DATABASE_URL` がないと、`bun test` はデータベーステストをスキップし、E2E スイートは起動を拒否します。

```shell
bunx tsc --noEmit
bunx tsc -p tsconfig.test.json   # __tests__ も型チェックする
bunx biome check --write src __tests__
bunx knip
```

### リリース

`package.json` のバージョンを最新の `vX.Y.Z` タグより新しくして `master` にマージします。`.github/workflows/deployment.yaml` が次の順に実行します。

1. コミットを検証します（Biome、型チェック、テスト）。
2. ビルドした `linux/amd64` イメージを PostgreSQL につないでスモークテストします。
3. `ghcr.io/tkgstrator/rialto` を `linux/amd64` と `linux/arm64` 向けに公開します（`X.Y.Z`、`X.Y`、`X`、`latest`、コミット SHA）。
4. `vX.Y.Z` タグ（後から移動しません）と GitHub Release を作成します。

タグをトリガーにした処理はないため、手動でタグを push しても何も公開されません。`develop` へのマージでは、同じ検査の後に `:develop` イメージを公開します。

変更点は [CHANGELOG.md](CHANGELOG.md)、脆弱性の報告方法は [SECURITY.md](SECURITY.md) を参照してください。

## ライセンス

MIT。`LICENSE` を参照してください。
