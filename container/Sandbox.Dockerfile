FROM oven/bun:1.4.2@sha256:9114c058aeae42162ee16dd5084b95fe9473970bb6bcb5b232ab1630f0546895 AS dependencies
WORKDIR /srv
COPY container/package.json container/bun.lock ./
COPY container/src/ container/src/
COPY src/Protocol/ImageInput.ts src/Protocol/Limits.ts src/Protocol/ModelEffort.ts src/Protocol/Native.ts src/Protocol/NativeControl.ts src/Protocol/NativeToolAllowlists.ts src/Protocol/
# A private checkout can have owner-only modes. Keep the copied files readable by the runtime user.
RUN --mount=type=cache,target=/root/.bun/install/cache \
	chmod -R a+rX /srv && \
	bun install --frozen-lockfile --production --ignore-scripts --linker=isolated && \
	mkdir /claude-platform /codex-platform && \
	rm -rf /srv/node_modules/.bun/@anthropic-ai+claude-agent-sdk-linux-*-musl@* && \
	mv /srv/node_modules/.bun/@anthropic-ai+claude-agent-sdk-linux-*@* /claude-platform/ && \
	mv /srv/node_modules/.bun/@openai+codex@*-linux-* /codex-platform/

FROM node:24-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530 AS native-base
ARG TARGETARCH
RUN printf 'Acquire::EnableSrvRecords "false";\n' > /etc/apt/apt.conf.d/99checkfu-no-srv && \
	apt-get update && \
	apt-get install -y --no-install-recommends ca-certificates curl git jq python3 python3-pip python3-venv ripgrep unzip zstd && \
	python3 -m compileall -q /usr/lib/python3* && \
	rm -rf /var/lib/apt/lists/*
RUN --mount=type=bind,source=container/antigravity-requirements.txt,target=/tmp/antigravity-requirements.txt \
	python3 -m venv /opt/checkfu-antigravity && \
	/opt/checkfu-antigravity/bin/pip install --disable-pip-version-check --no-cache-dir \
		--require-hashes --only-binary=:all: -r /tmp/antigravity-requirements.txt
RUN case "$TARGETARCH" in \
		amd64) platform=linux-x86_64; digest=1a2fff29072ddda23562d9482de62c34128e3d34a0275652eeb0391052de6933 ;; \
		arm64) platform=linux-aarch64; digest=7e1edaca2ec8956c0200e3d65c54677f9edf3a55dba297aaadeb4ef252221046 ;; \
		*) exit 1 ;; \
	esac && \
	mkdir /opt/checkfu-grok && \
	curl --fail --silent --show-error --location --retry 3 \
		"https://storage.googleapis.com/grok-build-public-artifacts/cli/unified/agent-host-2.0.6-$platform.zst" \
		--output /tmp/checkfu-grok-build.zst && \
	zstd -qd /tmp/checkfu-grok-build.zst -o /opt/checkfu-grok/grok && \
	rm /tmp/checkfu-grok-build.zst && \
	printf '%s  /opt/checkfu-grok/grok\n' "$digest" | sha256sum --check --strict && \
	chmod 0755 /opt/checkfu-grok/grok
COPY --from=dependencies /claude-platform/ /srv/node_modules/.bun/
COPY --from=dependencies /codex-platform/ /srv/node_modules/.bun/
COPY --from=dependencies /srv /srv
FROM native-base AS standalone
RUN install -d -o node -g node -m 0700 /workspace /.checkfu-native-state
WORKDIR /engine
USER node
EXPOSE 8080
# Avoid reverse DNS stalls in the Claude SDK's diagnostic report.
CMD ["node", "--report-exclude-network", "/srv/container/src/Serve.ts"]

FROM native-base AS sandbox
ARG TARGETARCH
RUN case "$TARGETARCH" in \
		amd64) digest=3ff57ee1d323cf8ccb836f8fa4e59b9490aec0ebf596478e90f2ddd796bbb270 ;; \
		arm64) digest=2aa49071b5cc4665ae6f3af7d513f874fa9a648daf0aa4107f0630444ffbca1f ;; \
		*) exit 1 ;; \
	esac && \
	curl --fail --silent --show-error --location --retry 3 \
		"https://github.com/cli/cli/releases/download/v2.107.0/gh_2.107.0_linux_$TARGETARCH.tar.gz" \
		--output /tmp/gh.tar.gz && \
	printf '%s  /tmp/gh.tar.gz\n' "$digest" | sha256sum --check --strict && \
	tar -xzf /tmp/gh.tar.gz --strip-components=2 -C /usr/local/bin "gh_2.107.0_linux_$TARGETARCH/bin/gh" && \
	rm -f /tmp/gh.tar.gz && \
	chmod 0755 /usr/local/bin/gh
COPY --from=ghcr.io/astral-sh/uv:0.13.9@sha256:d3b601f0c7b118bc1753febf7c41cc80981df678445e0254284eecf84db79a7d /uv /uvx /usr/local/bin/
# UID 1000 (harness) runs native harness runtimes; UID 1001 (agent) owns shared workspace group access.
# Container stays USER root so SandboxMachine can install egress CA certs and set mount ownership
# before dropping privileges per command.
RUN usermod --login harness --home /home/harness --move-home node && \
	groupmod --new-name harness node && \
	groupadd --gid 1001 agent && \
	useradd --uid 1001 --gid 1001 --create-home --shell /bin/bash agent && \
	usermod -aG agent harness && \
	mkdir -p /run/checkfu-harness /var/lib/checkfu-harness/state /workspace /mnt/session/outputs && \
	chown harness:harness /run/checkfu-harness /var/lib/checkfu-harness/state && \
	chmod 0700 /run/checkfu-harness /var/lib/checkfu-harness/state && \
	chown harness:agent /workspace /mnt/session/outputs && \
	chmod 0775 /workspace /mnt/session/outputs
USER root
WORKDIR /
CMD ["sleep", "infinity"]
