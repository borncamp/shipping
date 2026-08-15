#!/usr/bin/env bash
#
# Typecheck + test every app, with concise output.
#
# Exists so agents can run one simple command instead of piping into tail/grep.
# Compound commands (pipes, &&, redirects) can never be auto-approved by a
# permission prefix rule — `npm test | rm -rf ~` also starts with "npm" — so
# every piped invocation prompts. Encapsulating the pipeline here keeps routine
# verification frictionless.
#
#   npm run check          all apps
#   npm run check -- name  one app

set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 1

only="${1:-}"
fail=0
any=0

for app in apps/*/; do
  name="$(basename "$app")"
  [ -n "$only" ] && [ "$only" != "$name" ] && continue
  [ -f "$app/package.json" ] || continue
  any=1

  echo "── $name"
  ( cd "$app" || exit 1

    if [ ! -d node_modules ]; then
      echo "   node_modules missing — run: npm install --prefix $app"
      exit 1
    fi

    tsc_out="$(npx tsc --noEmit 2>&1)"
    if [ -n "$tsc_out" ]; then
      echo "   typecheck FAILED"
      printf '%s\n' "$tsc_out" | head -15 | sed 's/^/     /'
      exit 1
    fi
    echo "   typecheck ok"

    test_out="$(npx vitest run 2>&1)"
    if printf '%s' "$test_out" | grep -qE 'Tests +[0-9]+ (passed|failed)'; then
      printf '%s' "$test_out" | grep -E 'Test Files|Tests +[0-9]+' | sed 's/^/   /'
      if printf '%s' "$test_out" | grep -qE 'Tests +[0-9]+ failed|[0-9]+ failed \('; then
        exit 1
      fi
    else
      printf '%s\n' "$test_out" | tail -20 | sed 's/^/     /'
      echo "   tests FAILED"
      exit 1
    fi

    # Explicit: without this the subshell inherits the exit status of the last
    # grep, so a passing run reports failure.
    exit 0
  ) || fail=1
done

if [ "$any" -eq 0 ]; then
  echo "no app matched '${only}'"
  exit 1
fi

[ "$fail" -eq 0 ] && echo "✓ all checks passed" || echo "✗ checks failed"
exit "$fail"
