#!/bin/sh
# Container entrypoint: apply pending Prisma migrations BEFORE the server
# boots. src/index.ts assumes the schema already exists — against an
# unmigrated database it would throw P2021.
#
# `prisma migrate deploy` is idempotent (it applies only pending
# migrations), so running it on every container start is safe.
#
# `set -e` makes a failed migration abort the container instead of
# starting the server against a half-initialised DB. compose.yaml
# already gates this on `postgres: condition: service_healthy`.
set -e

# prisma is a runtime dependency (installed locally; prisma.config.ts
# imports `prisma/config`), so this resolves the local, lockfile-pinned
# CLI — no network fetch.
echo "[entrypoint] applying prisma migrations (migrate deploy)..."
if ! bunx prisma migrate deploy; then
  echo "[entrypoint] ERROR: prisma migrate deploy failed." >&2
  echo "[entrypoint] Rialto v4 requires a fresh PostgreSQL database; in-place upgrades from v3 databases are not supported." >&2
  echo "[entrypoint] Provision an empty database (or reset the Postgres volume) and restart." >&2
  exit 1
fi
echo "[entrypoint] migrations applied; starting server"

exec "$@"
