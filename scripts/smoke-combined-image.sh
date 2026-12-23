#!/usr/bin/env bash
set -euo pipefail

image="${1:?usage: $0 <image>}"
tmp="$(mktemp -d)"
name="laber-smoke-$$"

cleanup() {
  docker rm -f "$name" >/dev/null 2>&1 || true
  rm -rf "$tmp"
}
trap cleanup EXIT

docker run -d --name "$name" -p 3001:3001 "$image" >/dev/null

health_code=""
for _ in $(seq 1 30); do
  health_code="$(curl -s -o "$tmp/health" -w '%{http_code}' http://127.0.0.1:3001/health || true)"
  if [ "$health_code" = "200" ]; then
    break
  fi
  sleep 1
done

if [ "$health_code" != "200" ]; then
  echo "health endpoint did not return 200 (last status: ${health_code:-none})" >&2
  cat "$tmp/health" >&2 || true
  exit 1
fi

root_code="$(curl -sS -o "$tmp/index" -w '%{http_code}' http://127.0.0.1:3001/)"
if [ "$root_code" != "200" ] || ! grep -q 'id="root"' "$tmp/index"; then
  echo "root did not serve the SPA index (status: $root_code)" >&2
  exit 1
fi

deep_code="$(curl -sS -o "$tmp/deep" -w '%{http_code}' http://127.0.0.1:3001/stacks/demo/deep/link)"
if [ "$deep_code" != "200" ] || ! cmp -s "$tmp/index" "$tmp/deep"; then
  echo "deep link did not fall back to index.html (status: $deep_code)" >&2
  exit 1
fi

api_code="$(curl -sS -o "$tmp/api" -w '%{http_code}' http://127.0.0.1:3001/api/does-not-exist)"
if [ "$api_code" != "404" ] || grep -q 'id="root"' "$tmp/api"; then
  echo "unknown API path returned status $api_code or index.html" >&2
  cat "$tmp/api" >&2 || true
  exit 1
fi

echo "combined image smoke test passed"
