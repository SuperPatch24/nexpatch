#!/usr/bin/env bash
# Builds the Windows agent reproducibly and records its version and SHA-256 for the API.
# Same Go version + same source = same file, so anyone can check the published exe matches this source.
# The build is unsigned. Signing (.github/workflows/agent-sign.yml) only adds a signature; agent/verify.mjs
# checks a signed exe still matches this source through its Authenticode hash, which ignores the signature.
#   AGENT_OUT / RELEASE_OUT: build somewhere else (used by CI to compare without touching the shipped files).
set -euo pipefail
cd "$(dirname "$0")"
VERSION=$(sed -n 's/^const AgentVersion = "\(.*\)"/\1/p' main.go)
OUT=${AGENT_OUT:-../api/assets/agent/nexpatch-agent.exe}
RELEASE=${RELEASE_OUT:-../api/src/lib/agentrelease.js}
mkdir -p "$(dirname "$OUT")"
CGO_ENABLED=0 GOOS=windows GOARCH=amd64 go build -trimpath -buildvcs=false -ldflags "-s -w -buildid=" -o "$OUT" .
SHA=$(sha256sum "$OUT" | cut -d' ' -f1)
SIZE=$(stat -c %s "$OUT")
cat > "$RELEASE" <<JS
// Written by agent/build.sh (and agent/sign-release.mjs when signed). Do not edit by hand: rebuild the agent instead.
export const AGENT_RELEASE = Object.freeze({ version: '$VERSION', sha256: '$SHA', size: $SIZE, unsignedSha256: '$SHA', signed: false, goVersion: '$(go env GOVERSION)', file: 'nexpatch-agent.exe' });
JS
echo "Built $OUT $VERSION $SHA"
