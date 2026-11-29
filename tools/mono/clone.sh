#!/bin/sh
# Clone ONLY the projects you need (plus their dependencies) — never the whole monorepo.
#
#   sh clone.sh <git-url> <dir> <project> [<project>...]
#   sh clone.sh https://github.com/biswajitNanda223/one-vision-infinite-worlds.git ovw uber
#
# Needs only git >= 2.30 and node >= 22. Copy this file anywhere; it does not need the repo.
#
# What it does:
#   1. --filter=blob:none  : download commits+trees only; file contents are fetched lazily
#   2. --sparse            : check out root files only
#   3. sparse-checkout set tools : fetch the mono CLI
#   4. mono checkout       : resolve the project's dependency graph and check out just that
set -eu

if [ "$#" -lt 3 ]; then
  echo "usage: sh clone.sh <git-url> <dir> <project> [<project>...]" >&2
  exit 2
fi

url=$1
dir=$2
shift 2

git clone --filter=blob:none --sparse "$url" "$dir"
cd "$dir"
git sparse-checkout set --cone tools
node tools/mono/mono.mjs checkout "$@"
echo
echo "Next: npm ci --workspace=@ovw/$1 --include-workspace-root && npm test --workspace=@ovw/$1"
