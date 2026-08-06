#!/usr/bin/env bash
#
# Shipping calculator -- deploy and operations script.
#
#   ./deploy.sh setup     one-time: create D1, apply migrations, push secrets, deploy
#   ./deploy.sh           routine deploy (migrations + worker)
#   ./deploy.sh secrets   re-push secrets only, after rotating a key
#   ./deploy.sh register   register with Shopify (carrier service, webhooks, tags)
#   ./deploy.sh migrate    apply pending migrations to the remote database
#   ./deploy.sh dev        run locally against a local D1
#   ./deploy.sh logs       tail production logs
#
# Secrets are read from the shell environment, falling back to a gitignored
# .env. Shell exports always win over the file.

set -euo pipefail
cd "$(dirname "$0")"

DB_NAME="shipping-calc"
CONFIG="wrangler.jsonc"

REQUIRED_SECRETS=(
  UPS_CLIENT_ID
  UPS_CLIENT_SECRET
  SHOPIFY_SHOP_DOMAIN
  SHOPIFY_ADMIN_TOKEN
  SHOPIFY_WEBHOOK_SECRET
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
  if grep -q 'PLACEHOLDER_RUN_DEPLOY_SH_SETUP' "$CONFIG"; then
    bold "Creating D1 database '$DB_NAME'"
    local output id
    output="$(npx wrangler d1 create "$DB_NAME" 2>&1)" || {
      echo "$output" >&2
      die "could not create the database. If it already exists, paste its id into $CONFIG."
    }
    id="$(printf '%s' "$output" | grep -oE '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}' | head -1)"
    [[ -n "$id" ]] || { echo "$output" >&2; die "could not parse the database id from wrangler output."; }

    # Portable in-place edit: BSD and GNU sed disagree about -i.
    sed "s/PLACEHOLDER_RUN_DEPLOY_SH_SETUP/$id/" "$CONFIG" > "$CONFIG.tmp"
    mv "$CONFIG.tmp" "$CONFIG"
    info "database_id $id written to $CONFIG"
  else
    info "database already configured"
  fi
}

migrate() {
  bold "Applying migrations"
  npx wrangler d1 migrations apply "$DB_NAME" --remote
}

deploy_worker() {
  bold "Deploying worker"
  npx wrangler deploy
}

worker_url() {
  npx wrangler deployments list --json 2>/dev/null \
    | grep -oE 'https://[a-z0-9.-]+workers\.dev' | head -1 || true
}

register() {
  check_secrets
  local url="${WORKER_URL:-}"
  if [[ -z "$url" ]]; then
    url="$(worker_url)"
  fi
  [[ -n "$url" ]] || die "could not determine the worker URL. Set WORKER_URL=https://... and retry."

  bold "Registering with Shopify via $url"
  local jar; jar="$(mktemp)"
  trap 'rm -f "$jar"' RETURN

  curl -sS -c "$jar" -X POST "$url/api/admin/login" \
    -H 'Content-Type: application/json' \
    --data-binary "$(printf '{"password":"%s"}' "$ADMIN_PASSWORD")" >/dev/null \
    || die "admin login failed"

  curl -sS -b "$jar" -X POST "$url/api/admin/register" -H 'Content-Type: application/json'
  echo
}

load_env

case "${1:-deploy}" in
  setup)
    check_login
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
  *) die "unknown command '$1'. Try: setup | deploy | secrets | register | migrate | dev | logs" ;;
esac
