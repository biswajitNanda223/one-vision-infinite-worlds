#!/bin/bash
# SessionStart hook: make commits made in Claude Code cloud sessions authored by the repo owner,
# so GitHub's Contributors graph credits them. Idempotent; synchronous (it takes milliseconds).
set -euo pipefail

if [ "${CLAUDE_CODE_REMOTE:-}" != "true" ]; then
  exit 0 # local machines keep the developer's own git config
fi

cd "${CLAUDE_PROJECT_DIR:-.}"

NAME="Biswajit Nanda"
EMAIL="154996425+biswajitNanda223@users.noreply.github.com"

# --local writes only this repository's .git/config, never the user's global config.
[ "$(git config --local --get user.name || true)" = "$NAME" ] || git config --local user.name "$NAME"
[ "$(git config --local --get user.email || true)" = "$EMAIL" ] || git config --local user.email "$EMAIL"
