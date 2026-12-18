#!/usr/bin/env bash
# Publishes Agent Black Box on BoxLite Cloud: the read-only UI, the hosted gateway and the
# in-chat viewer, all on one box.
#
#   deploy/boxlite/deploy.sh <data dir> [--fresh]
#
# <data dir> is a BLACKBOX_DATA_DIR with the sessions to publish (record them with
# npm run demo ...). Its sessions, rules, proofs, replays and anchor repo are published
# (never the token files or pending approvals). Its signing keypair is installed in the box
# separately, so the gateway signs new sessions with the same key: use a demo-only data
# folder, never one whose key you rely on. Needs Docker, a built repo (npm run build) and
# BOXLITE_API_KEY in the environment or in .env; that key reaches the container through a
# temporary env file and is never printed.
set -euo pipefail

DATA="${1:?usage: deploy/boxlite/deploy.sh <data dir> [--fresh]}"
shift
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

KEY="${BOXLITE_API_KEY:-}"
if [ -z "$KEY" ] && [ -f "$REPO/.env" ]; then
  KEY="$(sed -nE 's/^BOXLITE_API_KEY[[:space:]]*=[[:space:]]*(.*)$/\1/p' "$REPO/.env" | tr -d '\r' | head -1)"
fi
[ -n "$KEY" ] || { echo "BOXLITE_API_KEY is not set (environment or .env)" >&2; exit 1; }
printf 'BOXLITE_API_KEY=%s\n' "$KEY" > "$WORK/deploy.env"

# App: tracked and untracked source (not ignored) plus the built dist/ folders. No .env, no keys.
cd "$REPO"
{ git ls-files -co --exclude-standard; find . -path ./node_modules -prune -o -type d -name dist -print | sed 's#^\./##'; } \
  | grep -vE '^\.env$|(^|/)\.blackbox/|\.ed25519\.key$|^site/|^deploy/' | sort -u > "$WORK/app-files.txt"
tar -czf "$WORK/app.tgz" -T "$WORK/app-files.txt"

# Data: everything needed to show and verify the sessions, minus private material.
tar -czf "$WORK/data.tgz" -C "$DATA" \
  --exclude=./keys/proxy.ed25519.key --exclude=./tokens.json --exclude=./demo-agent.token --exclude=./approvals .
if tar -tzf "$WORK/data.tgz" | grep -qE 'ed25519\.key$|tokens\.json|\.token$'; then
  echo "refusing: private material in the data bundle" >&2
  exit 1
fi

# The data folder's signing keypair, passed separately (never inside data.tgz): the box must sign
# the gateway's sessions with the same key the uploaded sessions were signed with, or they would all
# fail verification. Publish a demo-only data folder: the box holds its private key.
for f in proxy.ed25519.key proxy.ed25519.pub; do
  [ -s "$DATA/keys/$f" ] || { echo "missing $DATA/keys/$f (run npm run keys with this data dir)" >&2; exit 1; }
done
cp "$DATA/keys/proxy.ed25519.key" "$WORK/signing.key"
cp "$DATA/keys/proxy.ed25519.pub" "$WORK/signing.pub"

cp "$REPO/deploy/boxlite/deploy.mjs" "$WORK/deploy.mjs"
cp "$REPO/deploy/boxlite/lifecycle.mjs" "$WORK/lifecycle.mjs"
# Git Bash on Windows: docker.exe needs a Windows path for the work folder.
HOSTWORK="$(cygpath -m "$WORK" 2>/dev/null || echo "$WORK")"
MSYS_NO_PATHCONV=1 docker run --rm --env-file "$HOSTWORK/deploy.env" -v "$HOSTWORK:/deploy" -w /work node:22 \
  sh -c "npm init -y >/dev/null && npm i --no-audit --no-fund @boxlite-ai/boxlite >/dev/null 2>&1 && cp /deploy/deploy.mjs /deploy/lifecycle.mjs . && node deploy.mjs $*"

# The gateway URL contains its access secret: keep it in a gitignored file, never print it.
if [ -s "$WORK/gateway-url.txt" ]; then
  cp "$WORK/gateway-url.txt" "$REPO/.gateway-url"
  echo "Hosted gateway URL saved to .gateway-url (gitignored). Anyone with it can use the hosted tools."
fi
if [ -s "$WORK/viewer-url.txt" ]; then
  cp "$WORK/viewer-url.txt" "$REPO/.viewer-url"
  echo "Black Box viewer URL (show_black_box in the chat) saved to .viewer-url (gitignored)."
fi
