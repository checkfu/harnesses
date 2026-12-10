# Custom harness Worker

The Worker uses OpenAI. It returns tool calls to the host and passes the host's results back to the model.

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

Version 1 is the default. To opt in to version 2, set `custom.protocol: 2` in `makeHarnessSession`. The host checks versions and model IDs with an authenticated GET on the same URL. It refuses a v2 turn if the endpoint does not advertise v2.

Set `HARNESS_IMAGE_MODELS` to the comma-separated model IDs that support image tool results and stateless function calling in the OpenAI Responses API. The Worker uses Responses for every v2 step on those models so each image stays attached to its tool result. Other steps use Chat Completions.

For tool history, the host supplies the published turns and sets `custom.historyScope` to an opaque identifier for the endpoint's authority. Change the scope when the endpoint's credentials or permission to receive retained results changes. The Worker advertises `tool-history` in the `custom-harness-features` response header. Version 2 carries text tool results from completed, published turns under the same scope. The host retains at most 16 exchanges and 128 KiB of tool history per Session. Older tool data yields to the current turn when the step reaches its size limit.

Version 2 can return optional visible reasoning in `thinking`. The host carries it into the final reply. Tool-result images share a 128 KiB budget per step. Keep the endpoint and version enabled while approvals are pending.

With a Checkfu-managed model, version 2 requests up to 32,000 output tokens, or the model’s lower limit, and returns up to 16,384 characters per tool result. Version 1 keeps its 1,024-token request setting and 8,192-character result limit. Some provider adapters add reasoning tokens to the version 1 request.

An endpoint can report `usage` in its final reply. The host keeps them with the reply. Billing and spend limits use Checkfu’s provider request receipts, so calls your endpoint sends directly are outside those controls.
