# Spike S3, S4, S5: Native Tools, Cold-Resume Waits, and OpenCode Placement

This document records the architecture spikes for migrating Checkfu's harnesses from the shared 5-tool shim to native harness tools while preserving Checkfu's C1–C16 guarantees.

## Spike S3 — G2 Native Tools and Checkfu MCP Wait Delivery

All four G2 harnesses (`claude-code`, `codex`, `grok-build`, `antigravity`) will run colocated inside `SandboxMachine` with native built-in tools enabled under the harness's native permission mode, and Checkfu-specific tools (MCP, OpenAPI, custom, memory, artifacts, followups, codemode, subagent) exposed over a unified Streamable HTTP Checkfu MCP server.

### Unified Wait Protocol for Checkfu Tools
1. **Immediate `PauseTurn`:** As soon as a Checkfu MCP tool requires human confirmation (`confirm_tool`) or an external custom tool result (`return_custom_tool_result`), the Durable Object immediately calls `PauseTurn` so the session state and UI reflect `waiting` without delay.
2. **Warm window `W`:** While the DO waits for the answer, the container process stays warm for a bounded window `W` (e.g., 30–60s). If the user/caller responds within `W`, the Checkfu MCP call returns directly in-flight with zero cold-resume overhead.
3. **Cold DO-execute-and-deliver fallback:** If `W` expires (or the container recycles during an hours-long wait), the container exits cleanly after persisting its native transcript to DO storage. When the user/caller later answers, the DO executes the approved MCP/OpenAPI tool (or records the custom result) durably and resumes the container harness to deliver the settled result:
   - **Claude Code (`@anthropic-ai/claude-agent-sdk@0.3.332` / Claude Code `2.1.332`):**
     - Uses `systemPrompt: { type: "preset", preset: "claude_code", append }` (dropping `verbatimPrompts: true`), `tools: { type: "preset", preset: "claude_code" }`, `settingSources: ["user", "project"]`, and `disallowedTools: ["WebSearch"]` under `limited` networking (C15) while permitting `WebSearch` under `unrestricted` networking with search-fee metering (C11).
     - Persists transcript entries to DO storage via `sessionStore` (`sessionStoreFlush: "eager"`).
     - Uses solo-only `PreToolUse` `permissionDecision: "defer"` when falling back from warm wait `W` to cold resume (`resume: sessionId`), re-admitting the deferred call via `PreToolUse` `allow` so Checkfu MCP returns the DO-executed result. Verified in [`container/test/G2Spikes.test.ts`](../../container/test/G2Spikes.test.ts).
   - **Codex (`@openai/codex@0.160.1` + `@jaminzhou/codex-app-server-client@0.5.3`):**
     - Uses `ephemeral: false` so Codex persists thread rollouts under `CODEX_HOME`, which the host snapshots to DO storage per runtime generation.
     - Runs with native tools (`sandbox: "workspace-write"`, `approvalPolicy: "never"` for built-ins inside the unprivileged agent UID) and `config.web_search: "disabled"` under `limited` networking vs `"live"` under `unrestricted` with search-fee metering.
     - Observes native tool calls via `item/started` and `item/completed` notifications.
     - Cold-resumes Checkfu waits across process restarts via `thread/resume` + `thread/inject_items` (delivering the `function_call` + `function_call_output` items). Verified in [`container/test/G2Spikes.test.ts`](../../container/test/G2Spikes.test.ts).
   - **Grok Build (`grok-build 2.0.6` + `@agentclientprotocol/sdk@2.12.0`):**
     - Runs with native tools enabled (dropping `--tools ""`) and `--disable-web-search` + `supports_backend_search = false` under `limited` networking.
     - Uses `session/request_permission` to distinguish built-in tools (native policy) from Checkfu MCP tools (`checkfu__*`) and `session/update` to observe tool events.
     - Persists `.grok` session state to DO storage and uses ACP `session/load` (verified in [`container/test/G2Spikes.test.ts`](../../container/test/G2Spikes.test.ts), falling back to transcript handoff if a future binary lacks `loadSession`).
   - **Antigravity (`google-antigravity==0.1.24`):**
     - Enables native capabilities (`file_reads=True`, `file_writes=True`, `command_execution=True`) alongside `mcp=True` and real-file `skills_paths` materialized outside `/workspace`.
     - Snapshots `app_data_dir` SQLite state to DO storage per runtime generation, rotating the turn-scoped Checkfu MCP bearer token so no live token is persisted in DO snapshots.
     - Verified SDK config surface (`LocalOpenAIAgentConfig`, `CapabilitiesConfig`, persistence across `Agent` instances) in [`container/test/G2Spikes.test.ts`](../../container/test/G2Spikes.test.ts).

## Spike S4 — DeepSeek Native Tools in G1 Durable Object

Audited `@checkfu/deepseek-durable-objects` (`0.2.2-rc.5` DeepSeek runtime) against published `@deepseek-ai/dsh-tool-*` packages:

- All five target native tool plugins are published at exact matching version `0.2.2-rc.5`:
  - `@deepseek-ai/dsh-tool-fs@0.2.2-rc.5` (`read`, `write`, `edit`) over `ctx.fs`
  - `@deepseek-ai/dsh-tool-bash@0.2.2-rc.5` (`bash`) over `ctx.bash` / shell seam
  - `@deepseek-ai/dsh-tool-skill@0.2.2-rc.5` (`skill`) over `ctx.skill`
  - `@deepseek-ai/dsh-tool-todo@0.2.2-rc.5` (`todo_write`) over the event-sourced session log
  - `@deepseek-ai/dsh-tool-web@0.2.2-rc.5` (`web_fetch`, `web_search`) over `ctx.web`
- `@deepseek-ai/dsh-tool-fs-search@0.2.2-rc.5` depends directly on `@vscode/ripgrep` and `@deepseek-ai/dsh-subprocess`, which cannot run in `workerd`. Therefore PR 12 will implement a pure-JS `ctx.fs`-backed `glob`/`grep` toolset in `deepseek-durable-objects` (matching `dsh-tool-fs-search` contracts with zero native binaries or subprocesses).
- Host seam mapping in PR 13 (`@checkfu/harnesses`):
  - `ctx.fs` → `SessionWorkspace` DO (no container startup needed for pure file operations)
  - `ctx.bash` → `SandboxMachine` exec
  - `ctx.skill` → `/mnt/skills` registry
  - `ctx.web` → egress-gated `fetch` enforcing C15 (`allowed_hosts`)

## Spike S5 — OpenCode Placement Decision: **Keep in G1 (Durable Object)**

Audited `@opencode/sdk@2.4.2`, `@opencode/server@2.4.2`, and `@opencode/core@2.4.2`:

### Evidence
1. **First-class `workerd` workspace drivers:** Both `@opencode/sdk/workerd` and `@opencode/sdk/workerd/effect` expose `workspaceProviders: Readonly<Record<string, WorkspaceDriver.Interface>>` in `CreateOptions`.
2. **Native tools route through `Environment`, not raw `node:fs`:**
   - `read`, `write`, `edit`, `shell`, `glob`, and `grep` all operate against `Environment.Service` (`environment.files`, `environment.spawner`, `environment.rg`), constructed via `Environment.workspace(id, driver)` returned from `WorkspaceDriver.connect()`.
   - `EnvironmentDriver` allows overriding direct file primitives (`read`, `write`, `stat`, `list`, `remove`, `move`, `mkdir`, `append`) while providing a `ChildProcessSpawner` for `shell` and `rg` (`glob`/`grep`).
   - `read`'s only `FSUtil` dependency is pure path containment (`FSUtil.contains`) and instruction discovery; all file reads/listings execute through `target.environment.files`.
3. **Virtual skills without `FSUtil.scan`:** `Skill` supports virtual `skill://` URIs via `EmbeddedSource` / `skills.transform`, so Checkfu agent skills load natively in `workerd` without scanning the host filesystem.
4. **Egress-gated `webfetch`:** `WebFetchTool` uses Effect's `HttpClient` backed by `OpenCodeWorkerd.create({ fetch })`, allowing Checkfu's `usage.fetch` wrapper to enforce C15 egress policy on all non-model URLs.
5. **Lifecycle alarm compatibility:** `ServerWorkerd.replacements` binds `Workspace.node` with `onIdleScheduled -> storage.setAlarm`. Because `agents/harness/opencode`'s `prefixTables` blocks direct engine `setAlarm` calls (`EngineAlarmError`), `Workspace.scheduleNextIdle` catches scheduling failures gracefully while Checkfu's `SandboxMachine` owns container idle sleep.

### Decision
**Keep OpenCode in G1 (in-DO SQLite Durable Object).** Do not move OpenCode into `SandboxMachine`. In PR 14:
- Register a `checkfu` `WorkspaceDriver` via `workspaceProviders` backing `environment.files` with `SessionWorkspace` DO and `environment.spawner` / `rg` with `SandboxMachine`.
- Retain OpenCode's native tools (`read`, `write`, `edit`, `patch`, `glob`, `grep`, `shell`, `webfetch`, `skill`, `todo`) in `context.tool.transform` while removing only unsupported tools (`image_generate`, `video_generate`, `question`, and `websearch` under `limited` networking), and register Checkfu's MCP/OpenAPI/custom/memory/artifact/followups tools alongside them.
- Gate non-model `fetch` calls in `OpenCodeRequestUsage` through Checkfu's egress policy.
