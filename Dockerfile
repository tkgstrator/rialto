# syntax=docker/dockerfile:1
# Production image for the consolidated Vite + Hono app, for linux/amd64 and
# linux/arm64.
#
# Multi-stage: `harnesses` downloads the three vendor CLIs that
# subscription accounts are served with; the builder carries
# devDependencies (vite, prisma CLI, …) to build the SPA + generate the
# Prisma client; the runtime image installs production deps only.
#
# Runtime executes TS source directly with Bun (no dist server bundle):
# `bun --tsconfig-override tsconfig.runtime.json src/index.ts`, so the
# image still needs src/, the prod node_modules, the generated Prisma
# client and the Vite SPA dist.

# ---------- harnesses --------------------------------------------------
# Downloads only, nothing for the target platform is executed, so it runs on
# the build machine's own platform and needs no emulation. It copies nothing
# from the source tree either: the layer is reused until a version changes.
FROM --platform=$BUILDPLATFORM oven/bun:1.4.5 AS harnesses
ARG TARGETARCH
# The flags in src/gateway/harnesses/ were checked against these. Keep Codex
# in step with @openai/codex in package.json.
ARG CLAUDE_VERSION=2.1.358
ARG CODEX_VERSION=0.180.0
# Google publishes only its current version, so this cannot select one. It
# is the version expected, and the build fails when it gets another: a CLI
# nobody has tried must not reach an image by itself. After a release, check
# the flags and output parsers against it, then change this.
ARG AGY_VERSION=1.6.6
WORKDIR /harnesses
COPY <<'EOF' /tmp/fetch.ts
import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'

const { TARGETARCH, CLAUDE_VERSION, CODEX_VERSION, AGY_VERSION } = process.env
const arch = { amd64: 'x64', arm64: 'arm64' }[TARGETARCH]
if (arch === undefined) throw new Error(`no CLI builds for ${TARGETARCH}`)

const get = async (url) => {
  const response = await fetch(url)
  if (!response.ok) throw new Error(`${response.status} for ${url}`)
  return response
}

const download = async (url, algorithm, encoding, expected) => {
  const bytes = new Uint8Array(await (await get(url)).arrayBuffer())
  const actual = createHash(algorithm).update(bytes).digest(encoding)
  if (actual !== expected) throw new Error(`checksum mismatch for ${url}`)
  return bytes
}

const extract = async (archive, into, ...args) => {
  mkdirSync(into, { recursive: true })
  const tar = Bun.spawn(['tar', '-xzf', '-', '-C', into, ...args], { stdin: archive, stderr: 'inherit' })
  if ((await tar.exited) !== 0) throw new Error(`could not extract into ${into}`)
}

const claude = async () => {
  const base = `https://downloads.claude.ai/claude-code-releases/${CLAUDE_VERSION}`
  const manifest = await (await get(`${base}/manifest.json`)).json()
  const { checksum } = manifest.platforms[`linux-${arch}`]
  writeFileSync('bin/claude', await download(`${base}/linux-${arch}/claude`, 'sha256', 'hex', checksum))
  chmodSync('bin/claude', 0o755)
}

// The platform package holds the native binary; @openai/codex itself is a
// Node wrapper around it.
const codex = async () => {
  const { dist } = await (await get(`https://registry.npmjs.org/@openai/codex/${CODEX_VERSION}-linux-${arch}`)).json()
  const [algorithm, expected] = dist.integrity.split(/-(.*)/s)
  await extract(await download(dist.tarball, algorithm, 'base64', expected), 'codex', '--strip-components=3')
}

const agy = async () => {
  const manifests = 'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests'
  const { version, url, sha512 } = await (await get(`${manifests}/linux_${TARGETARCH}.json`)).json()
  if (version !== AGY_VERSION) {
    console.error(`expected agy ${AGY_VERSION}, but Google now publishes ${version}; update AGY_VERSION`)
    process.exit(1)
  }
  await extract(await download(url, 'sha512', 'hex', sha512), 'agy', 'antigravity')
}

mkdirSync('bin', { recursive: true })
await Promise.all([claude(), codex(), agy()])
EOF
RUN bun /tmp/fetch.ts && find . -maxdepth 3 | sort

# ---------- builder ----------------------------------------------------
FROM oven/bun:1.4.5 AS builder
WORKDIR /app

# Order matters: prisma.config.ts + src/prisma/schema.prisma must be in
# place before `bun install` (package.json postinstall runs
# `prisma generate`).
COPY package.json bun.lock bunfig.toml ./
COPY tsconfig.json tsconfig.base.json tsconfig.runtime.json biome.json ./
COPY index.html vite.config.mts prisma.config.ts ./
# Vite copies public/ into dist/ verbatim. Without it the build still
# succeeds, and the SPA fallback then answers /sw.js, /manifest.json and
# every icon with index.html — a text/html worker the browser refuses.
COPY public ./public
COPY scripts ./scripts
COPY src ./src

# Retry once: bun's tarball extraction (large @electric-sql/pglite, pulled
# via prisma → @prisma/dev) is intermittently flaky under QEMU arm64.
#
# The devDependencies include @qtmleap packages from GitHub Packages, which
# wants a token even to read (bunfig.toml). It comes in as a build secret,
# so no layer of the image holds it:
#   docker build --secret id=gh_token,env=GH_TOKEN .
# The runtime stage installs production dependencies only and needs none.
RUN --mount=type=secret,id=gh_token \
    export GH_TOKEN="$(cat /run/secrets/gh_token 2>/dev/null)"; \
    bun install --frozen-lockfile || bun install --frozen-lockfile
RUN bunx prisma generate
RUN bun run build

# ---------- runtime ----------------------------------------------------
FROM oven/bun:1.4.5
WORKDIR /app

# agy is a Go program and trusts only the system's CA certificates, which
# this base image does not have.
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# Before the sources, so that a code change does not copy a gigabyte again.
COPY --from=harnesses /harnesses /opt/harnesses
RUN ln -s /opt/harnesses/bin/claude /usr/local/bin/claude \
    && ln -s /opt/harnesses/codex/bin/codex /usr/local/bin/codex \
    && ln -s /opt/harnesses/agy/antigravity /usr/local/bin/agy

# Updates come with a new image: one made at run time would be lost with the
# container, and could change a CLI's output format under the parsers.
ENV AGY_CLI_DISABLE_AUTO_UPDATE=true \
    DISABLE_AUTOUPDATER=1 \
    RIALTO_DATA_DIR=/data

# Sources needed to resolve + run.
COPY LICENSE package.json bun.lock ./
COPY tsconfig.json tsconfig.base.json tsconfig.runtime.json biome.json ./
COPY prisma.config.ts ./
COPY src ./src

# Production deps only — drops vite, biome, typescript,
# playwright, … `prisma` is a runtime dep (the entrypoint runs
# `prisma migrate deploy` and prisma.config.ts imports `prisma/config`),
# Scripts are skipped here (the generated client is copied from the
# builder below) and the built SPA also comes from the builder.
# --frozen-lockfile matches the builder: bun.lock is authoritative after
# the CDN tarball hashes were re-aligned (commit e98a703). Retried once for
# the same QEMU arm64 tarball-extraction flakiness as the builder stage.
RUN bun install --production --frozen-lockfile --ignore-scripts \
    || bun install --production --frozen-lockfile --ignore-scripts

# Build outputs the production-only install does not reproduce.
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/src/generated ./src/generated

COPY entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod +x /usr/local/bin/docker-entrypoint.sh

# Installed without scripts, Prisma would download its schema engine into
# node_modules on the first start, where the user below may not write.
RUN bunx prisma version

# The server handles requests from the network and starts CLIs on behalf of
# clients, neither of which needs root. A new named volume takes its owner
# from /data below. A fixed id, so that a bind mount can be given to it from
# the host: chown -R 10001:10001 <directory>
RUN groupadd --gid 10001 rialto \
    && useradd --uid 10001 --gid rialto --create-home --shell /usr/sbin/nologin rialto \
    && install -d -o rialto -g rialto -m 0700 /data

# Holds the CLIs' sign-ins (accounts/<vendor>/<account id>). Without a volume
# here every account has to sign in again after each update. Declared after
# the chown above, or a new volume would belong to root.
VOLUME /data

USER rialto

EXPOSE 3456

HEALTHCHECK --interval=30s --timeout=10s --start-period=40s --retries=3 \
    CMD bun -e "fetch('http://127.0.0.1:'+(process.env.PORT||3456)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]
CMD ["bun", "--tsconfig-override", "tsconfig.runtime.json", "src/index.ts"]
