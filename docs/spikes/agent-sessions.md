# Native agent sessions

These local probes used the pinned native runners and scripted providers. The recovery tests used fresh containers with external networking disabled.

## Codex

App-server `0.160.1` ran two host-owned MCP tools concurrently with `mcp_servers.<id>.supports_parallel_tool_calls` enabled. Its `dynamicTools` callbacks ran serially. [Pinned scheduler](https://github.com/openai/codex/blob/d27764b82f7118f674371e6d6e76271d9d606edb/codex-rs/core/src/tools/parallel.rs) · [Pinned MCP handler](https://github.com/openai/codex/blob/d27764b82f7118f674371e6d6e76271d9d606edb/codex-rs/core/src/tools/handlers/mcp.rs)

| Route | Callbacks before either result was released | Total callbacks | Model requests |
| --- | ---: | ---: | ---: |
| App-server `dynamicTools` | 1 | 2 | 2 |
| MCP without the parallel option | 1 | 2 | 2 |
| MCP with the parallel option | 2 | 2 | 2 |
| MCP with the parallel option, one host denial | 2 | 2 | 2 |

The table covers runs where the model request advertised parallel calls. The serial controls held the first call for 900 ms. A separate relay-mapped run advertised `parallel_tool_calls: false` and the fixture still returned two calls. Both callbacks arrived within 3 ms of each other and stayed pending together for about 200 ms. Each call ID had one result in the second model request.

The prototype projected only the two admitted aliases from the native MCP namespace into the existing model catalog. It restored the namespace on validated responses for Codex and removed it again from provider-facing history. Both aliases and call IDs survived, and the MCP request carried the original ID in `_meta.callId`. [Pinned call metadata](https://github.com/openai/codex/blob/d27764b82f7118f674371e6d6e76271d9d606edb/codex-rs/core/src/mcp_tool_call.rs#L1256-L1277)

The strict probe used one bearer-authenticated MCP server and a read-only Codex thread with shell, goal, and native input tools disabled. The relay excluded the native MCP resource helpers from the model catalog. Separate scripted requests for a resource helper and a goal tool failed before either reached a callback.

## Claude Code

Claude Agent SDK `0.3.332` with Claude Code `2.1.332` received two different calls in one scripted Messages response. The host held both MCP results. With `readOnlyHint: true` on both tools, both callbacks arrived before either result was released and stayed pending together for 1.506 seconds. The model made one continuation after both releases, carrying both original call IDs and host results. With one or both annotations omitted, only one callback reached the host during the 900 ms hold. Each blocking run used two callbacks and two model requests.

Returning `defer` from both hooks produced one `deferred_tool_use`, the second call, with zero MCP callbacks and one model request. A fresh SDK process resumed from the session-store mirror and ran only that call. Its sole continuation contained only that result. The single-call control deferred its one call with zero callbacks and one model request. [Claude Code defer reference](https://code.claude.com/docs/en/hooks#defer-a-tool-call-for-later)

A configured 1,000 ms MCP tool timeout closed the two waiting requests after about 1.1 seconds. The continuation carried two matched timeout errors and the host fixture executed neither call. [Claude Code MCP time limits](https://code.claude.com/docs/en/mcp#time-limits-on-mcp-tool-calls)

Anthropic also documents that `readOnlyHint` can allow a disconnected MCP call to be retried. The host needs to verify that a tool is read-only before setting the annotation and deduplicate calls by their admitted IDs. Scheduling write effects remains a separate host policy decision. [Claude Code MCP retry annotations](https://code.claude.com/docs/en/mcp#mark-tools-that-are-safe-to-call-twice)

## Grok Build

Grok Build `2.0.6` advertised ACP `loadSession`. The tested snapshot was the full `agent-host/sessions/<session-id>/` directory, including `session.sqlite` and its adjacent metadata. The 13 files totaled 66,768 bytes. The legacy working-directory history contained prompts only. A fresh process with a fresh profile loaded the same session from those bytes. [Grok session documentation](https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-pager/docs/user-guide/17-sessions.md#agent-stdio-session-management)

The follow-up retained the original call ID and exact tool result and reached the replacement MCP endpoint for a new call. The two turns used four model requests and two host tool callbacks, each approved once. The retired endpoint received zero requests. Checkfu handled one title request locally.

Re-selecting the expected model through ACP cleared a restore notice before the follow-up. A load requested from a different working directory returned the original stored directory. The host needs to verify the session and directory identity before admission.

A separate test took a consistent SQLite snapshot while the first MCP call was held, then stopped the container. The replacement reported zero model and tool requests during `session/load`. Its first new prompt sent one model request with the original call ID and a synthetic interrupted result. The replacement made zero MCP callbacks and had no approved receipt to deliver. The advertised ACP `session/resume` method produced the same result.

## Antigravity

The pinned Python SDK `0.1.24` restored a `LocalOpenAIAgentConfig` session using an explicit `save_dir`, the original `conversation_id`, and `SessionContinuationMode.RESUME`. The verified snapshot was one 393,216-byte `<conversation-id>.db`. A fresh process resumed from those bytes. An empty save directory failed during initialization with zero model or tool calls. [Antigravity session documentation](https://antigravity.google/docs/sdk/sessions/#control-reconnection-with-sessioncontinuationmode)

The follow-up used the host instructions supplied at resume and retained the original call ID and exact multiline tool result. Across both turns, the relay forwarded four model requests and the host ran two MCP tool callbacks. The restored process used replacement model and MCP endpoints. Both retired endpoints received zero requests. The relay projected only the admitted host tool into the provider catalog.

The database contained two copies of the retired MCP bearer in generation and executor metadata. The byte scan found zero copies of the model relay route or upstream provider bearer. H8 needs to retire that MCP authority before taking custody of the snapshot and keep durable engine state in protected storage, or keep live bearer authority out of the SDK's saved configuration through a host bridge.

A separate test took a consistent SQLite snapshot while the first MCP call was held, then stopped the container. Reopening the database made zero model and tool requests before the next prompt. The next prompt sent one model request with the original call ID and a `Step is still running` placeholder. The replacement made zero MCP callbacks and had no approved receipt to deliver. Calling `Conversation.chat()` without a new prompt still sent the placeholder.

## Approval waits

Neither pending-call snapshot restored the blocked callback. A replacement process needs a supported way to deliver the exact retained result before another provider request. The snapshot tests establish this even for a short approval. A longer MCP timeout does not repair restart behavior.

Each pinned runner completed a continuous MCP wait of at least one hour against a scripted provider. The host held each callback for 3,601 seconds. Elapsed time is from the first callback to the completed reply. Each reply required exactly two model requests and included the matching held result.

| Runner | Held callbacks | Elapsed | Runner configuration |
| --- | ---: | ---: | --- |
| Codex app-server | 2 | 60m 6.495s | MCP tool timeout at least 3,626 s |
| Claude Agent SDK | 2 | 60m 14.929s | MCP tool and idle timeouts at least 3,626 s, with automatic backgrounding disabled |
| Grok Build ACP | 1 | 60m 1.089s | Default MCP timeout |
| Antigravity SDK | 1 | 60m 1.041s | Streamable HTTP MCP timeout at least 3,626 s |

Checkfu currently gives a step two minutes, sets the container idle timeout to 180 seconds during the step and 30 seconds afterward, and retires the relay lease at step completion. These runner probes kept the same process, connection and container alive. Keep durable approval state in the Durable Object across eviction and deployment. [Codex MCP timeouts](https://learn.chatgpt.com/docs/extend/mcp?surface=cli) · [Claude Code MCP time limits](https://code.claude.com/docs/en/mcp#time-limits-on-mcp-tool-calls) · [Antigravity SDK MCP settings](https://antigravity.google/docs/sdk/reference/#skills-mcp-servers-and-subagents) · [Grok MCP settings](https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-pager/docs/user-guide/07-mcp-servers.md)

## Implementation implications

Use the Codex MCP parallel option with a relay that exposes only admitted aliases. Verify resource and goal helpers cannot reach execution. For Claude, use the read-only annotation only for tools whose host policy proves it; journal each admitted operation and call ID before execution because the SDK can retry a lost callback. Check the retained tool name and arguments on replay. Shared conformance should exercise independent calls and host approvals separately from scheduling write effects.

A snapshot can restore completed Grok Build and Antigravity turns. Before replacing either runner's current approval path, prove that it can load the last durable state, inject a retained result for the original tool call ID, and continue without repeating a started model request or approved write. Until that proof exists, keep the existing approval path.
