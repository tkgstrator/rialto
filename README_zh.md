[![](https://img.shields.io/badge/🇬🇧-English-000aff?style=flat)](README.md)
[![](https://img.shields.io/badge/🇯🇵-日本語-bc002d?style=flat)](README_ja.md)
[![](https://img.shields.io/badge/🇨🇳-中文版-ff0000?style=flat)](README_zh.md)
[![Discord](https://img.shields.io/badge/Discord-%235865F2.svg?&logo=discord&logoColor=white)](https://discord.gg/rdftVMaUcS)
[![](https://img.shields.io/github/license/tkgstrator/rialto)](https://github.com/tkgstrator/rialto/blob/master/LICENSE)

<hr>

> 可自行托管的 LLM 流量网关。它接收 Anthropic、OpenAI 和 Gemini 的线路格式，并把每个请求发给你配置的上游账户：API Key，或已登录订阅账户的厂商官方 CLI。

## ✨ 功能

- **四种对话格式**：Anthropic Messages、OpenAI Chat Completions、OpenAI Responses 和 Gemini `generateContent`，另有 OpenAI 风格的图像生成与编辑。
- **模型路由**：由你决定客户端可以请求哪些模型名，以及各由哪些厂商按什么顺序提供。
- **账户与故障切换**：每个厂商可登记多个账户，按优先级和剩余配额依次使用。失败的账户会暂停使用，改由下一个账户处理。目前只有 `agy_cli` 会测量配额；`claude_cli` 和 `codex_cli` 账户按优先级和冷却状态排序。
- **API Key 与 CLI 订阅**：Anthropic、OpenAI、Gemini 和 OpenAI 兼容的 Key，或 Claude Code、Codex CLI、agy 账户。
- **访问令牌**：为每个客户端单独签发，可设置允许的模型列表、每分钟请求数与 token 数上限、过期日期，并支持轮换。
- **用量**：token 数、估算费用、各账户配额和最近的请求。
- **Docker Compose 部署**：Rialto 加 PostgreSQL。凭据加密存储。

## 🖥️ Web 界面

在端口 **3456** 提供服务，需要管理员登录。共有三个页面，界面语言为英文：

| 页面 | 路由 | 可以做什么 |
|---|---|---|
| **Usage** | `/` | 查看流量、按模型统计的费用、账户配额和最近的请求 |
| **Tokens** | `/tokens` | 创建、编辑、轮换和删除客户端使用的令牌 |
| **Accounts**（页面标题为 "Accounts & models"） | `/accounts` | 添加上游账户、登录 CLI 账户、定义模型路由 |

## 🚀 快速开始

需要 [Docker](https://docs.docker.com/get-docker/)（含 Docker Compose v2）、`curl` 和 `openssl`。

### 1. 获取 `compose.yaml` 并生成密钥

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

这段命令只执行一次。它会覆盖 `.env`，而换了 `RIALTO_MASTER_KEY` 之后就无法读取已经存储的凭据。

| 变量 | 用途 |
|---|---|
| `RIALTO_MASTER_KEY` | 加密存储的账户凭据。请另存一份到安全的地方 |
| `RIALTO_ADMIN_TOKEN` | 登录 Web 界面时输入的值 |
| `POSTGRES_PASSWORD` | 数据库所有者的密码，仅在启动时用于执行迁移 |
| `RIALTO_APP_DB_PASSWORD` | 服务器运行时使用的 `rialto_app` 数据库角色的密码。必须与 `POSTGRES_PASSWORD` 不同 |

数据库密码会被拼进连接 URL，因此请使用可直接放入 URL 的字符（上面的 hex 值即可）。shell 中已导出的变量优先于 `.env`，如果设置过 `DATABASE_URL`，请先 unset。

### 2. 启动

```shell
docker compose up -d
curl --retry 30 --retry-delay 2 --retry-all-errors -fsS http://localhost:3456/health
```

第二条命令会等待服务器就绪，并输出 `{"status":"ok","version":"…"}`。如果一直没有输出，请查看 `docker compose logs rialto`。

> **如果 Docker 无法拉取 `ghcr.io/tkgstrator/rialto:4`**（例如 v4 正式发布之前），请自行构建镜像，然后再次执行 `docker compose up -d`。构建过程要从 GitHub Packages 读取 `@qtmleap` 包，因此需要带 `read:packages` 权限的令牌：
>
> ```shell
> git clone https://github.com/tkgstrator/rialto.git rialto-src   # 检出 v4 的分支或标签
> export GH_TOKEN=$(gh auth token)
> docker build --secret id=gh_token,env=GH_TOKEN -t ghcr.io/tkgstrator/rialto:4 rialto-src
> ```

### 3. 登录

打开 <http://localhost:3456>，输入下面命令打印出的值：

```shell
grep RIALTO_ADMIN_TOKEN .env
```

登录状态保持到关闭标签页为止。

端口只发布在 `127.0.0.1` 上，因此以上操作需在运行 Docker 的机器上进行。要从其他机器访问，请参阅 [对外开放](#对外开放)。

### 4. 添加账户、模型和令牌

1. **Accounts → Accounts 标签页 → Add account**。填写名称，Type 选 **API key**，再选 Vendor，粘贴 Key 并保存。
2. **Accounts → Models 标签页 → Add model route**。在 **Model name clients send** 中填 `my-model`。在 **Target 1** 中选择同一个 Vendor，**Upstream model** 填你的 Key 可以使用的模型 ID，然后保存。
3. **Tokens → Create token**。填写名称并创建。令牌只显示一次，请立即复制。

### 5. 发送第一个请求

```shell
export RIALTO_TOKEN='rialto_paste-your-token-here'

curl http://localhost:3456/v1/chat/completions \
  -H "Authorization: Bearer $RIALTO_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"model":"my-model","messages":[{"role":"user","content":"reply pong"}]}'
```

## 🔌 账户

| 类型 | 厂商 | 服务方式 |
|---|---|---|
| **API key** | Anthropic、OpenAI、Gemini、OpenAI-compatible | 通过厂商 SDK。OpenAI 兼容账户需要填写 Base URL |
| **CLI harness** | Claude CLI、Codex CLI、agy CLI | 由 Rialto 运行镜像中自带的厂商 CLI |

Anthropic、OpenAI、Gemini 账户若自定义 Base URL，必须是公网 `https://` 地址。本地、私有网络和 `http://` 的服务器请作为 OpenAI 兼容账户添加。已保存的 Key 可以替换，但无法读出。

添加 CLI 账户后，从 Accounts 表格中打开它的登录窗口：

| 厂商 | 登录方式 |
|---|---|
| Claude CLI | `claude setup-token` 生成的令牌，或 `.credentials.json` 的内容 |
| Codex CLI | 设备登录（打开链接并输入代码），或 `auth.json` 的内容 |
| agy CLI | 打开链接，然后粘贴授权码或回调 URL |

CLI 的登录信息保存在 Docker 卷 `rialto_data` 中。它们是可直接使用的凭据，请勿把该卷的副本提交到 Git 或放进共享的备份。

> **CLI 账户只能处理纯文本对话。** 带工具、附件或工具调用历史的请求会返回 **400**，除非该模型还配置了 API Key 目标。Claude Code、Codex CLI 等编程代理会发送工具，请为它们配置 API Key 目标。
>
> 包含 CLI 无法保证遵守的设置的请求也是如此：结构化输出（`response_format` 的 JSON）、停止序列（`stop` / `stop_sequences`）和输出上限（`max_tokens` / `max_completion_tokens` / `max_output_tokens`）。
>
> **`/v1/messages` 不会发给 CLI 账户。** Anthropic 协议要求每个请求都带 `max_tokens`，因此只有 CLI 目标的模型会对 `/v1/messages` 返回 **400**。同时配置了两种目标的模型，会把 `/v1/messages` 以及其他带输出上限的请求发给 API Key 目标，此时**按用量计费**，不使用你的订阅。

> **服务条款提示：** 用个人订阅为其他应用提供服务，可能违反厂商的使用政策。使用前请自行确认，风险自负。

## 🧭 模型路由、故障切换与限制

- **模型路由** 把客户端发送的名称映射到一个或多个目标（厂商、指定账户或"任意账户"、上游模型、优先级）。优先级数值越小越先尝试。
- 客户端也可以发送 `vendor/model` 形式，例如 `openai/<模型 ID>`。可用的厂商键为 `anthropic`、`openai`、`gemini`、`openai_compat`、`claude_cli`、`codex_cli`、`agy_cli`。如果该模型有路由，只使用其中属于该厂商的目标；如果没有，请求会返回 **404**；只有设置了 `RIALTO_ALLOW_PASSTHROUGH=true`，模型 ID 才会原样发给该厂商。不匹配任何路由、且包含 `..`、`?`、`#` 或以 `-` 开头的模型名会返回 **400**。被停用的路由用哪种写法都无法访问。
- 遇到换一个账户就可能成功的上游错误时，Rialto 不做等待，直接继续：失败的账户进入冷却（凭据被拒绝时标记为无效），然后依次尝试下一个账户、下一个目标。
- 每个 **访问令牌** 可以限定可用模型（超出返回 **403**）、每分钟请求数与 token 数（超限返回带 `retry-after` 的 **429**）以及过期日期。每分钟计数保存在内存中，重启后清零。
- Usage 页面的费用是按模型路由上填写的价格估算的。未填价格时保持空白。

## 🚪 API 端点

| 方法与路径 | 格式 |
|---|---|
| `POST /v1/messages`、`POST /v1/messages/count_tokens` | Anthropic |
| `POST /v1/chat/completions` | OpenAI Chat Completions |
| `POST /v1/responses` | OpenAI Responses |
| `POST /v1/images/generations`、`POST /v1/images/edits` | OpenAI Images（OpenAI、OpenAI 兼容或 Gemini 的 API Key 账户） |
| `GET /v1/models`、`GET /v1/models/{id}` | OpenAI 格式列表；请求带 `anthropic-version` 时返回 Anthropic 格式 |
| `POST /v1beta/models/{model}:generateContent`、`:streamGenerateContent`、`:countTokens` | Gemini |
| `GET /v1beta/models`、`GET /v1beta/models/{id}` | Gemini |
| `GET /health` | 无需认证。存活检查（liveness）：服务器运行时返回 **200** |
| `GET /ready` | 无需认证。数据库就绪检查（readiness）：返回 **200**，数据库无法响应时返回 **503** |

`/v1` 和 `/v1beta` 只接受在 Tokens 页面签发的令牌，可通过 `Authorization: Bearer`、`x-api-key`、`x-goog-api-key` 或 `?key=` 发送。错误以调用方 SDK 自身的格式返回。

**Claude Code**（需要 API Key 目标，并且它请求的模型要有对应路由、使用已有路由模型的 `vendor/model` 名称，或设置 `RIALTO_ALLOW_PASSTHROUGH=true`）：

```shell
ANTHROPIC_BASE_URL=http://localhost:3456 ANTHROPIC_AUTH_TOKEN="$RIALTO_TOKEN" claude
```

**OpenAI SDK**：把 Base URL 设为 `http://localhost:3456/v1`，并用访问令牌作为 API Key。

## ⚙️ 配置

Rialto 通过环境变量配置；账户、路由和令牌存储在 PostgreSQL 中。没有配置文件。

| 变量 | 默认值 | 用途 |
|---|---|---|
| `RIALTO_MASTER_KEY` | 必填 | 32 字节，base64 或 hex |
| `RIALTO_ADMIN_TOKEN` | 未设置 | 界面与 `/api/*` 的管理员登录 |
| `ACCESS_TEAM_DOMAIN`、`ACCESS_AUD` | 未设置 | 让 `/api/*` 接受 Cloudflare Access 登录。两者都需要 |
| `RIALTO_TRUST_LOCAL` | 未设置 | 设为 `true` 后，本机浏览器无需凭据即可进入。经由发布的 Docker 端口、代理或隧道访问时无效 |
| `RIALTO_LOG_RETENTION_DAYS` | `90` | 请求历史（PostgreSQL 中的 `RequestLog` 行）保留天数（1–3650） |
| `LOG_RETENTION_DAYS` | `14` | 磁盘上按天生成的 JSONL 日志文件（`~/.rialto/logs`）保留天数（1–3650） |
| `RIALTO_QUOTA_SNAPSHOT_RETENTION_DAYS` | `14` | 配额历史保留天数（1–3650） |
| `RIALTO_HARNESS_CONCURRENCY` | `4` | 每个 CLI 厂商的并发请求数 |
| `RIALTO_ENABLE_AGY_CLI` | `false` | 设为 `true` 启用 `agy_cli` 账户。未明确启用前无法使用 |
| `RIALTO_ALLOW_PASSTHROUGH` | `false` | 设为 `true` 后，`vendor/model` 可以访问没有路由的模型 |
| `RIALTO_ALLOW_PRIVATE_UPSTREAMS` | `false` | 设为 `true` 后，账户的 Base URL 可以指向私有、回环或局域网主机（如 Ollama 或 Tailscale 上的主机）。云元数据和链路本地地址仍然禁止访问 |
| `RIALTO_SHUTDOWN_DRAIN_MS` | `4000` | 关闭时等待进行中请求的时间（毫秒，0–600000）。调大时请同时延长容器的停止宽限期 |
| `DATABASE_URL` | 内置 Postgres | 指向外部 PostgreSQL |
| `MIGRATION_DATABASE_URL` | 已设置时取 `DATABASE_URL` | 当 `DATABASE_URL` 使用低权限角色时，用于执行迁移的所有者角色。同一数据库，密码不同 |

如果 `RIALTO_ADMIN_TOKEN`、Cloudflare Access 和 `RIALTO_TRUST_LOCAL` 都没有设置，任何人都无法访问管理 API。

只有 `compose.yaml` 的 `environment:` 中列出的变量会传入容器。要设置 `RIALTO_HARNESS_CONCURRENCY`，请取消该行的注释。`LOG_RETENTION_DAYS` 和 `RIALTO_ENABLE_AGY_CLI` 已经列出，在 `.env` 中设置即可。

### 对外开放

`compose.yaml` 只在 `127.0.0.1` 上以明文 HTTP 发布端口 `3456`。要从其他机器访问，请在前面加上 TLS，例如 `tailscale serve` 或 Cloudflare Tunnel。要使用其他宿主机端口，请在 `.env` 中设置 `PORT`。如需在所有网络接口上发布，请把映射改为 `"${PORT:-3456}:3456"`，且仅限受信任的网络。如果置于 Cloudflare Access 之后，`/v1/*` 和 `/v1beta/*` 必须绕过 Access，因为 API 客户端无法完成它的登录；这两个路径由访问令牌保护。

### 日常运维

```shell
docker compose logs -f rialto                  # 日志
docker compose pull && docker compose up -d    # v4 内升级
docker compose down                            # 停止，数据保留
```

容器以非 root 用户（UID `10001`）运行。Docker 创建新的 `rialto_data` 卷时会将其归该用户所有，无需额外设置。

如果您已有保存在 `./rialto-data` 绑定挂载中的登录信息，新卷不会包含它们。要继续使用该目录，请把 `compose.yaml` 改回 `./rialto-data:/data`，并执行 `sudo chown -R 10001:10001 ./rialto-data`。

请把 `.env`、数据库（`pg_dump`）和 `rialto_data` 卷一起备份。以下命令把该卷复制到文件：

```shell
docker compose exec -T rialto tar -C /data -cf - . > rialto-data.tar
```

`docker compose down -v` 会删除两个卷：数据库和 CLI 登录信息。

## ⬆️ 从 v3 升级

**v4 无法升级 v3 的数据库。** 数据库结构已完全改变。启动时 `entrypoint.sh` 会做一次只读检查，一旦发现 v3 结构，就在任何迁移动到它之前退出。由于设置了 `restart: unless-stopped`，容器随后会反复重启，原因可在 `docker compose logs rialto` 中看到。

请把 v4 与 v3 **并行** 部署：

1. 备份 v3：在 v3 目录中执行 `docker compose exec postgres pg_dump -U postgres rialto > rialto-v3.sql`。
2. 按照快速开始把 v4 安装到 **另一个目录**，这样 Compose 会创建独立的数据库卷。不要在原地替换 v3 的 `compose.yaml`。
3. 如果 v3 仍占用端口 3456，请在 v4 的 `.env` 中添加 `PORT=3457`，并在上述步骤中使用该端口。
4. 在 v4 中重新创建账户、模型路由和令牌。不会导入任何数据，v3 的令牌在 v4 中无效。
5. 把客户端切换过去之后再停掉 v3。确认无误之前请保留它的数据卷。

v4 中同样移除了：Redis、`config.json`、Plan（改用每个令牌的模型限制和速率限制）、`/codex` MCP 服务器、语音合成中继、`provider,model` 写法（改用 `vendor/model` 或模型路由）以及端口 1455 上的浏览器 OAuth 登录。

## 🛠️ 开发

环境要求：Bun、PostgreSQL 17，以及供 `bun install` 使用、带 `read:packages` 权限的 `GH_TOKEN`（`export GH_TOKEN=$(gh auth token)`）。devcontainer（`.devcontainer/`）提供 PostgreSQL，并在新数据卷上创建 `rialto_test` 数据库。

```shell
git submodule update --init      # Biome 的 GritQL 插件
bun install
cp .env.example .env             # 然后设置数据库 URL、RIALTO_MASTER_KEY 和 RIALTO_ADMIN_TOKEN
bun run db:migrate:deploy
bun run dev                      # Vite 在 :16175 同时提供界面和 API
```

用该 `RIALTO_ADMIN_TOKEN` 登录开发界面；或设置 `RIALTO_TRUST_LOCAL=true`，让本机免登录。

### 构建与测试

测试数据库需单独准备，且名称必须包含 `test`。以下命令以 devcontainer 的 PostgreSQL 为前提，请按你的环境修改主机名。

```shell
export TEST_DATABASE_URL=postgres://postgres:password@postgres:5432/rialto_test

bun run db:migrate:test          # 首次执行，以及每次新增迁移之后
bun test                         # 完整测试套件（CI 会加上 RIALTO_SKIP_LIVE_TESTS=1）

bun run browser:install          # 仅首次：安装 Playwright 的 Chromium
bun run build                    # E2E 测试前必须执行
bun run test:e2e                 # 用 dist/ 在 :16199 启动独立服务器后运行
```

未设置 `TEST_DATABASE_URL` 时，`bun test` 会跳过数据库测试，E2E 套件则拒绝启动。

```shell
bunx tsc --noEmit
bunx tsc -p tsconfig.test.json   # 同时检查 __tests__ 的类型
bunx biome check --write src __tests__
bunx knip
```

### 发布

把 `package.json` 的版本号提升到高于最新的 `vX.Y.Z` 标签，然后合并到 `master`。`.github/workflows/deployment.yaml` 会依次执行：

1. 验证该提交（Biome、类型检查、测试）；
2. 把构建出的 `linux/amd64` 镜像连接到 PostgreSQL 做冒烟测试；
3. 发布 `linux/amd64` 和 `linux/arm64` 的 `ghcr.io/tkgstrator/rialto` 镜像（`X.Y.Z`、`X.Y`、`X`、`latest` 以及提交 SHA）；
4. 创建 `vX.Y.Z` 标签（创建后不再移动）和对应的 GitHub Release。

没有由标签触发的流程：手动推送标签不会发布任何内容。合并到 `develop` 会在通过同样的检查后发布 `:develop` 镜像。

变更记录见 [CHANGELOG.md](CHANGELOG.md)，漏洞报告方式见 [SECURITY.md](SECURITY.md)。

## 许可证

MIT。见 `LICENSE`。
