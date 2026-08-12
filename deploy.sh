#!/usr/bin/env bash
#
# Shipping calculator -- deploy and operations script.
#
#   ./deploy.sh setup     ONE-TIME, RUN THIS FIRST: create D1, apply migrations,
#                         push secrets, deploy
#   ./deploy.sh status    what is and isn't done yet
#   ./deploy.sh           routine deploy (migrations + worker)
#   ./deploy.sh secrets   re-push secrets only, after rotating a key
#   ./deploy.sh register  register with Shopify (carrier service, webhooks, tags).
#                         Does NOT change checkout. Add --attach when you are
#                         ready for rates to go live at checkout.
#   ./deploy.sh migrate   apply pending migrations to the remote database
#   ./deploy.sh dev       run locally against a local D1
#   ./deploy.sh logs      tail production logs
#
# Secrets are read from the shell environment, falling back to a gitignored
# .env. Shell exports always win over the file.

set -euo pipefail
cd "$(dirname "$0")"

DB_NAME="shipping-calc"
CONFIG="wrangler.jsonc"
URL_CACHE=".worker-url"
PLACEHOLDER="PLACEHOLDER_RUN_DEPLOY_SH_SETUP"
UUID_RE='[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'

REQUIRED_SECRETS=(
  UPS_CLIENT_ID
  UPS_CLIENT_SECRET
  SHOPIFY_SHOP_DOMAIN
  SHOPIFY_CLIENT_ID
  SHOPIFY_CLIENT_SECRET
  ADMIN_PASSWORD
  ADMIN_SESSION_SECRET
)

bold() { printf '\033[1m%s\033[0m\n' "$*"; }
info() { printf '  %s\n' "$*"; }
die()  { printf '\033[31merror:\033[0m %s\n' "$*" >&2; exit 1; }

# Load .env without clobbering anything already exported.
load_env() {
  [[ -f .env ]] || return 0
  while IFS= read -r line || [[ -n "$line" ]]; do
    [[ "$line" =~ ^[[:space:]]*# ]] && continue
    [[ "$line" =~ ^[[:space:]]*$ ]] && continue
    local key="${line%%=*}"
    key="${key//[[:space:]]/}"
    [[ -n "${!key:-}" ]] && continue          # shell export wins
    local value="${line#*=}"
    value="${value%\"}"; value="${value#\"}"
    export "$key=$value"
  done < .env
}

# Report every missing secret at once rather than one failed run per variable.
check_secrets() {
  local missing=()
  for name in "${REQUIRED_SECRETS[@]}"; do
    [[ -z "${!name:-}" ]] && missing+=("$name")
  done
  if (( ${#missing[@]} > 0 )); then
    printf '\033[31mmissing required secrets:\033[0m\n' >&2
    printf '  - %s\n' "${missing[@]}" >&2
    printf '\nSet them in .env (see .env.example) or export them in your shell.\n' >&2
    exit 1
  fi
}

check_login() {
  if ! npx wrangler whoami >/dev/null 2>&1; then
    die "not logged in to Cloudflare. Run: npx wrangler login"
  fi
}

# Pipe each value on stdin. Passing it as an argument would leak the secret into
# shell history and the process table.
push_secrets() {
  check_secrets
  bold "Pushing secrets"
  for name in "${REQUIRED_SECRETS[@]}"; do
    printf '%s' "${!name}" | npx wrangler secret put "$name" >/dev/null
    info "$name"
  done
}

create_database() {
  if grep -q "$PLACEHOLDER" "$CONFIG"; then
    bold "Creating D1 database '$DB_NAME'"
    local output id
    if output="$(npx wrangler d1 create "$DB_NAME" 2>&1)"; then
      id="$(printf '%s' "$output" | grep -oE "$UUID_RE" | head -1)"
    else
      # Most likely an earlier setup run created it and then failed. Look the id
      # up instead of dying and asking for a manual paste.
      info "create failed; checking whether '$DB_NAME' already exists"
      id="$(existing_database_id)"
      if [[ -z "$id" ]]; then
        echo "$output" >&2
        die "could not create or find the database '$DB_NAME'."
      fi
      info "reusing existing database"
    fi
    [[ -n "$id" ]] || { echo "$output" >&2; die "could not parse the database id from wrangler output."; }

    # Portable in-place edit: BSD and GNU sed disagree about -i.
    sed "s/$PLACEHOLDER/$id/" "$CONFIG" > "$CONFIG.tmp"
    mv "$CONFIG.tmp" "$CONFIG"
    info "database_id $id written to $CONFIG"
  else
    info "database already configured"
  fi
}

existing_database_id() {
  npx wrangler d1 list --json 2>/dev/null \
    | python3 -c "
import json,sys
try:
    rows = json.load(sys.stdin)
except Exception:
    sys.exit(0)
for row in rows if isinstance(rows, list) else []:
    if row.get('name') == '$DB_NAME':
        print(row.get('uuid') or row.get('database_id') or '')
        break
" 2>/dev/null || true
}

# Running deploy/migrate before setup used to forward the literal placeholder to
# the Cloudflare API, which came back as an opaque "Invalid uuid [code: 7400]".
require_database() {
  if grep -q "$PLACEHOLDER" "$CONFIG"; then
    printf '\033[31merror:\033[0m the D1 database has not been created yet.\n' >&2
    printf '\nRun this first:\n\n    ./deploy.sh setup\n\n' >&2
    exit 1
  fi
}

migrate() {
  require_database
  bold "Applying migrations"
  npx wrangler d1 migrations apply "$DB_NAME" --remote
}

deploy_worker() {
  require_database
  bold "Deploying worker"

  # Capture the URL wrangler prints on success. Scraping `deployments list` is
  # unreliable and differs between wrangler majors; the deploy output is not.
  #
  # Tee to a temp file rather than /dev/tty: there is no controlling terminal
  # under CI or a non-interactive shell, and /dev/tty fails outright there.
  local tmp status
  tmp="$(mktemp)"
  set +e
  npx wrangler deploy 2>&1 | tee "$tmp"
  status=${PIPESTATUS[0]}
  set -e
  if (( status != 0 )); then
    rm -f "$tmp"
    die "wrangler deploy failed"
  fi

  local url
  url="$(grep -oE 'https://[a-zA-Z0-9._-]+\.workers\.dev' "$tmp" | head -1)"
  rm -f "$tmp"
  if [[ -n "$url" ]]; then
    printf '%s' "$url" > "$URL_CACHE"
    info "worker URL: $url"
  fi
}

worker_url() {
  if [[ -n "${WORKER_URL:-}" ]]; then
    printf '%s' "$WORKER_URL"
  elif [[ -s "$URL_CACHE" ]]; then
    cat "$URL_CACHE"
  fi
}

status() {
  bold "Status"

  if npx wrangler whoami >/dev/null 2>&1; then
    info "cloudflare login   yes"
  else
    info "cloudflare login   NO  -> npx wrangler login"
  fi

  if grep -q "$PLACEHOLDER" "$CONFIG"; then
    info "d1 database        NOT CREATED  -> ./deploy.sh setup"
  else
    info "d1 database        created"
  fi

  local missing=()
  for name in "${REQUIRED_SECRETS[@]}"; do
    [[ -z "${!name:-}" ]] && missing+=("$name")
  done
  if (( ${#missing[@]} == 0 )); then
    info "secrets (local)    all ${#REQUIRED_SECRETS[@]} present"
  else
    info "secrets (local)    MISSING: ${missing[*]}"
  fi

  local url; url="$(worker_url)"
  if [[ -n "$url" ]]; then
    info "worker             $url"
    if curl -sS --max-time 10 "$url/health" 2>/dev/null | grep -q '"ok":true'; then
      info "health             responding"
    else
      info "health             NOT responding"
    fi
  else
    info "worker             not deployed yet  -> ./deploy.sh setup"
  fi

  if [[ -n "$url" && -n "${ADMIN_PASSWORD:-}" ]]; then
    local jar; jar="$(mktemp)"
    if curl -sS --max-time 10 -c "$jar" -X POST "$url/api/admin/login" \
         -H 'Content-Type: application/json' \
         --data-binary "$(printf '{"password":"%s"}' "$ADMIN_PASSWORD")" 2>/dev/null \
         | grep -q '"ok":true'; then
      if curl -sS --max-time 10 -b "$jar" "$url/api/admin/config" 2>/dev/null \
           | grep -q '"carrierServiceId":"gid'; then
        info "shopify            registered"
      else
        info "shopify            NOT registered  -> ./deploy.sh register"
      fi
    else
      info "shopify            could not sign in to /admin (check ADMIN_PASSWORD)"
    fi
    rm -f "$jar"
  fi
}

register() {
  check_secrets
  require_database
  local url; url="$(worker_url)"
  [[ -n "$url" ]] || die "no worker URL known. Run ./deploy.sh deploy first, or set WORKER_URL=https://..."

  bold "Registering with Shopify via $url"
  local jar; jar="$(mktemp)"
  trap 'rm -f "$jar"' RETURN

  curl -sS -c "$jar" -X POST "$url/api/admin/login" \
    -H 'Content-Type: application/json' \
    --data-binary "$(printf '{"password":"%s"}' "$ADMIN_PASSWORD")" >/dev/null \
    || die "admin login failed"

  # ATTACH is resolved from the script's arguments up front. Reading $2 in here
  # would read the *function's* arguments, which are empty -- the flag would be
  # silently ignored and the attach would never happen.
  if [[ "$ATTACH" == "true" ]]; then
    bold "--attach given: the carrier service WILL be added to your shipping profile"
  fi

  curl -sS -b "$jar" -X POST "$url/api/admin/register?attach=$ATTACH" \
    -H 'Content-Type: application/json'
  echo
}

load_env

# Flags are parsed here, from the script's own arguments, and passed down via
# globals. Functions cannot see them positionally.
ATTACH="false"
for arg in "$@"; do
  case "$arg" in
    --attach) ATTACH="true" ;;
  esac
done

case "${1:-deploy}" in
  setup)
    check_login
    check_secrets          # fail before creating cloud resources, not after
    create_database
    migrate
    push_secrets
    deploy_worker
    bold "Setup complete"
    info "Admin UI:  $(worker_url)/admin/"
    info "Next:      ./deploy.sh register"
    ;;
  deploy|"")
    check_login
    migrate
    deploy_worker
    info "Admin UI: $(worker_url)/admin/"
    ;;
  secrets)  check_login; push_secrets ;;
  migrate)  check_login; migrate ;;
  register) register ;;
  status)   status ;;
  dev)
    check_secrets
    bold "Writing .dev.vars for local development"
    : > .dev.vars
    for name in "${REQUIRED_SECRETS[@]}"; do
      printf '%s=%s\n' "$name" "${!name}" >> .dev.vars
    done
    npx wrangler d1 migrations apply "$DB_NAME" --local
    npx wrangler dev
    ;;
  logs) npx wrangler tail ;;
  *) die "unknown command '$1'. Try: setup | status | deploy | secrets | register | migrate | dev | logs" ;;
esac
