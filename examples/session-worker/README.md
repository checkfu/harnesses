# Run a Pi session Worker

Copy the starter into the project where you installed Harnesses.

```sh
npm install -D wrangler
cp -R node_modules/@checkfu/harnesses/examples/session-worker ./starter
cd starter
```

Set `ANTHROPIC_API_KEY` and `SESSION_TOKEN` in `.dev.vars`, then run `npx wrangler dev`. Send successive turns to the same session name to keep the conversation.

```sh
session=http://localhost:8787/sessions/example
curl -H "Authorization: Bearer $SESSION_TOKEN" --data 'Remember my city is Vancouver.' "$session/turns/1"
curl -H "Authorization: Bearer $SESSION_TOKEN" --data 'What is my city?' "$session/turns/2"
```

The starter uses one token for all sessions and sends reply-only turns. Your application supplies tenant access, tools, and usage storage.
