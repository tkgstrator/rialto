# CLAUDE.md

Guidance for Claude Code in this repository. Kept short on purpose: this file only holds what the
code will not tell you.

## What Rialto is

A self-hosted AI gateway. It accepts the Anthropic, OpenAI (Chat Completions, Responses, Images) and
Gemini wire formats, and sends each request to an upstream account: an API key served through the
AI SDK, or a vendor CLI (`claude`, `codex`, `agy`) signed in to a subscription. One package: a Hono
server on Bun plus a React SPA built by Vite, Postgres through Prisma.

v4 was a rewrite. `docs/architecture/`, `docs/guides/`, `docs/plan/` and `mocks/` were not rewritten
with it and largely describe v3 (`src/llms/`, scenarios, providers, `/codex`). Check them against the
source before relying on them; the READMEs are current.

## Rules

- **Never edit `src/components/ui/`** — shadcn owns it; update with
  `bunx shadcn@latest add <component> --overwrite`.
- **Never edit or grep `src/generated/`** — the Prisma client, which inlines the whole schema as one string.
- **Do not start a dev server.** One is normally already running on :16175.
- bun and bunx only, never npm / npx.
- Code comments in English, explaining *why*. `src/prisma/schema.prisma` and `src/core/` are the house style.
- New documentation goes under `docs/`, not the repo root.
- Files under `src/` are limited to 400 lines (`src/generated` and `src/components/ui` excepted); CI enforces it.

## Layout

| Path | Contents |
|---|---|
| `src/index.ts` | Process entry: boot checks, the built SPA, `Bun.serve`, shutdown |
| `src/server.ts` | The Hono app without side effects: `/health`, `/ready`, `/v1`, `/v1beta`, `/api` |
| `src/core/` | The canonical request and response (`ir.ts`), auth, account pool, crypto, rate limits, errors |
| `src/gateway/` | `routes.ts`, `router.ts` and failover; `transformers/` (wire formats), `sdk/` (API keys), `harnesses/` (CLIs) |
| `src/api/admin/` | The admin API, mounted at `/api` |
| `src/db/` | Prisma client and retention |
| `src/prisma/` | `schema.prisma`, whose column comments are the data-model documentation, and migrations |
| `src/app/`, `src/pages/` | The SPA: Usage `/`, Tokens `/tokens`, Accounts `/accounts` |
| `__tests__/`, `e2e/` | `bun test` suites and Playwright |

## Commands

```bash
bun run dev               # Vite on :16175 (SPA + the Hono app). Usually already running.
bun run build
bunx tsc --noEmit
bunx tsc -p tsconfig.test.json   # also typechecks __tests__
bunx biome check --write src __tests__
bunx knip                 # dead code

bun run test              # what CI runs: RIALTO_SKIP_LIVE_TESTS=1 bun test __tests__/
bun run test:e2e          # needs TEST_DATABASE_URL and `bun run build`; starts its own server on :16199
bun run db:migrate:test   # after any Prisma migration
```

- Tests that touch Postgres use the separate `rialto_test` database, and are skipped when
  `TEST_DATABASE_URL` is unset. A missing table means that database is behind: run
  `bun run db:migrate:test`.
- `bun install` needs `GH_TOKEN` with `read:packages`: the `@qtmleap` scope comes from GitHub
  Packages (`bunfig.toml`). `.envrc` fills it from `gh auth token`.

## Code style

Biome, plus GritQL rules in `biome-plugins/` (a git submodule; see its README) and `lint/`. They are
the house rules, whether they report as errors or warnings:

- No `??`, no `|| ''` / `|| []` style fallbacks, no `let`, no `while`, no type assertions.
- No `new Date()` — use dayjs (`src/lib/dayjs`).
- Zod: no bare `z.string()` (say `.nonempty()`, `z.uuid()`, `z.url()`), no optional or nullable
  booleans and arrays, `safeParse` over `parse`.
- TypeScript is strict. Derive types with `z.infer` instead of writing an interface beside a schema.

## Things that are easy to get wrong

- **Every wire format goes through `src/core/ir.ts`.** A transformer decodes into it and encodes out
  of it; upstreams and harnesses see nothing else. Do not translate one format directly into another.
- **The model name alone decides where a request goes**: a `ModelRoute` lists targets in order.
  `vendor/model` reaches an unrouted model only with `RIALTO_ALLOW_PASSTHROUGH=true`. There are no
  scenarios, tiers or routing modes.
- **CLI accounts serve text chat only.** Tools, attachments and tool history need an API key target.
- **The browser bundle** may import `@/core/vendors`, `@/core/request-outcome` and, as types only,
  `@/api/admin/*`. Nothing it reaches may import Node built-ins or Prisma.
- **The server does not migrate.** `entrypoint.sh` does, and refuses a v3 database: v4 needs a fresh
  one. The smoke test in `deployment.yaml` matches its error messages, so change both together.

## UI work

The `ui-mock-diff` skill compares screens with `mocks/` by screenshot diff
(`bun run mocks:css | mocks:serve | mocks:shoot | mocks:diff`). The mocks are of the v3 screens, so
there is no approved mock for the current three.

## CI and Git flow

- `.github/workflows/integration.yaml` checks pull requests and pushes to `develop` and `master`;
  `Build` turns red when any job it needs, E2E included, did not pass. Documentation-only changes skip
  the heavy jobs (`docs/development/ci-change-scope.md`).
- `.github/workflows/deployment.yaml` publishes `:develop` from `develop`. On `master`, a
  `package.json` version newer than the latest tag is verified, smoke-tested, published to GHCR, then
  tagged with a GitHub Release. Nothing is triggered by a tag.
- `feature → develop → master`. Feature PRs target `develop` and are squash-merged. Only `develop`
  may open a PR into `master` (the `pr-base-guard` job); that is the release.
- Commit messages follow `.commitlintrc.yaml` (`ui` and `format` are valid types); header, body and
  footer lines at most 128 characters.
- Do not bump the version in a feature PR. Bumps are their own `chore: bump version to X.Y.Z` PR.

<!-- gh-commit-identity -->
Before creating, rewriting, signing, pushing, or delegating Git commits, read and apply gh-commit-identity at /home/vscode/app/.claude/skills/gh-commit-identity/SKILL.md. Its native checker is mandatory for new or rewritten local commits: printable ASCII English Conventional Commits, 128 counted characters maximum excluding validated final Co-Authored-By lines and their otherwise empty separator; original ASCII and attribution checks cover the whole message and other trailers remain counted, and raw Author/Committer matching the verified human github.com gh identity. Normal checks use the credential-bound cache without API calls; missing or changed cache requires --strict account. Push and native fix apply always verify online without cache fallback. Preserve recognized AI attribution. Use installed guarded Git for ordinary commits and V1 fix. Only explicitly owner-approved existing-history bulk-write may skip per-commit hooks/API; it requires frozen candidates and complete mapping verification before operator-controlled backup/CAS promotion. Never use a global ignore for new commits. Automatically correct only the skill's proven own unpublished safe subset, preserving trees and backup refs, and recheck before one authorized normal push retry. Missing tools/authentication or uncertain refs stops; repairing public/foreign history requires separate authorization. Verify actual delegated new or rewritten local commits. GitHub-generated published merge/squash/rebase history has standing authorization for preservation: establish exact OIDs and origin from live github.com refs and merged-PR metadata, retain original identities/signatures/messages, and automatically skip agent correction and approval requests for those differences. Names, emails, subjects and parent counts alone do not prove origin. Do not use standalone commits checks on this inherited history to trigger repair; use the mandatory native push/pre-push checker on actual outgoing commits. This exception grants no rewrite, force-push, ownership or migration authority and never bypasses a failed native check.
<!-- /gh-commit-identity -->
