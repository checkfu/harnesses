> [!WARNING]
> **Deprecated:** Checkfu has simplified to a single Pi Durable runtime that lives directly inside [`checkfu/checkfu`](https://github.com/checkfu/checkfu) under [`packages/pi`](https://github.com/checkfu/checkfu/tree/main/packages/pi). This standalone multi-harness package is no longer actively maintained.

# Harnesses

Run coding agents on Cloudflare Workers with one session API for streaming replies, approving tools, and resuming turns after a restart.

| Harnesses                                   | Where they run                                              |
| ------------------------------------------- | ----------------------------------------------------------- |
| Pi, DeepSeek, OpenCode                      | Durable Objects                                             |
| Codex, Claude Code, Antigravity, Grok Build | Containers                                                  |
| Your own harness                            | Your HTTPS service, with a Durable Object tracking the turn |

## Get started

```sh
npm install @checkfu/harnesses effect@4.2.1
```

If npm has `engine-strict` enabled, use Node 26.4 or later for OpenCode's dependencies.

This install includes DeepSeek through the [`@checkfu/deepseek-durable-objects`](https://www.npmjs.com/package/@checkfu/deepseek-durable-objects) dependency.

Enable `nodejs_compat`. Run `makeHarnessSession` inside a SQLite Durable Object and forward its alarm to the session. Your app supplies credentials, workspace access, and tools. [Run the session starter](examples/session-worker) · [Model providers](Providers.md)

Use `/alchemy` with Alchemy or `/workerd` with Rolldown. Import turn schemas from `/session-protocol` and model selection helpers from `/providers`.

For image support, check `harnessCapabilities` from `/session-protocol` and choose a vision model. DeepSeek takes a Cloudflare Images binding as `deepSeekImages.binding`. Container harnesses use an image build that advertises image input.

Build the unified sandbox image from `sandboxContainerImage()` (`container/Sandbox.Dockerfile` in the installed package). Container harnesses run colocated inside the session sandbox at `/workspace` with their native workspace tools, persistent vendor sessions, live inline Checkfu tool execution via the host relay, and durable pauses for approvals and custom tools.
With a matching image, a Durable Object can recover a completed step whose receipt reached storage before the restart. An uncertain step is interrupted without another model request.
Pi reports an interrupted turn when a restart cuts off its model request. It records the original request and waits for new input.

The Claude Agent SDK, Codex app-server, Antigravity SDK, and Grok Build ACP run their own native workspace tools inside the session sandbox while Checkfu tools (MCP, OpenAPI, artifacts, codemode, custom tools) execute through the host relay's policy and durable journal.

For a standalone native runner, build `container/Dockerfile` via `harnessContainerImage()`. Set `nativeWorkspaceDir` to enable the agent's native workspace tools. Use `makeCloudflareNativeContainer` from `/cloudflare-container` with Wrangler or `makeNativeContainer` from `/alchemy` with Alchemy. [Run the Wrangler starter](examples/session-worker#codex-in-a-container).

To bring your own harness, set `harness` to `"custom"` and supply `custom.endpoint` and `custom.token`. The endpoint validates the bearer token and uses the request and response schemas in `/custom-harness`. Opt in to `custom.protocol: 2` for images and reasoning text. [Deploy the starter](examples/custom-harness)

Import the native control token binding, port, and relay origin from `@checkfu/harnesses/native-control` when wiring your own container host.

Use `/storage-manifest` to include the runtime’s storage shapes in your deployment compatibility checks.

## Run checks

For host tests, import scripted models and an in-memory Pi backend from `@checkfu/harnesses/testing/pi`.

Use Node 24 and the Bun version in `package.json`.

```sh
bun install --frozen-lockfile
bun install --cwd container --frozen-lockfile
bun run verify
```

CI tests the packed release in Workerd and Docker. A matching `vX.Y.Z` tag on `main` publishes the verified archive to npm and GitHub.
