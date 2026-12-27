#!/bin/sh
set -eu
case "${1-}" in
  api|web)
    echo "usage: $0 [docker build args...]" >&2
    exit 1
    ;;
esac
ROOT="$(dirname "$0")/.."
BUN_VERSION="$(bun "$ROOT/scripts/bun-version.ts")"
exec docker build --build-arg "BUN_VERSION=$BUN_VERSION" \
  --secret id=kit_npm_token,env=KIT_NPM_TOKEN \
  -f "$ROOT/Dockerfile" "$ROOT" "$@"
