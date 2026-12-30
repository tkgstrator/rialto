#!/bin/sh
# Container entrypoint: apply pending Prisma migrations BEFORE the server
# boots. src/index.ts assumes the schema already exists — against an
# unmigrated database it would throw P2021.
#
# `prisma migrate deploy` is idempotent (it applies only pending
# migrations), so running it on every container start is safe.
#
# When MIGRATION_DATABASE_URL is set, preflight, migrations, and least-privilege
# runtime role provisioning run against MIGRATION_DATABASE_URL, and
# MIGRATION_DATABASE_URL is unset before starting the runtime server against
# DATABASE_URL.
#
# `set -e` makes a failed migration abort the container instead of
# starting the server against a half-initialised DB. compose.yaml
# already gates this on `postgres: condition: service_healthy`.
set -e

MIGRATION_URL="${MIGRATION_DATABASE_URL:-$DATABASE_URL}"

# Fail fast if MIGRATION_DATABASE_URL and DATABASE_URL disagree on target
# database or reuse the same password across distinct roles.
if [ -n "$MIGRATION_DATABASE_URL" ] && [ -n "$DATABASE_URL" ] && [ "$MIGRATION_DATABASE_URL" != "$DATABASE_URL" ]; then
  if ! bun -e '
import { parse } from "pg-connection-string";
const migrationRaw = process.env.MIGRATION_DATABASE_URL;
const runtimeRaw = process.env.DATABASE_URL;
if (!migrationRaw || !runtimeRaw) process.exit(0);

function parsePgUrl(label, raw) {
  let parsed;
  try {
    parsed = parse(raw);
  } catch {
    console.error(`[entrypoint] ERROR: ${label} is not a valid PostgreSQL connection string.`);
    process.exit(1);
  }
  const rawHost = parsed.host || "localhost";
  const host = rawHost.startsWith("/") ? rawHost : rawHost.toLowerCase();
  const port = String(parsed.port || "5432");
  const database = parsed.database || "";
  const user = parsed.user || "";
  const password = parsed.password || "";
  return { host, port, database, user, password };
}

const mig = parsePgUrl("MIGRATION_DATABASE_URL", migrationRaw);
const run = parsePgUrl("DATABASE_URL", runtimeRaw);

if (!mig.database || !run.database) {
  console.error("[entrypoint] ERROR: Both MIGRATION_DATABASE_URL and DATABASE_URL must include a database name.");
  process.exit(1);
}

if (mig.host !== run.host || mig.port !== run.port || mig.database !== run.database) {
  console.error(
    `[entrypoint] ERROR: MIGRATION_DATABASE_URL (${mig.host}:${mig.port}/${mig.database}) and DATABASE_URL (${run.host}:${run.port}/${run.database}) must point to the same PostgreSQL host, port, and database.`
  );
  process.exit(1);
}

if (mig.user !== run.user && mig.password === run.password) {
  console.error(
    `[entrypoint] ERROR: DATABASE_URL user "${run.user}" and MIGRATION_DATABASE_URL user "${mig.user}" must not share the same password. Set a distinct RIALTO_APP_DB_PASSWORD.`
  );
  process.exit(1);
}
'; then
    exit 1
  fi
fi

# Read-only preflight: detect an existing Rialto v3 database before Prisma
# touches `_prisma_migrations` so v3 data is never altered on a failed start.
echo "[entrypoint] checking database schema compatibility..."
preflight_rc=0
MIGRATION_URL="$MIGRATION_URL" bun -e '
import { Client } from "pg";
const url = process.env.MIGRATION_URL;
if (!url) process.exit(0);
const client = new Client({
  connectionString: url,
  connectionTimeoutMillis: 5000,
  statement_timeout: 5000,
  application_name: "rialto-preflight"
});
await client.connect();
try {
  const { rows } = await client.query(`
    SELECT
      current_schema() AS schema_name,
      EXISTS (
        SELECT 1 FROM information_schema.tables
        WHERE table_schema = current_schema() AND table_name = '\''AccessToken'\''
      ) AS has_access_token,
      EXISTS (
        SELECT 1 FROM information_schema.tables
        WHERE table_schema = current_schema() AND table_name = '\''ModelRoute'\''
      ) AS has_model_route
  `);
  const row = rows[0];
  if (row && row.has_access_token && !row.has_model_route) {
    const schema = row.schema_name || "public";
    console.error(`[entrypoint] ERROR: Detected an existing Rialto v3 database schema (${schema}."AccessToken" exists without ${schema}."ModelRoute").`);
    console.error("[entrypoint] Rialto v4 requires a fresh PostgreSQL database; in-place upgrades from v3 are not supported.");
    console.error("[entrypoint] Back up your v3 database first (e.g. pg_dump) before provisioning a separate empty database. Do NOT wipe or delete existing data without a verified backup.");
    process.exit(42);
  }
} finally {
  await client.end();
}
' || preflight_rc=$?
if [ "$preflight_rc" -eq 42 ]; then
  exit 1
elif [ "$preflight_rc" -ne 0 ]; then
  echo "[entrypoint] ERROR: database schema preflight check failed (exit $preflight_rc)." >&2
  exit 1
fi

# prisma is a runtime dependency (installed locally; prisma.config.ts
# imports `prisma/config`), so this resolves the local, lockfile-pinned
# CLI — no network fetch.
echo "[entrypoint] applying prisma migrations (migrate deploy)..."
if ! DATABASE_URL="$MIGRATION_URL" bunx prisma migrate deploy; then
  echo "[entrypoint] ERROR: prisma migrate deploy failed." >&2
  echo "[entrypoint] Inspect the migration error above and take a full database backup before attempting any recovery." >&2
  echo "[entrypoint] Note: Rialto v4 requires a fresh PostgreSQL database; in-place upgrades from v3 are not supported." >&2
  exit 1
fi

# Provision or refresh the least-privilege runtime role when MIGRATION_DATABASE_URL
# is configured separately from DATABASE_URL.
if [ -n "$MIGRATION_DATABASE_URL" ] && [ -n "$DATABASE_URL" ] && [ "$MIGRATION_DATABASE_URL" != "$DATABASE_URL" ]; then
  echo "[entrypoint] ensuring least-privilege runtime database role..."
  if ! bun -e '
import { Client } from "pg";
import { parse } from "pg-connection-string";
const migrationUrl = process.env.MIGRATION_DATABASE_URL;
const runtimeUrl = process.env.DATABASE_URL;
if (!migrationUrl || !runtimeUrl) process.exit(0);

const parsedRuntime = parse(runtimeUrl);
const appUser = parsedRuntime.user || "";
const appPassword = parsedRuntime.password || "";
const appDb = parsedRuntime.database || "";

if (!appUser || !appPassword || !appDb) {
  console.error("[entrypoint] ERROR: DATABASE_URL must include username, password, and database name when MIGRATION_DATABASE_URL is set.");
  process.exit(1);
}

const client = new Client({
  connectionString: migrationUrl,
  connectionTimeoutMillis: 5000,
  statement_timeout: 15000,
  application_name: "rialto-role-bootstrap"
});
await client.connect();
try {
  const whoami = await client.query("SELECT current_user AS migration_user");
  if (whoami.rows[0]?.migration_user === appUser) {
    console.warn(`[entrypoint] WARN: DATABASE_URL user "${appUser}" matches MIGRATION_DATABASE_URL user; skipping role bootstrap.`);
    process.exit(0);
  }
  await client.query("BEGIN");
  try {
    await client.query(
      "SELECT set_config($1, $2, true), set_config($3, $4, true), set_config($5, $6, true)",
      ["rialto.app_user", appUser, "rialto.app_password", appPassword, "rialto.app_db", appDb]
    );
    await client.query(`
      DO $bootstrap$
      DECLARE
        v_user         text := current_setting('\''rialto.app_user'\'');
        v_pass         text := current_setting('\''rialto.app_password'\'');
        v_db           text := current_setting('\''rialto.app_db'\'');
        v_schema       text := current_schema();
        v_has_elevated boolean;
      BEGIN
        IF v_schema IS NULL THEN
          RAISE EXCEPTION '\''current_schema() is null; cannot grant runtime privileges'\'';
        END IF;

        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_user) THEN
          EXECUTE format('\''CREATE ROLE %I LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION'\'', v_user, v_pass);
        ELSE
          SELECT (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)
            INTO v_has_elevated
            FROM pg_roles
            WHERE rolname = v_user;
          IF COALESCE(v_has_elevated, FALSE) THEN
            RAISE EXCEPTION '\''Runtime database role % has elevated privileges; refusing to start'\'', v_user;
          END IF;
          EXECUTE format('\''ALTER ROLE %I LOGIN PASSWORD %L NOINHERIT'\'', v_user, v_pass);
        END IF;

        EXECUTE '\''REVOKE CREATE ON SCHEMA public FROM PUBLIC'\'';
        EXECUTE format('\''REVOKE CREATE ON SCHEMA public FROM %I'\'', v_user);
        IF v_schema <> '\''public'\'' THEN
          EXECUTE format('\''REVOKE CREATE ON SCHEMA %I FROM %I'\'', v_schema, v_user);
        END IF;

        EXECUTE format('\''GRANT CONNECT ON DATABASE %I TO %I'\'', v_db, v_user);
        EXECUTE format('\''GRANT USAGE ON SCHEMA %I TO %I'\'', v_schema, v_user);
        EXECUTE format('\''GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA %I TO %I'\'', v_schema, v_user);
        EXECUTE format('\''GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA %I TO %I'\'', v_schema, v_user);
        EXECUTE format('\''ALTER DEFAULT PRIVILEGES IN SCHEMA %I GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO %I'\'', v_schema, v_user);
        EXECUTE format('\''ALTER DEFAULT PRIVILEGES IN SCHEMA %I GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO %I'\'', v_schema, v_user);
        IF to_regclass(format('\''%I.%I'\'', v_schema, '\''_prisma_migrations'\'')) IS NOT NULL THEN
          EXECUTE format('\''REVOKE ALL ON TABLE %I.%I FROM %I'\'', v_schema, '\''_prisma_migrations'\'', v_user);
        END IF;
      END
      $bootstrap$;
    `);
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  }
} finally {
  await client.end();
}
'; then
    echo "[entrypoint] ERROR: failed to provision least-privilege runtime database role." >&2
    exit 1
  fi
fi

# Drop privileged migration credentials before verifying runtime access and
# starting the runtime server.
unset MIGRATION_DATABASE_URL

# Verify the runtime DATABASE_URL connects to a migrated Rialto v4 database
# with working runtime privileges (and not an unmigrated v3 database).
if [ -n "$DATABASE_URL" ]; then
  echo "[entrypoint] verifying runtime database schema and privileges..."
  if ! bun -e '
import { Client } from "pg";
const url = process.env.DATABASE_URL;
if (!url) process.exit(0);
const client = new Client({
  connectionString: url,
  connectionTimeoutMillis: 5000,
  statement_timeout: 5000,
  application_name: "rialto-runtime-verify"
});
await client.connect();
try {
  const { rows } = await client.query(`
    SELECT
      current_schema() AS schema_name,
      EXISTS (
        SELECT 1
        FROM pg_catalog.pg_class c
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = current_schema()
          AND c.relname = '\''AccessToken'\''
          AND c.relkind IN ('\''r'\'', '\''p'\'')
      ) AS has_access_token,
      EXISTS (
        SELECT 1
        FROM pg_catalog.pg_class c
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = current_schema()
          AND c.relname = '\''ModelRoute'\''
          AND c.relkind IN ('\''r'\'', '\''p'\'')
      ) AS has_model_route,
      EXISTS (
        SELECT 1
        FROM pg_catalog.pg_attribute a
        JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = current_schema()
          AND c.relname = '\''Account'\''
          AND a.attname = '\''version'\''
          AND a.attnum > 0
          AND NOT a.attisdropped
      ) AS has_account_version
  `);
  const row = rows[0];
  const schema = row?.schema_name || "public";
  if (row?.has_access_token && !row?.has_model_route) {
    console.error(`[entrypoint] ERROR: Runtime DATABASE_URL points to an unmigrated Rialto v3 database (${schema}."AccessToken" exists without ${schema}."ModelRoute").`);
    process.exit(1);
  }
  if (!row?.has_model_route || !row?.has_account_version) {
    console.error(`[entrypoint] ERROR: Runtime DATABASE_URL does not have the required Rialto v4 schema in "${schema}" (has_model_route=${Boolean(row?.has_model_route)}, has_account_version=${Boolean(row?.has_account_version)}).`);
    process.exit(1);
  }
  await client.query(`SELECT 1 FROM "ModelRoute" LIMIT 1`);
  await client.query(`SELECT "version" FROM "Account" LIMIT 1`);
} finally {
  await client.end();
}
'; then
    echo "[entrypoint] ERROR: runtime database v4 schema/privilege verification failed." >&2
    exit 1
  fi
fi

echo "[entrypoint] migrations applied; starting server"

exec "$@"
