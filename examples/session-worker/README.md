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

## Codex in a Container

Start Docker, set `OPENAI_API_KEY` and `SESSION_TOKEN` in `.dev.vars`, then run `npx wrangler dev --config wrangler.native.json`. Use the same requests above.

The Worker holds the provider key and routes Container requests through the session relay. Set `MODEL_ID` in the Wrangler config to use a different model. For local tests, set `OPENAI_BASE_URL` to a loopback base URL such as `http://127.0.0.1:8081/v1`. The Worker appends `/responses`.
