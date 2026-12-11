# Run a harness session Worker

Copy the starter into the project where you installed Harnesses.

```sh
npm install -D wrangler
cp -R node_modules/@checkfu/harnesses/examples/session-worker ./starter
cd starter
```

## Pi in a Durable Object

Set `ANTHROPIC_API_KEY` and `SESSION_TOKEN` in `.dev.vars`, then run `npx wrangler dev`. Set `SESSION_TOKEN` in your shell to the same value before running these requests. Send successive turns to the same session name to keep the conversation.

```sh
session=http://localhost:8787/sessions/example
curl -H "Authorization: Bearer $SESSION_TOKEN" --data 'Remember my city is Vancouver.' "$session/turns/1"
curl -H "Authorization: Bearer $SESSION_TOKEN" --data 'What is my city?' "$session/turns/2"
```

The starter uses one token for all sessions and sends reply-only turns. Your application supplies tenant access, tools, and usage storage.

## Pi with Cloudflare Agents Lifecycle

Install the Agents and Pi packages used by this starter.

```sh
npm install agents@0.35.0 @earendil-works/pi-durable@1.8.0
npx wrangler dev --config wrangler.lifecycle.json
```

Use the same environment variables and requests. Turn numbers are operation IDs. Resending a completed turn retrieves its saved result after a restart.

## OpenCode in a Durable Object

Use the same environment variables and requests. OpenCode stores its conversation in SQLite. The starter uses the Harnesses build plugin so OpenCode and Harnesses share one Effect instance.

```sh
npm install -D @alchemy.run/cloudflare-runtime@2.0.0-beta.87 rolldown@1.2.16
npx wrangler dev --config wrangler.opencode.json
```

## Codex in a Container

Start Docker, set `OPENAI_API_KEY` and `SESSION_TOKEN` in `.dev.vars`, then run `npx wrangler dev --config wrangler.native.json`. Use the same requests above.

The Worker holds the provider key and routes Container requests through the session relay. Set `MODEL_ID` in the Wrangler config to use a different model. For local tests, set `OPENAI_BASE_URL` to a loopback base URL such as `http://127.0.0.1:8081/v1`. The Worker appends `/responses`.

### Approve a tool call

Set `SESSION_REPORT_TOOL=true` in the Codex Worker's `.dev.vars` and restart Wrangler. The host offers one tool that reads a fixed example report after approval.

```sh
turn=http://localhost:8787/sessions/report/turns/1
prompt='Read /report using the read tool.'
curl -H "Authorization: Bearer $SESSION_TOKEN" --data "$prompt" "$turn"
```

Copy the full `approval_path` from the paused response. Send `approve` or `deny` to that path, then repeat the original turn to resume.

```sh
curl -H "Authorization: Bearer $SESSION_TOKEN" --data approve "http://localhost:8787$approval_path"
curl -H "Authorization: Bearer $SESSION_TOKEN" --data "$prompt" "$turn"
```

You can restart Wrangler between the pause and approval. Keep `SESSION_REPORT_TOOL=true` and use the same local storage directory.

## Use your own harness endpoint

Point `HARNESS_ENDPOINT` in `.dev.vars` to your HTTPS [custom harness Worker](../custom-harness/README.md). Set `HARNESS_TOKEN` to the endpoint’s bearer token of 16–256 URL-safe characters. Use a separate `SESSION_TOKEN` for this Session Worker. Set `MODEL_ID` in the config to a model the endpoint serves. Run `npx wrangler dev --config wrangler.custom.json` and follow the report approval commands above.

The Session Worker keeps the report and its approval in the Durable Object. It sends the result to the endpoint after approval. This Worker needs no provider key. The endpoint owns model access and billing.

## DeepSeek in a Durable Object (Lifecycle API)

Set `DEEPSEEK_API_KEY` (or `OPENROUTER_API_KEY` with `PROVIDER_ID=openrouter`) and `SESSION_TOKEN` in `.dev.vars`, then run:

```sh
npx wrangler dev --config wrangler.deepseek.json
```

Set `SESSION_REPORT_TOOL=true` to test durable host-owned approvals across Wrangler restarts.

## Claude Code, Antigravity, and Grok Build in a Container (Lifecycle API)

Start Docker, set `SESSION_TOKEN` plus the provider key (`ANTHROPIC_API_KEY` for Claude Code, `OPENROUTER_API_KEY` for Antigravity or Grok Build) in `.dev.vars`, and run the matching plain Wrangler config:

```sh
npx wrangler dev --config wrangler.claude-code.json
npx wrangler dev --config wrangler.antigravity.json
npx wrangler dev --config wrangler.grok-build.json
```

Each starter uses `@checkfu/harnesses/lifecycle` (`createHarnessLifecycle` with `Lifecycle.install(this).use(...)`), `@checkfu/harnesses/host-policy` (`createStandaloneHostPolicy`), host-owned credentials, exact container egress (`origin !== relayOrigin -> 403`), and durable host approvals with no Checkfu server configuration.

## Versioning and vendor constraints

- Package releases follow patch-only versioning during `0.0.x` (`0.0.N`). Pin exact numeric versions when deploying.
- Container starters (`codex`, `claude-code`, `antigravity`, `grok-build`) require Cloudflare Containers / Docker locally and depend on each vendor binary's supported runtime interface and terms.
- `deepseek` uses `@checkfu/deepseek-durable-objects` for SQLite-backed Durable Object sessions; inline image normalization requires a Cloudflare Images binding.
