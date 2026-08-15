#!/usr/bin/env bash
#
# PreToolUse guard for Bash commands.
#
# Fails CLOSED: rejects anything matching a destructive pattern, and anything
# reaching outside the repository. This is layer 2 of 4 — a pattern matcher is
# evadable by a sufficiently creative command, so it reduces probability rather
# than guaranteeing safety. Git, committed and pushed, is the actual guarantee.
#
# Reads the tool call as JSON on stdin. Exit 0 allows, exit 2 blocks and returns
# the message to the agent so it can choose a different approach.

set -uo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

input="$(cat)"
cmd="$(printf '%s' "$input" | python3 -c 'import json,sys
try: print(json.load(sys.stdin).get("tool_input",{}).get("command",""))
except Exception: print("")' 2>/dev/null)"

[ -z "$cmd" ] && exit 0

block() {
  printf 'BLOCKED by .claude/guard.sh: %s\n\nCommand: %s\n' "$1" "$cmd" >&2
  exit 2
}

# --- recursive deletion ----------------------------------------------------
# Any rm -r is blocked outside a small set of known-safe build artifacts.
if printf '%s' "$cmd" | grep -qE '(^|[;&|]|\s)rm\s+(-[a-zA-Z]*[rR][a-zA-Z]*|--recursive)'; then
  if ! printf '%s' "$cmd" | grep -qE 'rm\s+-[a-zA-Z]*\s*(\./)?(node_modules|dist|\.wrangler|coverage)(/)?(\s|$)'; then
    block "recursive delete. Only node_modules/dist/.wrangler/coverage may be removed recursively, by relative path."
  fi
fi

# --- absolute or escaping paths in destructive commands --------------------
# The path must be an ARGUMENT to the destructive command, not merely present
# somewhere on the line. `cd /abs/path && rm -f file` is fine; `rm -f /abs/path`
# is not. Matching the whole line here caused constant false positives.
if printf '%s' "$cmd" | grep -qE '(^|[;&|]|\s)(rm|mv|dd|truncate|shred)\s+(-[a-zA-Z-]+\s+)*(/|~|\$HOME)'; then
  block "destructive command targeting an absolute or home-relative path. Use paths relative to the repo."
fi
if printf '%s' "$cmd" | grep -qE '(^|[;&|]|\s)(rm|mv|dd|truncate|shred)\s+(-[a-zA-Z-]+\s+)*[^ ]*\.\./\.\.'; then
  block "destructive command reaching above the repository root."
fi

# --- irreversible git ------------------------------------------------------
printf '%s' "$cmd" | grep -qE 'git\s+push\s+.*(--force|-f)([^a-zA-Z]|$)' \
  && block "force push. Rewriting published history loses the only real backup."
printf '%s' "$cmd" | grep -qE 'git\s+reset\s+--hard' \
  && block "git reset --hard discards uncommitted work. Commit or stash first."
printf '%s' "$cmd" | grep -qE 'git\s+clean\s+-[a-zA-Z]*[fdx]' \
  && block "git clean deletes untracked files, which are exactly the ones not backed up."
printf '%s' "$cmd" | grep -qE 'git\s+branch\s+.*-D' \
  && block "force branch delete."

# --- destructive cloud operations -----------------------------------------
printf '%s' "$cmd" | grep -qE 'wrangler\s+(delete|d1\s+delete|r2\s+bucket\s+delete|kv:namespace\s+delete)' \
  && block "deletes a deployed resource. Do this by hand, deliberately."

# A remote D1 write that is not a migration is almost always a mistake.
if printf '%s' "$cmd" | grep -qE 'wrangler\s+d1\s+execute.*--remote'; then
  printf '%s' "$cmd" | grep -qiE '(drop|delete|update|insert|alter|truncate)\s' \
    && block "writing to the REMOTE database ad hoc. Schema changes belong in a migration."
fi

# --- credential exfiltration ----------------------------------------------
if printf '%s' "$cmd" | grep -qE '(cat|less|more|head|tail|xxd|base64)\s+[^|;&]*\.(env|dev\.vars)([^a-zA-Z]|$)'; then
  block "printing a secrets file. Read specific keys programmatically instead."
fi

# --- operator-only actions -------------------------------------------------
# These must hold even with permission prompts bypassed, which is the whole
# point of enforcing them here: PreToolUse runs before the permission check and
# fires regardless of permission mode. The settings.json ask/deny lists are
# skipped in bypassPermissions, so anything that must never happen unattended
# lives here, not there.
#
# Deploys are the operator's, run from their own terminal — not through an
# agent. See CLAUDE.md.

printf '%s' "$cmd" | grep -qE '(wrangler\s+deploy|deploy\.sh)' \
  && block "deploying is the operator's, done from their own terminal. Commit and stop."

printf '%s' "$cmd" | grep -qE 'wrangler\s+secret\s+(put|delete|bulk)' \
  && block "writing secrets is the operator's."

printf '%s' "$cmd" | grep -qE 'npm\s+publish' \
  && block "publishing a package."

printf '%s' "$cmd" | grep -qE '(^|[;&|]\s*)sudo\s' \
  && block "sudo."

# Remote code execution: curl/wget piped into a shell.
printf '%s' "$cmd" | grep -qE '(curl|wget)[^|]*\|\s*(sudo\s+)?(ba|z|k)?sh' \
  && block "piping a download into a shell. Fetch it, read it, then run it."

printf '%s' "$cmd" | grep -qE 'api\.stripe\.com' \
  && block "calling the Stripe API directly."

exit 0
