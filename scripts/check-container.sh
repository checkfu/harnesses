#!/usr/bin/env bash
set -euo pipefail

archive="${1:?Usage: bash scripts/check-container.sh <tarball>}"
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT

tar -xzf "$archive" -C "$scratch"
docker build --iidfile "$scratch/image" -f "$scratch/package/container/Dockerfile" "$scratch/package"
docker run --rm --network none \
  --env CHECKFU_ANTIGRAVITY_PYTHON=/opt/checkfu-antigravity/bin/python \
  --env CHECKFU_GROK_BUILD_BIN=/opt/checkfu-grok/grok \
  --volume "$PWD/container/test:/srv/container/test:ro" \
  --volume "$PWD/src/Testing/OpenAIResponses.ts:/srv/src/Testing/OpenAIResponses.ts:ro" \
  --volume "$PWD/test/standalone/conformance/host-tool-result.ts:/srv/test/standalone/conformance/host-tool-result.ts:ro" \
  --entrypoint sh "$(cat "$scratch/image")" \
  -c 'node --report-exclude-network --test /srv/container/test/*.test.ts'

docker build --iidfile "$scratch/sandbox-image" -f "$scratch/package/container/Sandbox.Dockerfile" "$scratch/package"
docker run --rm --network none \
  --env HOME=/home/harness \
  --env CHECKFU_ANTIGRAVITY_PYTHON=/opt/checkfu-antigravity/bin/python \
  --env CHECKFU_GROK_BUILD_BIN=/opt/checkfu-grok/grok \
  --volume "$PWD/container/test:/srv/container/test:ro" \
  --volume "$PWD/src/Testing/OpenAIResponses.ts:/srv/src/Testing/OpenAIResponses.ts:ro" \
  --volume "$PWD/test/standalone/conformance/host-tool-result.ts:/srv/test/standalone/conformance/host-tool-result.ts:ro" \
  --entrypoint setpriv "$(cat "$scratch/sandbox-image")" \
  --reuid=harness --regid=harness --init-groups -- \
  node --report-exclude-network --test /srv/container/test/GrokG2.test.ts
