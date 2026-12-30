[![](https://img.shields.io/badge/🇬🇧-English-000aff?style=flat)](README.md)
[![](https://img.shields.io/badge/🇯🇵-日本語-bc002d?style=flat)](README_ja.md)
[![](https://img.shields.io/badge/🇨🇳-中文版-ff0000?style=flat)](README_zh.md)
[![Discord](https://img.shields.io/badge/Discord-%235865F2.svg?&logo=discord&logoColor=white)](https://discord.gg/rdftVMaUcS)
[![](https://img.shields.io/github/license/tkgstrator/rialto)](https://github.com/tkgstrator/rialto/blob/master/LICENSE)

<hr>

> A self-hosted gateway for LLM traffic. It accepts the Anthropic, OpenAI and Gemini wire formats, and sends each request to the upstream accounts you configured: API keys, or a vendor's own CLI signed in to a subscription.

## ✨ Features

- **Four chat formats**: Anthropic Messages, OpenAI Chat Completions, OpenAI Responses and Gemini `generateContent`, plus OpenAI-style image generation and editing.
- **Model routes**: you choose which model names clients may ask for, and which vendors serve each one, in order.
- **Accounts and failover**: several accounts per vendor, tried by priority and remaining quota. A failing account is rested and the next one is asked. Quota is currently measured only for `agy_cli`; `claude_cli` and `codex_cli` accounts are ordered by priority and cooldown.
- **API keys and CLI subscriptions**: Anthropic, OpenAI, Gemini and OpenAI-compatible keys, or Claude Code, Codex CLI and agy accounts.
- **Access tokens**: per-client tokens with a model allow list, requests-per-minute and tokens-per-minute limits, an expiry date and rotation.
- **Usage**: tokens, estimated cost, per-account quota and recent requests.
- **Docker Compose deployment**: Rialto and PostgreSQL. Credentials are encrypted at rest.

## 🖥️ Web UI

Served on port **3456**, behind an admin sign-in. It has three screens, in English:

| Screen | Route | What you do there |
|---|---|---|
| **Usage** | `/` | Traffic, cost by model, account quota and recent requests |
| **Tokens** | `/tokens` | Create, edit, rotate and delete the tokens your clients use |
| **Accounts** (page heading "Accounts & models") | `/accounts` | Add upstream accounts, sign CLI accounts in, define model routes |

## 🚀 Quick Start

You need [Docker](https://docs.docker.com/get-docker/) with Docker Compose v2, `curl` and `openssl`.

### 1. Get `compose.yaml` and create the secrets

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

Run this block once. It overwrites `.env`, and a new `RIALTO_MASTER_KEY` cannot read the credentials already stored.

| Variable | Purpose |
|---|---|
| `RIALTO_MASTER_KEY` | Encrypts stored account credentials. Keep a copy somewhere safe |
| `RIALTO_ADMIN_TOKEN` | What you type to sign in to the web UI |
| `POSTGRES_PASSWORD` | The database owner, used only to run migrations at start |
| `RIALTO_APP_DB_PASSWORD` | The `rialto_app` database role the server runs as. Must differ from `POSTGRES_PASSWORD` |

Keep the database passwords URL-safe (the hex values above are): `compose.yaml` puts them into a connection URL. Variables already exported in your shell override `.env`, so unset `DATABASE_URL` if you have one.

### 2. Start

```shell
docker compose up -d
curl --retry 30 --retry-delay 2 --retry-all-errors -fsS http://localhost:3456/health
```

The second command waits for the server and prints `{"status":"ok","version":"…"}`. If it never does, read `docker compose logs rialto`.

> **If Docker cannot pull `ghcr.io/tkgstrator/rialto:4`** (for example, before the v4 release is published), build the image yourself, then run `docker compose up -d` again. The build reads `@qtmleap` packages from GitHub Packages, so it needs a token with `read:packages`:
>
> ```shell
> git clone https://github.com/tkgstrator/rialto.git rialto-src   # check out the v4 branch or tag
> export GH_TOKEN=$(gh auth token)
> docker build --secret id=gh_token,env=GH_TOKEN -t ghcr.io/tkgstrator/rialto:4 rialto-src
> ```

### 3. Sign in

Open <http://localhost:3456> and enter the value printed by:

```shell
grep RIALTO_ADMIN_TOKEN .env
```

The sign-in lasts until you close the tab.

The port is published on `127.0.0.1` only, so this works from the machine running Docker. To reach it from elsewhere, see [Exposing Rialto](#exposing-rialto).

### 4. Add an account, a model and a token

1. **Accounts → Accounts tab → Add account.** Give it a name, choose Type **API key** and a Vendor, paste the key, and save.
2. **Accounts → Models tab → Add model route.** Set **Model name clients send** to `my-model`. Under **Target 1**, pick the same Vendor and enter as **Upstream model** a model ID your key can use. Save.
3. **Tokens → Create token.** Give it a name and create it. Copy the token: it is shown only once.

### 5. Send the first request

```shell
export RIALTO_TOKEN='rialto_paste-your-token-here'

curl http://localhost:3456/v1/chat/completions \
  -H "Authorization: Bearer $RIALTO_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"model":"my-model","messages":[{"role":"user","content":"reply pong"}]}'
```

## 🔌 Accounts

| Type | Vendors | How it is served |
|---|---|---|
| **API key** | Anthropic, OpenAI, Gemini, OpenAI-compatible | Through the vendor's SDK. An OpenAI-compatible account needs a base URL |
| **CLI harness** | Claude CLI, Codex CLI, agy CLI | Rialto runs the vendor's CLI, which is included in the image |

A custom base URL for Anthropic, OpenAI or Gemini must be a public `https://` address. Local, private-network and `http://` servers go in an OpenAI-compatible account. Stored keys can be replaced but never read back.

After adding a CLI account, open its sign-in from the Accounts table:

| Vendor | Sign-in options |
|---|---|
| Claude CLI | A token from `claude setup-token`, or the contents of `.credentials.json` |
| Codex CLI | Device sign-in (open the link, enter the code), or the contents of `auth.json` |
| agy CLI | Open the link, then paste the authorization code or callback URL |

CLI sign-ins are kept in the Docker volume `rialto_data`. They are live credentials: keep copies of that volume out of Git and out of shared backups.

> **CLI accounts serve text chat only.** A request with tools, attachments or tool history is refused with **400** unless the model also has an API key target. Coding agents such as Claude Code and Codex CLI send tools, so give them an API key target.
>
> The same applies to requests a CLI cannot be held to: structured output (`response_format` JSON), stop sequences (`stop` / `stop_sequences`) and output limits (`max_tokens` / `max_completion_tokens` / `max_output_tokens`).
>
> **`/v1/messages` never reaches a CLI account.** Anthropic's protocol requires `max_tokens` on every request, so a model with only CLI targets answers `/v1/messages` with **400**. A model with both kinds of target sends `/v1/messages`, and any other request with an output limit, to its API key target, which is **metered billing**, not your subscription.

> **Terms of service:** serving other applications from a personal subscription may violate the vendor's usage policies. Check them before you do; you use this at your own risk.

## 🧭 Model routes, failover and limits

- A **model route** maps the name a client sends to one or more targets (vendor, account or "any account", upstream model, priority). Lower priority is tried first.
- A client may also send `vendor/model`, such as `openai/<model ID>`, using the vendor keys `anthropic`, `openai`, `gemini`, `openai_compat`, `claude_cli`, `codex_cli` or `agy_cli`. If a route covers that model, only its targets of that vendor are used; if none does, the request is refused with **404**, unless `RIALTO_ALLOW_PASSTHROUGH=true` is set, which sends the model ID to that vendor as written. A model name that matches no route and contains `..`, `?`, `#` or a leading `-` is refused with **400**. A disabled route stays disabled under either name.
- On an upstream failure that another account could answer, Rialto moves on without waiting: the failed account is cooled down (or marked invalid when its credential is refused), then the next account, then the next target, is tried.
- Each **access token** can be limited to chosen models (**403** otherwise), to requests and tokens per minute (**429** with `retry-after`), and to an expiry date. The per-minute counters are held in memory and reset on restart.
- Cost on the Usage screen is an estimate from the prices you enter on the model route. Without prices, cost stays blank.

## 🚪 API endpoints

| Method and path | Format |
|---|---|
| `POST /v1/messages`, `POST /v1/messages/count_tokens` | Anthropic |
| `POST /v1/chat/completions` | OpenAI Chat Completions |
| `POST /v1/responses` | OpenAI Responses |
| `POST /v1/images/generations`, `POST /v1/images/edits` | OpenAI Images (OpenAI, OpenAI-compatible or Gemini API key accounts) |
| `GET /v1/models`, `GET /v1/models/{id}` | OpenAI list, or Anthropic's when `anthropic-version` is sent |
| `POST /v1beta/models/{model}:generateContent`, `:streamGenerateContent`, `:countTokens` | Gemini |
| `GET /v1beta/models`, `GET /v1beta/models/{id}` | Gemini |
| `GET /health` | No authentication. Liveness: **200** while the server is running |
| `GET /ready` | No authentication. Database readiness: **200**, or **503** while the database cannot answer |

`/v1` and `/v1beta` accept only tokens issued on the Tokens screen, sent as `Authorization: Bearer`, `x-api-key`, `x-goog-api-key` or `?key=`. Errors come back in the calling SDK's own envelope.

**Claude Code** (needs an API key target, and, for the models it asks for, a route, a `vendor/model` name over a route, or `RIALTO_ALLOW_PASSTHROUGH=true`):

```shell
ANTHROPIC_BASE_URL=http://localhost:3456 ANTHROPIC_AUTH_TOKEN="$RIALTO_TOKEN" claude
```

**OpenAI SDKs**: set the base URL to `http://localhost:3456/v1` and use the access token as the API key.

## ⚙️ Configuration

Rialto is configured by environment variables; accounts, routes and tokens live in PostgreSQL. There is no config file.

| Variable | Default | Purpose |
|---|---|---|
| `RIALTO_MASTER_KEY` | required | 32 bytes, base64 or hex |
| `RIALTO_ADMIN_TOKEN` | unset | Admin sign-in for the UI and `/api/*` |
| `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD` | unset | Accept Cloudflare Access sign-in on `/api/*`. Both are needed |
| `RIALTO_TRUST_LOCAL` | unset | `true` lets a browser on the same machine in without a credential. It has no effect through a published Docker port, proxy or tunnel |
| `RIALTO_LOG_RETENTION_DAYS` | `90` | How long request history (`RequestLog` rows in PostgreSQL) is kept, 1 to 3650 days |
| `LOG_RETENTION_DAYS` | `14` | How long the daily JSON-lines log files on disk (`~/.rialto/logs`) are kept, 1 to 3650 days |
| `RIALTO_QUOTA_SNAPSHOT_RETENTION_DAYS` | `14` | Quota history retention, 1 to 3650 |
| `RIALTO_HARNESS_CONCURRENCY` | `4` | Concurrent requests per CLI vendor |
| `RIALTO_ENABLE_AGY_CLI` | `false` | `true` enables `agy_cli` accounts. They stay disabled until you opt in |
| `RIALTO_ALLOW_PASSTHROUGH` | `false` | `true` lets `vendor/model` reach a model that no route covers |
| `RIALTO_ALLOW_PRIVATE_UPSTREAMS` | `false` | `true` lets an account's base URL point to a private, loopback or LAN host (such as Ollama, or a host on Tailscale). Cloud metadata and link-local addresses stay blocked |
| `RIALTO_SHUTDOWN_DRAIN_MS` | `4000` | How long shutdown waits for requests under way, in milliseconds (0 to 600000). If you raise it, raise the container's stop grace period too |
| `DATABASE_URL` | bundled Postgres | Point Rialto at an external PostgreSQL |
| `MIGRATION_DATABASE_URL` | `DATABASE_URL` if set | Optional owner role for migrations, when `DATABASE_URL` is a less privileged role. Same database, different password |

With none of `RIALTO_ADMIN_TOKEN`, Cloudflare Access or `RIALTO_TRUST_LOCAL`, nobody can reach the admin API.

Only variables listed under `environment:` in `compose.yaml` reach the container. To set `RIALTO_HARNESS_CONCURRENCY`, uncomment its line there. `LOG_RETENTION_DAYS` and `RIALTO_ENABLE_AGY_CLI` are already listed, so setting them in `.env` is enough.

### Exposing Rialto

`compose.yaml` publishes port `3456` on `127.0.0.1` only, over plain HTTP. To reach it from other machines, put TLS in front, for example with `tailscale serve` or Cloudflare Tunnel. Set `PORT` in `.env` to use another host port. To publish on every interface instead, change the mapping to `"${PORT:-3456}:3456"`, on a trusted network only. Behind Cloudflare Access, `/v1/*` and `/v1beta/*` must bypass Access, because API clients cannot complete its sign-in; access tokens protect them.

### Operations

```shell
docker compose logs -f rialto                  # logs
docker compose pull && docker compose up -d    # update within v4
docker compose down                            # stop; data is kept
```

The container runs as the non-root user UID `10001`. Docker gives a new `rialto_data` volume to that user, so there is nothing to set up.

If you already have sign-ins in a `./rialto-data` bind mount, the new volume starts without them. To keep using the directory, put `./rialto-data:/data` back in `compose.yaml` and run `sudo chown -R 10001:10001 ./rialto-data`.

Back up `.env`, the database (`pg_dump`) and the `rialto_data` volume together. This copies the volume to a file:

```shell
docker compose exec -T rialto tar -C /data -cf - . > rialto-data.tar
```

`docker compose down -v` deletes both volumes: the database and the CLI sign-ins.

## ⬆️ Upgrading from v3

**v4 cannot upgrade a v3 database.** The schema changed completely. On start, `entrypoint.sh` runs a read-only check, and if it finds a v3 schema it exits before any migration touches it. With `restart: unless-stopped` the container then restarts in a loop, and `docker compose logs rialto` shows why.

Deploy v4 **side by side**:

1. Back up v3: in the v3 directory, `docker compose exec postgres pg_dump -U postgres rialto > rialto-v3.sql`.
2. Install v4 with the Quick Start in a **different directory**, so Compose creates a separate database volume. Do not replace the v3 `compose.yaml` in place.
3. If v3 is still running on port 3456, add `PORT=3457` to the v4 `.env` and use that port in the steps above.
4. Re-create accounts, model routes and tokens in v4. Nothing is imported, and v3 tokens stop working there.
5. Move clients over, then stop v3. Keep its volume until you are sure.

Also gone in v4: Redis, `config.json`, Plans (use per-token model and rate limits), the `/codex` MCP server, the text-to-speech relay, the `provider,model` form (use `vendor/model` or a model route) and the browser OAuth sign-in on port 1455.

## 🛠️ Development

Requirements: Bun, PostgreSQL 17, and `GH_TOKEN` with `read:packages` for `bun install` (`export GH_TOKEN=$(gh auth token)`). The devcontainer (`.devcontainer/`) provides PostgreSQL and creates the `rialto_test` database on a fresh volume.

```shell
git submodule update --init      # Biome's GritQL plugins
bun install
cp .env.example .env             # then set the database URLs, RIALTO_MASTER_KEY and RIALTO_ADMIN_TOKEN
bun run db:migrate:deploy
bun run dev                      # Vite on :16175, serving the UI and the API
```

Sign in to the dev UI with that `RIALTO_ADMIN_TOKEN`, or set `RIALTO_TRUST_LOCAL=true` to skip it on the same machine.

### Build and test

The test database is separate, and its name must contain `test`. These commands assume the devcontainer's PostgreSQL; change the host to match yours.

```shell
export TEST_DATABASE_URL=postgres://postgres:password@postgres:5432/rialto_test

bun run db:migrate:test          # once, and after every migration
bun test                         # full suite (CI adds RIALTO_SKIP_LIVE_TESTS=1)

bun run browser:install          # once: Playwright's Chromium
bun run build                    # required before the E2E tests
bun run test:e2e                 # starts its own server from dist/ on :16199
```

Without `TEST_DATABASE_URL`, `bun test` skips the database tests and the E2E suite refuses to start.

```shell
bunx tsc --noEmit
bunx tsc -p tsconfig.test.json   # also typechecks __tests__
bunx biome check --write src __tests__
bunx knip
```

### Releasing

Merge to `master` with a `package.json` version newer than the latest `vX.Y.Z` tag. `.github/workflows/deployment.yaml` then:

1. verifies the commit (Biome, typecheck, tests),
2. smoke-tests the built `linux/amd64` image against PostgreSQL,
3. publishes `ghcr.io/tkgstrator/rialto` for `linux/amd64` and `linux/arm64` (`X.Y.Z`, `X.Y`, `X`, `latest` and the commit SHA),
4. creates the `vX.Y.Z` tag, which is never moved, and its GitHub Release.

There is no tag trigger: pushing a tag by hand publishes nothing. A merge to `develop` publishes the `:develop` image after the same checks.

See [CHANGELOG.md](CHANGELOG.md) for changes and [SECURITY.md](SECURITY.md) to report a vulnerability.

## License

MIT. See `LICENSE`.
