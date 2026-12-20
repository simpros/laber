#!/usr/bin/env bash
set -euo pipefail

image="${1:?usage: $0 <image>}"

docker run --rm --entrypoint /usr/bin/git "$image" --version
docker run --rm --entrypoint /usr/bin/ssh "$image" -V

key_dir="$(mktemp -d)"
trap 'rm -rf "$key_dir"' EXIT
ssh-keygen -q -t ed25519 -N "" -f "$key_dir/key"
key_b64="$(base64 < "$key_dir/key" | tr -d '\n')"

docker run --rm \
  --user 1001:1001 \
  -e "SSH_KEY_B64=$key_b64" \
  --entrypoint /usr/local/bin/bun \
  "$image" -e '
    import { cloneRepo } from "/app/apps/server/src/lib/git.ts";
    const key = Buffer.from(process.env.SSH_KEY_B64 ?? "", "base64").toString();
    let error = "";
    try {
      await cloneRepo("ssh://git@127.0.0.1:1/smoke.git", "/tmp/smoke-clone", undefined, key);
    } catch (caught) {
      error = String(caught);
    }
    if (!/ssh: connect to host/.test(error)) {
      console.error(error || "clone unexpectedly succeeded");
      process.exit(1);
    }
    console.log("git invoked ssh without a shell");
  '
