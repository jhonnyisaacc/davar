#!/usr/bin/env bash
set -uo pipefail

input=$(cat)
cd "${CLAUDE_PROJECT_DIR:-.}" || exit 0
[[ -f scripts/verify.sh ]] || exit 0

stamp_file=$(git rev-parse --git-path claude-verify-ok 2>/dev/null) || stamp_file=
stamp() {
  {
    git rev-parse HEAD
    git diff HEAD
    git ls-files -z --others --exclude-standard | xargs -0 git hash-object --
  } 2>/dev/null | git hash-object --stdin 2>/dev/null
}
now=$(stamp)
if [[ -n $stamp_file && -n $now && -f $stamp_file && $(cat "$stamp_file") == "$now" ]]; then
  exit 0
fi

if bash ./scripts/verify.sh 1>&2; then
  [[ -n $stamp_file && -n $now ]] && printf '%s\n' "$now" >"$stamp_file"
  exit 0
fi

if [[ $input =~ \"stop_hook_active\"[[:space:]]*:[[:space:]]*true ]]; then
  printf 'stop-verify: ./scripts/verify.sh still fails; stopping so a person can look. CI will be red.\n' >&2
  exit 0
fi
printf 'stop-verify: ./scripts/verify.sh failed. Fix it before finishing.\n' >&2
exit 2
