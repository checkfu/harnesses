#!/usr/bin/env bash
set -euo pipefail

archive="${1:?Usage: bash scripts/check-container.sh <tarball>}"
scratch=$(mktemp -d)
standalone=""
cleanup() {
	if [[ -n "$standalone" ]]; then docker rm -f "$standalone" >/dev/null 2>&1 || true; fi
	rm -rf "$scratch"
}
trap cleanup EXIT

tar -xzf "$archive" -C "$scratch"
docker build --iidfile "$scratch/sandbox-image" -f "$scratch/package/container/Sandbox.Dockerfile" "$scratch/package"
docker run --rm --network none --entrypoint /bin/sh "$(cat "$scratch/sandbox-image")" -c '
	gh --version >/dev/null
	uv --version >/dev/null
	uvx --version >/dev/null
	grep -Fx '\''Acquire::EnableSrvRecords "false";'\'' /etc/apt/apt.conf.d/99checkfu-no-srv >/dev/null
'
docker run --rm --network none \
  --env HOME=/home/harness \
  --env CHECKFU_ANTIGRAVITY_PYTHON=/opt/checkfu-antigravity/bin/python \
  --env CHECKFU_GROK_BUILD_BIN=/opt/checkfu-grok/grok \
  --volume "$PWD/container/test:/srv/container/test:ro" \
  --volume "$PWD/src/Testing/OpenAIResponses.ts:/srv/src/Testing/OpenAIResponses.ts:ro" \
  --volume "$PWD/test/standalone/conformance/host-tool-result.ts:/srv/test/standalone/conformance/host-tool-result.ts:ro" \
  --entrypoint setpriv "$(cat "$scratch/sandbox-image")" \
  --reuid=harness --regid=harness --init-groups -- \
  node --report-exclude-network --test /srv/container/test/*.test.ts

docker build --iidfile "$scratch/standalone-image" -f "$scratch/package/container/Dockerfile" "$scratch/package"
standalone=$(docker run --rm --detach --network none \
	--env CHECKFU_NATIVE_CONTROL_TOKEN=installed-fixture "$(cat "$scratch/standalone-image")")
docker exec "$standalone" node --input-type=module -e '
	import assert from "node:assert/strict"
	import { constants } from "node:fs"
	import { access } from "node:fs/promises"
	import { setTimeout } from "node:timers/promises"

	assert.equal(process.getuid(), 1000)
	await access("/workspace", constants.W_OK)
	await access("/.checkfu-native-state", constants.W_OK)
	const url = "http://127.0.0.1:8080/capabilities"
	const signal = AbortSignal.timeout(10_000)
	let reply
	while (reply === undefined) {
		signal.throwIfAborted()
		reply = await fetch(url, { signal }).catch(() => undefined)
		if (reply === undefined) await setTimeout(100, undefined, { signal })
	}
	assert.equal(reply.status, 401)
	await reply.body?.cancel()
	const ready = await fetch(url, { headers: { authorization: "Bearer installed-fixture" }, signal })
	assert.equal(ready.status, 200)
	const { protocol, features } = await ready.json()
	assert.equal(protocol.length, 2)
	assert.ok(protocol.every(Number.isInteger))
	assert.ok(Array.isArray(features))
'
