#!/usr/bin/env bash
# Ride Buddy database tests: throwaway Postgres cluster -> Supabase shim -> migrations -> pgTAP
# (pg_prove) -> migrations + seed on a fresh database -> Supabase splinter lints. No Docker, no
# network except the pinned, checksum-verified splinter download (cached in harness/.cache).
#
# Usage: backend/db/harness/run-tests.sh [pg_prove test files...]
# Env:   PG_MAJOR=16|17 (default 16)   PGBIN=/usr/lib/postgresql/$PG_MAJOR/bin
#        KEEP_CLUSTER=1 keeps the temp cluster running for debugging (prints how to connect)
#        SKIP_SPLINTER=1 skips the lint step (reported as SKIPPED, never as passed)
# Exit:  0 all passed, 1 a step failed, 2 prerequisites missing (nothing was tested).
set -euo pipefail

HARNESS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DB_DIR="$(cd "$HARNESS_DIR/.." && pwd)"
SUPABASE_DIR="$DB_DIR/supabase"
PG_MAJOR="${PG_MAJOR:-16}"
PGBIN="${PGBIN:-/usr/lib/postgresql/$PG_MAJOR/bin}"
PG_SHAREDIR="${PG_SHAREDIR:-/usr/share/postgresql/$PG_MAJOR}"
SPLINTER_COMMIT="fccca4b1c4d8b48b8ccd69bd6b30e84adcb92975"
SPLINTER_SHA256="d8d558baad3e03832e521c527907fa50a9a172fabd899dd0f5c2504a5a0e9349"
SPLINTER_URL="https://raw.githubusercontent.com/supabase/splinter/$SPLINTER_COMMIT/splinter.sql"
SPLINTER_CACHE="$HARNESS_DIR/.cache/splinter-$SPLINTER_COMMIT.sql"

log() { printf '\n==> %s\n' "$*"; }
die() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }

# ---------------------------------------------------------------- preflight
missing=()
[[ -x "$PGBIN/initdb" && -x "$PGBIN/pg_ctl" && -x "$PGBIN/postgres" ]] || missing+=("PostgreSQL $PG_MAJOR server binaries in $PGBIN")
[[ -f "$PG_SHAREDIR/extension/postgis.control" ]] || missing+=("PostGIS for PG $PG_MAJOR ($PG_SHAREDIR/extension/postgis.control)")
[[ -f "$PG_SHAREDIR/extension/pgtap.control" ]] || missing+=("pgTAP for PG $PG_MAJOR ($PG_SHAREDIR/extension/pgtap.control)")
command -v pg_prove >/dev/null || missing+=("pg_prove")
command -v psql >/dev/null || missing+=("psql")
if (( ${#missing[@]} > 0 )); then
  printf 'SKIPPED: prerequisites missing:\n' >&2
  printf '  - %s\n' "${missing[@]}" >&2
  printf 'Install with: sudo apt-get update && sudo apt-get install -y postgresql-%s postgresql-%s-postgis-3 postgresql-%s-pgtap libtap-parser-sourcehandler-pgtap-perl\n' \
    "$PG_MAJOR" "$PG_MAJOR" "$PG_MAJOR" >&2
  printf '(PostgreSQL 17 on Ubuntu 24.04 needs the PGDG apt repository first; see backend/db/README.md.)\n' >&2
  exit 2
fi

# initdb refuses to run as root; use the postgres OS user in that case.
if [[ "$(id -u)" == "0" ]]; then
  getent passwd postgres >/dev/null || die "running as root but there is no 'postgres' OS user"
  as_pg() { runuser -u postgres -- "$@"; }
else
  as_pg() { "$@"; }
fi

# World-traversable temp dir (a 0700 parent such as a scratchpad breaks initdb as `postgres`).
WORK="$(mktemp -d "${TMPDIR:-/tmp}/ridebuddy-db.XXXXXX")"
chmod 0755 "$WORK"
DATA="$WORK/data"
SOCK="$WORK/sock"
mkdir -p "$SOCK"
[[ "$(id -u)" == "0" ]] && chown -R postgres: "$WORK"
PORT=5432 # socket-only (listen_addresses=''), so the port only names the socket file in $SOCK

cleanup() {
  local status=$?
  if [[ "${KEEP_CLUSTER:-0}" == "1" ]]; then
    printf '\nKEEP_CLUSTER=1: cluster left running. Connect with:\n  psql -h %s -p %s -U postgres rb_test\nStop with:\n  %s/pg_ctl -D %s stop\n' \
      "$SOCK" "$PORT" "$PGBIN" "$DATA"
  else
    as_pg "$PGBIN/pg_ctl" -D "$DATA" -m immediate stop >/dev/null 2>&1 || true
    rm -rf "$WORK"
  fi
  exit $status
}
trap cleanup EXIT

log "Creating throwaway PostgreSQL $PG_MAJOR cluster in $WORK"
as_pg "$PGBIN/initdb" -D "$DATA" -A trust -U postgres --encoding=UTF8 --locale=C.UTF-8 >/dev/null
as_pg "$PGBIN/pg_ctl" -D "$DATA" -l "$WORK/postgres.log" -w \
  -o "-p $PORT -k $SOCK -c listen_addresses='' -c fsync=off -c timezone=UTC" start >/dev/null

export PGHOST="$SOCK" PGPORT="$PORT" PGUSER=postgres
# NOTICEs such as "schema extensions already exists" are expected noise.
export PGOPTIONS="${PGOPTIONS:-} -c client_min_messages=warning"
PSQL=(psql -X -q -v ON_ERROR_STOP=1)

apply_schema() {
  local db="$1"
  createdb_cmd=("${PSQL[@]}" -d postgres -c "create database $db")
  "${createdb_cmd[@]}"
  "${PSQL[@]}" -d "$db" -f "$HARNESS_DIR/00_supabase_shim.sql"
  local f
  for f in "$SUPABASE_DIR"/migrations/*.sql; do
    # -1: each migration in one transaction, like `supabase db push`.
    "${PSQL[@]}" -1 -d "$db" -f "$f" || die "migration failed: $(basename "$f") (database $db)"
  done
}

log "Applying shim + migrations to rb_test"
apply_schema rb_test
"${PSQL[@]}" -d rb_test -At -c "select 'PostgreSQL ' || current_setting('server_version') || ', PostGIS ' || extensions.postgis_lib_version()"

log "Running pgTAP suites (pg_prove)"
SETUP_TEST="$SUPABASE_DIR/tests/database/000_setup.test.sql"
if (( $# > 0 )); then
  # The setup file creates pgTAP and the tests.* helpers that every other file uses.
  tests=("$SETUP_TEST")
  for t in "$@"; do [[ "$(realpath "$t")" == "$(realpath "$SETUP_TEST")" ]] || tests+=("$t"); done
else
  tests=("$SUPABASE_DIR"/tests/database/*.test.sql)
fi
pg_prove -d rb_test --failures "${tests[@]}" || die "pgTAP suites failed"
"${PSQL[@]}" -d rb_test -At -c "select 'pgTAP ' || extensions.pgtap_version()"

log "Applying migrations + seed to a fresh database (rb_seed), as 'supabase db reset' would"
apply_schema rb_seed
"${PSQL[@]}" -d rb_seed -o /dev/null -f "$SUPABASE_DIR/seed.sql"
"${PSQL[@]}" -d rb_seed -At -c "
  select 'seed: ' || (select count(*) from auth.users) || ' users, '
       || (select count(*) from public.rides) || ' rides, '
       || (select count(*) from public.group_rides) || ' group rides, '
       || (select count(*) from public.crews) || ' crews'"
seed_ok="$("${PSQL[@]}" -d rb_seed -At -c "select (select count(*) from public.rides) >= 2 and (select count(*) from public.ride_corners) >= 2")"
[[ "$seed_ok" == "t" ]] || die "seed did not produce the expected rides"

if [[ "${SKIP_SPLINTER:-0}" == "1" ]]; then
  log "Splinter lints: SKIPPED (SKIP_SPLINTER=1)"
  exit 0
fi

log "Running Supabase splinter lints (commit ${SPLINTER_COMMIT:0:7})"
mkdir -p "$(dirname "$SPLINTER_CACHE")"
if [[ ! -f "$SPLINTER_CACHE" ]]; then
  curl -fsSL --retry 3 -o "$SPLINTER_CACHE.tmp" "$SPLINTER_URL" || { rm -f "$SPLINTER_CACHE.tmp"; die "could not download splinter (set SKIP_SPLINTER=1 to skip explicitly)"; }
  mv "$SPLINTER_CACHE.tmp" "$SPLINTER_CACHE"
fi
echo "$SPLINTER_SHA256  $SPLINTER_CACHE" | sha256sum -c --quiet - || die "splinter checksum mismatch"

# splinter.sql = `set local ...;` + a DO block (preamble) + one big query. Wrap the query into a
# temp table inside a transaction so we can print one tab-separated row per finding.
lint_out="$WORK/splinter.tsv"
preamble_end="$(grep -n '^end \$\$;' "$SPLINTER_CACHE" | head -1 | cut -d: -f1)"
[[ -n "$preamble_end" ]] || die "unexpected splinter.sql layout"
{
  echo "begin;"
  echo "set local pgrst.db_schemas = 'public';"
  head -n "$preamble_end" "$SPLINTER_CACHE"
  echo "create temp table lint_results on commit drop as"
  tail -n "+$((preamble_end + 1))" "$SPLINTER_CACHE" | sed -e '$ s/;[[:space:]]*$//'
  echo ";"
  echo "select level, name, cache_key, replace(detail, E'\\n', ' ') from lint_results order by level, name, cache_key;"
  echo "commit;"
} > "$WORK/splinter_run.sql"
# Lint rb_seed: the production schema plus seed data, without the test-only `tests` schema.
"${PSQL[@]}" -d rb_seed -At -F $'\t' -f "$WORK/splinter_run.sql" > "$lint_out"

allowlist="$HARNESS_DIR/splinter-allowlist.txt"
failures=0
unused_indexes=0
while IFS=$'\t' read -r level name cache_key detail; do
  [[ -z "$level" ]] && continue
  if grep -qxF "$cache_key" <(grep -v '^\s*#' "$allowlist" | sed 's/[[:space:]]*$//'); then
    printf '  allowed %-5s %s\n' "$level" "$cache_key"
  elif [[ "$name" == "unused_index" ]]; then
    # Always fires on a freshly created database (no query history); counted, not listed.
    unused_indexes=$((unused_indexes + 1))
  elif [[ "$level" == "INFO" ]]; then
    printf '  info    %s: %s\n' "$name" "$detail"
  else
    printf '  FAIL    %-5s %s: %s\n' "$level" "$name" "$detail"
    failures=$((failures + 1))
  fi
done < "$lint_out"
(( unused_indexes == 0 )) || printf '  info    unused_index: %d indexes (expected on a fresh database)\n' "$unused_indexes"
(( failures == 0 )) || die "$failures splinter finding(s) at WARN/ERROR level are not allow-listed"
log "All steps passed"
