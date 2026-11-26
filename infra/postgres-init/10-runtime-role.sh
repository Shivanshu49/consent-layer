#!/bin/sh
# Runs once, when the Postgres volume is first created. The runtime role the API connects as:
# it owns nothing, so it cannot disable the audit log's append-only triggers. The API grants it
# what it needs after migrating (as POSTGRES_USER, the owner). See docs/api.md.
set -eu
: "${CONSENT_DB_APP_USER:?set CONSENT_DB_APP_USER in .env}"
: "${CONSENT_DB_APP_PASSWORD:?set CONSENT_DB_APP_PASSWORD in .env}"
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
  -v app_user="$CONSENT_DB_APP_USER" -v app_password="$CONSENT_DB_APP_PASSWORD" <<'SQL'
CREATE ROLE :"app_user" LOGIN PASSWORD :'app_password';
SQL
