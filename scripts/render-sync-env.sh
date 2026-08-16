#!/usr/bin/env bash
#
# Push .env to the deployed service, without the values passing through
# anything that keeps a transcript.
#
# This exists for two reasons, one of which recurs:
#
#   1. The blueprint marks every secret `sync: false`, so a fresh deploy starts
#      with none of them and dies on the first one it needs. That is correct
#      behaviour — secrets should not live in a file that is in git — but it
#      means the first boot always fails until something fills them in.
#
#   2. **The Swiggy token lasts five days and v1 has no refresh grant.** So this
#      is not a one-time chore: roughly twice a week the deployed service starts
#      401ing and the fix is `pnpm conformance:login` followed by this script.
#      Doing that by hand through a dashboard twice a week is how it ends up not
#      being done.
#
# Values are read from .env and piped straight to Render's API. They are never
# printed, so this is safe to run with someone watching the terminal.
#
# Usage:  scripts/render-sync-env.sh <serviceId>
# Needs:  RENDER_API_KEY in .env  (dashboard.render.com/u/settings?add-api-key)

set -euo pipefail

SERVICE_ID="${1:-}"
if [[ -z "$SERVICE_ID" ]]; then
  echo "usage: $0 <serviceId>   e.g. srv-da0sbp6417fc73fauql0" >&2
  exit 64
fi

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENV_FILE="$ROOT/.env"
[[ -f "$ENV_FILE" ]] || { echo "no .env at $ENV_FILE" >&2; exit 66; }

# Everything the service needs. Listed rather than "whatever is in .env",
# because .env also holds things that are local-only or actively wrong in a
# deployment, and a blanket copy is how PORT or a dev database path ends up in
# production.
KEYS=(
  BAWARCHI_PROVIDER OPENAI_API_KEY OPENAI_MODEL
  BAWARCHI_ID_PEPPER BAWARCHI_DB_KEY
  KAPSO_API_KEY KAPSO_PHONE_NUMBER_ID KAPSO_WEBHOOK_SECRET
  SWIGGY_ACCESS_TOKEN
)

API_KEY="$(grep -m1 '^RENDER_API_KEY=' "$ENV_FILE" | cut -d= -f2- || true)"
if [[ -z "$API_KEY" ]]; then
  echo "RENDER_API_KEY is not set in .env." >&2
  echo "Create one at https://dashboard.render.com/u/settings?add-api-key" >&2
  exit 78
fi

# Built with jq so a value containing a quote, newline or backslash is encoded
# rather than producing malformed JSON — API keys and base64 secrets both
# routinely contain characters that break naive string building.
payload="$(
  {
    for key in "${KEYS[@]}"; do
      value="$(grep -m1 "^${key}=" "$ENV_FILE" | cut -d= -f2- || true)"
      [[ -n "$value" ]] && jq -n --arg k "$key" --arg v "$value" '{key:$k, value:$v}'
    done
    # A free instance sleeps, and a sleeping process has no clock. Forced off
    # here rather than copied from .env, where it is legitimately "on" because a
    # laptop does not sleep the same way.
    jq -n '{key:"BAWARCHI_TRIGGERS", value:"off"}'
    jq -n '{key:"NODE_VERSION", value:"22.17.1"}'
  } | jq -s '.'
)"

count="$(jq 'length' <<<"$payload")"
echo "syncing $count variables to $SERVICE_ID"
jq -r '.[].key | "  " + .' <<<"$payload" # names only, never values

status="$(
  curl -sS -o /tmp/render-sync-out.json -w '%{http_code}' \
    -X PUT "https://api.render.com/v1/services/${SERVICE_ID}/env-vars" \
    -H "Authorization: Bearer ${API_KEY}" \
    -H 'Content-Type: application/json' \
    --data-binary "$payload"
)"

if [[ "$status" == "200" ]]; then
  echo "ok — Render will redeploy with these"
else
  echo "FAILED: HTTP $status" >&2
  # The response can echo a key name but not a value; safe to show.
  jq -r '.message // .' /tmp/render-sync-out.json >&2 2>/dev/null || cat /tmp/render-sync-out.json >&2
  rm -f /tmp/render-sync-out.json
  exit 1
fi
rm -f /tmp/render-sync-out.json
