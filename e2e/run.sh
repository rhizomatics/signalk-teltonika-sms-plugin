#!/usr/bin/env bash
# End-to-end check: installs the plugin in the official SignalK server image, with a stand-in for the router,
# and checks that notifications become texts. Needs Docker and Node.
# Checks this checkout, or with VERSION set, that release from npm, installed through the server's App Store.
# OUT: folder for logs. SIGNALK_VERSION: server image tag.
set -euo pipefail
cd "$(dirname "$0")"
export VERSION="${VERSION:-}" OUT="${OUT:-$PWD/out}" SIGNALK=signalk-e2e
VERSION="${VERSION#v}"
SIGNALK_VERSION="${SIGNALK_VERSION:-latest}"
mkdir -p "$OUT"
work=$(mktemp -d)
trap 'docker logs -t "$SIGNALK" >"$OUT/signalk.log" 2>&1; docker rm -f "$SIGNALK" >/dev/null 2>&1; rm -rf "$work"' EXIT
# RutOS serves its API over HTTPS with a self-signed certificate
export TLS_KEY="$work/key.pem" TLS_CERT="$work/cert.pem"
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=router \
  -keyout "$TLS_KEY" -out "$TLS_CERT" 2>/dev/null

docker pull -q "signalk/signalk-server:$SIGNALK_VERSION"
# Host network: the server finds the stand-in router on 127.0.0.1
docker run -d --name "$SIGNALK" --network host "signalk/signalk-server:$SIGNALK_VERSION" >/dev/null
if [[ -z "$VERSION" ]]; then
  # packed as it would be for npm, so a file or dependency missing from the package is found
  (cd .. && npm run -s build && npm pack --pack-destination "$work" >/dev/null)
  docker cp "$work"/*.tgz "$SIGNALK:/tmp/plugin.tgz"
fi
node check.mjs | tee "$OUT/results.txt"
