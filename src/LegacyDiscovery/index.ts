// Compatibility boundary for saved turns admitted before deferred connector
// discovery (`toolDiscovery: 2`). Only approved compatibility seams may import
// this module, and nothing outside src/LegacyDiscovery/ may import its internals.

export {
	LEGACY_DISCLOSURE_UNAVAILABLE,
	legacyConnectorDeclarations,
	legacyDescribeTool,
	legacySearchPage,
	savedSearchDeclaration,
} from "./Catalog.ts"
export type { LegacyConnectorDiscovery } from "./Catalog.ts"

export {
	SAVED_CONNECTOR_SEARCH_EXTENSION,
	createPiLegacyMcpSupport,
	deferSavedTurnCompaction,
	projectSavedToolResult,
	savedCatalogProjectionFor,
	takeLegacySearchExtension,
	uninstallLegacySearchExtension,
	withholdSavedConnectorResult,
} from "./Pi.ts"
export type { SavedConnectorResultProjection } from "./Pi.ts"

export {
	confirmLegacyActionEvents,
	createManagedLegacyDiscovery,
	isLegacyActionRow,
	legacyDisclosureUnavailableError,
	legacyDiscoveryForStepCall,
	nonLegacyToolResultIds,
	projectLegacyStep,
} from "./Harness.ts"
export type { ProjectLegacyDiscovery } from "./Harness.ts"
