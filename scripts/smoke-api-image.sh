#!/usr/bin/env bash
set -euo pipefail

image="${1:?usage: $0 <image>}"

docker run --rm --entrypoint /usr/bin/git "$image" --version
docker run --rm --entrypoint /usr/bin/ssh "$image" -V

tmp="$(mktemp -d)"
name="laber-smoke-api-$$"

cleanup() {
  docker rm -f "$name" >/dev/null 2>&1 || true
  rm -rf "$tmp"
}
trap cleanup EXIT

docker run -d --name "$name" \
  -e BETTER_AUTH_SECRET=Smoke9xK2mQ7vR4tY8pL3nW6zA1cF5hJ0bDxE7gU2sV9qM4kP8rT \
  -p 127.0.0.1::3001 "$image" >/dev/null

base="http://$(docker port "$name" 3001/tcp | head -n 1)"

health_code=""
for _ in $(seq 1 30); do
  health_code="$(curl -s --max-time 2 -o "$tmp/health" -w '%{http_code}' "$base/health" || true)"
  if [ "$health_code" = "200" ]; then
    break
  fi
  sleep 1
done

if [ "$health_code" != "200" ]; then
  echo "health endpoint did not return 200 (last status: ${health_code:-none})" >&2
  cat "$tmp/health" >&2 || true
  docker logs "$name" >&2 || true
  exit 1
fi

ssh-keygen -q -t ed25519 -N "" -f "$tmp/key"
body="$(bun -e '
  const key = await Bun.file(process.argv[1]).text();
  process.stdout.write(JSON.stringify({
    name: "smoke",
    url: "ssh://git@127.0.0.1:1/smoke.git",
    branch: "main",
    stacksPath: "stacks",
    sshPrivateKey: key,
  }));
' "$tmp/key")"

signup_code="$(curl -sS --max-time 20 \
  -c "$tmp/cookies" -o "$tmp/signup" -w '%{http_code}' \
  -H 'content-type: application/json' \
  --data '{"name":"Smoke","email":"smoke@laber.local","password":"Smoke@123456"}' \
  "$base/api/auth/sign-up/email")"

if [ "$signup_code" != "200" ]; then
  echo "sign-up failed (status: $signup_code)" >&2
  cat "$tmp/signup" >&2 || true
  docker logs "$name" >&2 || true
  exit 1
fi

repo_code="$(curl -sS --max-time 20 \
  -b "$tmp/cookies" -o "$tmp/repo" -w '%{http_code}' \
  -H 'content-type: application/json' \
  --data "$body" \
  "$base/api/repositories")"

if [ "$repo_code" != "500" ]; then
  echo "SSH clone to unreachable host returned status $repo_code, expected 500" >&2
  cat "$tmp/repo" >&2 || true
  docker logs "$name" >&2 || true
  exit 1
fi

set +e
curl -s -N --max-time 2 -b "$tmp/cookies" \
  "$base/api/activity/stream" > "$tmp/activity"
stream_status=$?
set -e

if [ "$stream_status" -ne 0 ] && [ "$stream_status" -ne 28 ]; then
  echo "activity stream request failed (curl exit $stream_status)" >&2
  exit 1
fi

if ! grep -q 'ssh: connect to host' "$tmp/activity"; then
  echo "SSH clone activity did not report the ssh connection error" >&2
  cat "$tmp/activity" >&2 || true
  docker logs "$name" >&2 || true
  exit 1
fi

echo "API image smoke test passed"
