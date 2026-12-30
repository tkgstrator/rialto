# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [4.0.0] - Unreleased

A rewrite of the gateway. **A v3 database cannot be upgraded**: see [Upgrading from v3](README.md#%EF%B8%8F-upgrading-from-v3).

### Added

- Anthropic Messages, OpenAI Chat Completions, OpenAI Responses, Gemini `generateContent` and OpenAI-style image endpoints.
- Upstreams served through the vendor SDKs (API keys) or the vendor CLIs (Claude Code, Codex CLI, agy).
- CLI targets serve plain text chat only. They refuse tools, attachments, structured output (`response_format` JSON), `stop` / `stop_sequences` and output limits (`max_tokens` / `max_completion_tokens` / `max_output_tokens`). Anthropic's `/v1/messages` requires `max_tokens`, so CLI-only routes answer it with 400, and mixed routes send it, like any request with an output limit, to an API key target (metered billing).
- Token counts an upstream does not report are estimated, and clients see the same estimate that is logged and counted against the token limit. Image responses leave out `usage` instead.
- Model routes, and several accounts per vendor with priority and failover.
- Access tokens with a model allow list, request and token rate limits, expiry and rotation.
- `GET /ready`, a database readiness check beside the `GET /health` liveness check.
- `LOG_RETENTION_DAYS` (default 14) to prune log files, and configurable retention for request history and quota snapshots.

### Changed

- A new, smaller web UI with three screens: Usage, Tokens and Accounts.
- Configuration is environment variables only; accounts, routes and tokens live in PostgreSQL.
- `compose.yaml` publishes the port on `127.0.0.1` only.

### Removed

- Redis, `config.json`, Plans, the `/codex` MCP server, the text-to-speech relay, the `provider,model` form and the browser OAuth sign-in on port 1455.

### Security

- Stored credentials are encrypted with AES-256-GCM.
- The container runs as the non-root UID `10001`, and the server uses the least-privilege `rialto_app` database role.
- SSRF guard with DNS pinning for custom upstream base URLs.
- Security response headers (CSP, frame, referrer and MIME sniffing protection).
- Failed admin token sign-ins are rate limited.
- `RIALTO_TRUST_LOCAL` is off by default.
