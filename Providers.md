# Provider routing

Choose a provider, resolve a model, or connect your own credential store.

## Package imports

- `@checkfu/harnesses/providers` lists providers, resolves model IDs, and validates custom provider configuration.
- `@checkfu/harnesses/provider-runtime` provides model transports and the `ProviderCredentials` interface for use inside a Worker or Durable Object.

## Host-owned credentials

Pass a `ProviderCredentials` implementation as `modelCredentials` to `makeHarnessSession`. Set `modelCredentialId` on the turn to an opaque reference from your own store. The public `CredentialReference` schema accepts strings from 1 to 256 characters.

Your `has(id, provider, signal)` method checks whether the reference is available for the requested provider. Your `fetch(id, provider, active)` method returns a fetch function that checks the current grant and `active()` before sending, adds the credential at the provider boundary, and honors the request's abort signal. Look up the credential in your host and keep it out of the turn and the container.

## Built-in providers

[Checkfu Integrations](https://github.com/checkfu/integrations) supplies the OpenAI, Anthropic, and OpenRouter base URLs and authentication schemes. Harnesses supplies the model defaults and reads the provider configuration from your Worker environment.

- `openai` (`OPENAI_API_KEY`, OpenAI Responses API)
- `anthropic` (`ANTHROPIC_API_KEY`, Anthropic Messages API)
- `openrouter` (`OPENROUTER_API_KEY`, routing Claude models to native Anthropic Messages and other models to OpenAI Chat Completions)
- `cloudflare-ai-gateway` (`CLOUDFLARE_GATEWAY_ID` + `CLOUDFLARE_AI_API_KEY`/`CLOUDFLARE_ACCOUNT_ID` over HTTPS, or zero-token native Cloudflare Worker `AI` binding passthrough)
- `cloudflare-workers-ai` (`CLOUDFLARE_AI_API_KEY` + `CLOUDFLARE_ACCOUNT_ID`, OpenAI-compatible Workers AI endpoint)

## Chat output limits

Antigravity and Grok Build send an output limit on OpenRouter, Cloudflare AI Gateway, Workers AI, and Vercel AI Gateway even when the engine leaves it unset. The host uses 32,000 tokens or the model’s lower limit. Other custom endpoints use their own default when the engine omits a limit.

## Custom format-compatible providers

Any endpoint speaking `openai-responses`, `openai-completions`, or `anthropic-messages` can be declared via `parseCustomProvidersManifest` (from `CHECKFU_PROVIDERS`) with explicit auth (`bearer`, `api_key_header`, or `none`), optional static `headers`, and env-referenced `secret_headers`. Inline secrets are rejected fail-closed, and all referenced secret env vars must live under the dedicated `CHECKFU_PROVIDER_SECRET_*` namespace so unrelated deployment, Worker binding, or built-in credentials can never be referenced.
