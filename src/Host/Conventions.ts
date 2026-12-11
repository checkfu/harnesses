import {
	NATIVE_CONTROL_TOKEN_ENV,
	NATIVE_HARNESS_PORT,
	NATIVE_RELAY_ORIGIN,
} from "../Protocol/NativeControl.ts"

export interface HostNativeHeaders {
	readonly failure: string
	readonly stepReceipt: string
	readonly stepId: string
	readonly reattach: string
	readonly antigravityLazyTools: string
}

export interface HostConventions {
	readonly controlTokenEnv: string
	readonly relayOrigin: string
	readonly harnessPort: number
	readonly mcpServerName: string
	readonly mcpToolPrefix: string
	readonly managedApiKeySentinel: string
	readonly headers: HostNativeHeaders
}

export interface HostConventionsOverrides {
	readonly controlTokenEnv?: string
	readonly relayOrigin?: string
	readonly harnessPort?: number
	readonly mcpServerName?: string
	readonly mcpToolPrefix?: string
	readonly managedApiKeySentinel?: string
	readonly headers?: Partial<HostNativeHeaders>
}

/**
 * Legacy Checkfu names retained forever for existing Checkfu OSS and Cloud
 * deployments, persisted storage keys, and previously shipped container images.
 */
export const CHECKFU_HOST_CONVENTIONS: HostConventions = Object.freeze({
	controlTokenEnv: NATIVE_CONTROL_TOKEN_ENV,
	relayOrigin: NATIVE_RELAY_ORIGIN,
	harnessPort: NATIVE_HARNESS_PORT,
	mcpServerName: "checkfu",
	mcpToolPrefix: "mcp__checkfu__",
	managedApiKeySentinel: "checkfu-managed",
	headers: Object.freeze({
		failure: "x-checkfu-native-failure",
		stepReceipt: "x-checkfu-native-step-receipt",
		stepId: "x-checkfu-native-step-id",
		reattach: "x-checkfu-native-reattach",
		antigravityLazyTools: "x-checkfu-native-antigravity-lazy-tools",
	}),
})

const nonEmpty = (value: string, label: string): string => {
	const trimmed = value.trim()
	if (trimmed.length === 0) {
		throw new RangeError(`${label} must be a non-empty string.`)
	}
	return trimmed
}

/**
 * Resolve host-configurable control and MCP conventions while defaulting every
 * unset field to Checkfu's backward-compatible legacy names.
 */
export const resolveHostConventions = (overrides?: HostConventionsOverrides): HostConventions => {
	if (overrides === undefined) {
		return CHECKFU_HOST_CONVENTIONS
	}
	const mcpServerName =
		overrides.mcpServerName === undefined
			? CHECKFU_HOST_CONVENTIONS.mcpServerName
			: nonEmpty(overrides.mcpServerName, "mcpServerName")
	const mcpToolPrefix =
		overrides.mcpToolPrefix === undefined
			? overrides.mcpServerName === undefined
				? CHECKFU_HOST_CONVENTIONS.mcpToolPrefix
				: `mcp__${mcpServerName}__`
			: nonEmpty(overrides.mcpToolPrefix, "mcpToolPrefix")
	const relayOrigin =
		overrides.relayOrigin === undefined
			? CHECKFU_HOST_CONVENTIONS.relayOrigin
			: new URL(nonEmpty(overrides.relayOrigin, "relayOrigin")).origin
	const harnessPort = overrides.harnessPort ?? CHECKFU_HOST_CONVENTIONS.harnessPort
	if (!Number.isInteger(harnessPort) || harnessPort < 1 || harnessPort > 65_535) {
		throw new RangeError("harnessPort must be an integer between 1 and 65535.")
	}
	return {
		controlTokenEnv:
			overrides.controlTokenEnv === undefined
				? CHECKFU_HOST_CONVENTIONS.controlTokenEnv
				: nonEmpty(overrides.controlTokenEnv, "controlTokenEnv"),
		relayOrigin,
		harnessPort,
		mcpServerName,
		mcpToolPrefix,
		managedApiKeySentinel:
			overrides.managedApiKeySentinel === undefined
				? CHECKFU_HOST_CONVENTIONS.managedApiKeySentinel
				: nonEmpty(overrides.managedApiKeySentinel, "managedApiKeySentinel"),
		headers: {
			failure:
				overrides.headers?.failure === undefined
					? CHECKFU_HOST_CONVENTIONS.headers.failure
					: nonEmpty(overrides.headers.failure, "headers.failure"),
			stepReceipt:
				overrides.headers?.stepReceipt === undefined
					? CHECKFU_HOST_CONVENTIONS.headers.stepReceipt
					: nonEmpty(overrides.headers.stepReceipt, "headers.stepReceipt"),
			stepId:
				overrides.headers?.stepId === undefined
					? CHECKFU_HOST_CONVENTIONS.headers.stepId
					: nonEmpty(overrides.headers.stepId, "headers.stepId"),
			reattach:
				overrides.headers?.reattach === undefined
					? CHECKFU_HOST_CONVENTIONS.headers.reattach
					: nonEmpty(overrides.headers.reattach, "headers.reattach"),
			antigravityLazyTools:
				overrides.headers?.antigravityLazyTools === undefined
					? CHECKFU_HOST_CONVENTIONS.headers.antigravityLazyTools
					: nonEmpty(overrides.headers.antigravityLazyTools, "headers.antigravityLazyTools"),
		},
	}
}

export const mcpToolNameFor = (conventions: HostConventions, toolName: string): string =>
	`${conventions.mcpToolPrefix}${nonEmpty(toolName, "toolName")}`

export const parseMcpToolName = (
	conventions: HostConventions,
	qualifiedName: string,
): string | undefined =>
	qualifiedName.startsWith(conventions.mcpToolPrefix) &&
	qualifiedName.length > conventions.mcpToolPrefix.length
		? qualifiedName.slice(conventions.mcpToolPrefix.length)
		: undefined
