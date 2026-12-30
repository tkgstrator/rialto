# 外部公開（Cloudflare Tunnel + Access）

Rialto v4 をトンネル越しに公開するときの設定。**管理側（UI と `/api/*`）と API 側
（`/v1/*`・`/v1beta/*`）は認証の要件が違う**ので、別々の Access アプリケーションにする。

## 前提

- `compose.yaml` はポートを **`127.0.0.1:3456` にだけ**公開する（ホスト側のポートは `PORT` で変えられる）。
  平文の HTTP なので、外へ出すときは必ず前段で TLS を終端する。
- cloudflared はホスト上で動かし、`http://127.0.0.1:3456` に向ける。
  cloudflared を別のコンテナで動かす場合は、同じ Compose ネットワークに入れて `http://rialto:3456` に向ける。
- `RIALTO_TRUST_LOCAL` は**既定で無効**。公開運用では有効にしない。

## 経路と認証

| 経路 | 呼び手 | Access | Rialto の認証 |
|---|---|---|---|
| `/`・`/api/*` | ブラウザの人間 | Allow（メールなど） | Access の assertion、または `RIALTO_ADMIN_TOKEN` |
| `/v1/*`・`/v1beta/*` | SDK、Claude Code などの API クライアント | **Bypass** | 発行したアクセストークンのみ |
| `/health`・`/ready` | 外形監視 | 監視するなら Bypass | なし |

```
rialto.example.com/         Allow (email)
rialto.example.com/v1       Bypass (Everyone)
rialto.example.com/v1beta   Bypass (Everyone)
rialto.example.com/health   Bypass (Everyone)   # 外形監視をする場合
rialto.example.com/ready    Bypass (Everyone)   # 外形監視をする場合
```

`/v1` と `/v1beta` は別のパスなので、**両方**に Bypass が要る。API クライアントは Access の
対話ログインができないため、片方でも Allow のままだと、その経路のクライアントはログイン画面へ
リダイレクトされて失敗する（`/v1beta` は Gemini 形式のクライアントが使う）。

**Allow (Everyone) は Bypass の代わりにならない。** 「認証が済めば誰でも許可」であり、認証は必須のまま。

Bypass にした経路では、Rialto が発行したアクセストークンだけが門になる。トークンごとにモデルの
許可リスト、毎分のリクエスト数とトークン数の上限、有効期限を設定しておくとよい。
クライアントの出口 IP が固定なら、Bypass ではなく IP 条件で絞ってもよい。

## 1. Access アプリを作る

ホスト名全体を対象にした Allow のアプリを作り、**Application Audience (AUD) Tag** を控える。
AUD は 64 桁の 16 進数で、アプリケーションに属する値である（ハイフン区切りの Policy ID ではない）。
続けて、上の表の Bypass アプリを作る。

## 2. Rialto に渡す

`compose.yaml` と同じディレクトリの `.env` に書く。

```
ACCESS_TEAM_DOMAIN=<team>.cloudflareaccess.com
ACCESS_AUD=<AUD tag>
```

**両方が揃って初めて有効になる。** `docker compose up -d` で反映する。

`RIALTO_ADMIN_TOKEN` も引き続き有効で、`Authorization: Bearer` で `/api/*` に通る。
Access だけで運用するなら未設定にしてよい。設定するなら `openssl rand -hex 32` などの長い乱数を使う。

## 3. アクセストークンを発行する

UI の **Tokens → Create token** で発行する。平文が表示されるのは作成時（とローテート時）の
1 回だけ。漏れた場合はローテートすると、古い値はその場で使えなくなる。

```bash
# Anthropic 形式（Claude Code など）
export ANTHROPIC_BASE_URL=https://rialto.example.com
export ANTHROPIC_AUTH_TOKEN=rialto_xxxxxxxx

# OpenAI SDK: base URL は https://rialto.example.com/v1
# Gemini 形式: base URL は https://rialto.example.com（パスは /v1beta/...）
```

## 4. オリジンに直接到達できないようにする

Access はエッジでしか効かない。ポートの公開は `127.0.0.1` のままにし、外からは
トンネル経由だけで届くようにする。`compose.yaml` の割り当てを全インターフェースに
変える場合は、ファイアウォールで塞ぐ。

## ローカル免除（`RIALTO_TRUST_LOCAL`）

`RIALTO_TRUST_LOCAL=true` にすると、**Rialto と同じマシン上のブラウザ**は資格情報なしで
`/api/*` を使える。判定には次のすべてが必要。

- 接続元がループバックアドレス
- `Host` がループバック名（`localhost` など）
- プロキシが付けるヘッダ（`cf-connecting-ip`、`x-forwarded-for`、`forwarded`、`via` など）が無い
- `Origin` が送られる場合は、それもループバック

Docker の公開ポート、プロキシ、トンネル経由では効かない。開発用と考え、公開運用では無効のままにする。

## 締め出されたとき

Access の障害や設定ミスでは、ホストへポートを転送し、`RIALTO_ADMIN_TOKEN` でサインインする。

```bash
ssh -L 3456:127.0.0.1:3456 <host>
# 手元のブラウザで http://localhost:3456 を開く
```

`RIALTO_ADMIN_TOKEN` が未設定なら、`.env` に追加して `docker compose up -d` する。
管理トークンを何度も間違えると、一定時間サインインを拒否される。

データベースが落ちていると、アクセストークンの確認と UI のデータ取得はできない
（`/ready` が 503 を返す）。先にデータベースを復旧する。

## CLI アカウントのサインイン

公開運用でも、**Accounts** 画面の表から CLI アカウントのサインインを開けばよい。
ブラウザと Rialto が別のマシンでも使える方式だけを提供している。

| ベンダー | 方法 |
|---|---|
| Claude CLI | `claude setup-token` のトークン、または `.credentials.json` の内容 |
| Codex CLI | デバイスサインイン（リンクを開いてコードを入力）、または `auth.json` の内容 |
| agy CLI | リンクを開き、認可コードかコールバック URL を貼り付ける |

サインイン情報は `rialto_data` ボリュームに保存される。共有するバックアップには含めないこと。
