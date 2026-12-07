# Custom harness Worker

The Worker uses OpenAI Chat Completions. It returns tool calls to the host and passes the host's results back to the model.

In a new directory, install the package and copy the starter.

```sh
npm init -y
npm install @checkfu/harnesses effect@4.2.1
cp node_modules/@checkfu/harnesses/examples/custom-harness/{worker.mjs,wrangler.jsonc} .
```

Set a private `HARNESS_TOKEN` and an OpenAI API key, then deploy.

```sh
npx wrangler secret put HARNESS_TOKEN
npx wrangler secret put OPENAI_API_KEY
npx wrangler deploy
```

Use the deployed HTTPS URL and the same bearer token in your host's harness configuration.

Version 1 is the default. To opt in to version 2, set `custom.protocol: 2` in `makeHarnessSession`. Set `HARNESS_IMAGE_MODELS` to the comma-separated model IDs that accept images. The host checks versions and model IDs with an authenticated GET on the same URL. The endpoint answers each POST with the version it received.

Tool-result images share a 128 KiB budget per step. Keep the endpoint and version enabled while approvals are pending.
