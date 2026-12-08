import type { Api, Model } from "@earendil-works/pi-ai"
import type { MutableModels } from "@earendil-works/pi-ai/models"
import * as Effect from "effect/Effect"
import type { ProviderCredentialCheck, ProviderRuntimeConfig } from "../Providers/Catalog.ts"
import { createProviderModels, modelPriceEvidence } from "../Providers/Runtime.ts"
import type { ModelPriceEvidence } from "../Providers/Runtime.ts"
import { checkCatalogProviderCredentials } from "./PiCatalog.ts"

interface PiProviderSessionContext {
	readonly sessionId: string
}

/** Operation admitted by the native runtime, available even when the Pi harness reopens. */
interface PiProviderOperationContext {
	readonly currentOperationId: () => string | null
	readonly managedProviderFetch?: ProviderRuntimeConfig["managedProviderFetch"]
}

export interface PiSessionProviders {
	readonly createModels: (operation?: PiProviderOperationContext) => MutableModels
	readonly pricingFor: (model: Model<Api>) => ModelPriceEvidence
	readonly checkCredentials: (provider: string) => ProviderCredentialCheck
}

export interface PiProviderRuntimeService {
	readonly forSession: (context: PiProviderSessionContext) => Effect.Effect<PiSessionProviders>
}

const operationConfig = (config: ProviderRuntimeConfig, operation?: PiProviderOperationContext) => {
	const operationFetch = operation?.managedProviderFetch
	return operationFetch === undefined
		? config
		: {
				...config,
				managedProviderFetch: (provider: string) =>
					operationFetch(provider) ?? config.managedProviderFetch?.(provider),
			}
}

export const staticPiProviderRuntime = (
	config: ProviderRuntimeConfig,
): PiProviderRuntimeService => ({
	forSession: () =>
		Effect.succeed({
			createModels: (operation) => createProviderModels(operationConfig(config, operation)),
			pricingFor: (model) => modelPriceEvidence(config, model),
			checkCredentials: (provider) =>
				checkCatalogProviderCredentials(provider, config, config.customProviders),
		}),
})
