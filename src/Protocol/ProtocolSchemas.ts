import * as Option from "effect/Option"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import * as IpNetwork from "effect/net/IpNetwork"
import * as NetAddress from "effect/net/NetAddress"
import { BUILTIN_TOOL_NAMES, BuiltinToolName } from "./BuiltinTools.ts"
import { MAX_MESSAGE_TEXT_LENGTH, MAX_QUERY_INTEGER } from "./Limits.ts"

export const MAX_IDENTIFIER_LENGTH = 256
const MAX_ERROR_TYPE_LENGTH = 128
const MAX_ERROR_MESSAGE_LENGTH = 4096
export const MAX_THINKING_TEXT_LENGTH = 16_384

export const NonNegativeInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
export const PositiveInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
export const NonEmptyString = Schema.String.check(Schema.isMinLength(1))
export const ResourceId = Schema.String.check(
	Schema.isMinLength(1),
	Schema.isMaxLength(MAX_IDENTIFIER_LENGTH),
)
export const ErrorType = Schema.String.check(
	Schema.isMinLength(1),
	Schema.isMaxLength(MAX_ERROR_TYPE_LENGTH),
)
export const ErrorMessage = Schema.String.check(
	Schema.isMinLength(1),
	Schema.isMaxLength(MAX_ERROR_MESSAGE_LENGTH),
)

const SINGLE_PATH_SEGMENT_MESSAGE = 'must be a single non-empty path segment (not "." or "..")'
const SinglePathSegmentCheck = Schema.isPattern(/^(?!\.\.?$)[^/\\]+$/, {
	message: SINGLE_PATH_SEGMENT_MESSAGE,
})

export const SessionId = Schema.String.check(
	Schema.isMinLength(1),
	Schema.isMaxLength(MAX_IDENTIFIER_LENGTH),
	SinglePathSegmentCheck,
).pipe(Schema.brand("SessionId"))

export const ProviderCredentialId = Schema.String.check(Schema.isPattern(/^pcrd_[0-9a-f]{32}$/u))

export const MessageText = Schema.String.check(
	Schema.isMinLength(1),
	Schema.isMaxLength(MAX_MESSAGE_TEXT_LENGTH),
)

export const TextBlock = Schema.Struct({
	type: Schema.Literal("text"),
	text: Schema.String,
})
export type TextBlock = typeof TextBlock.Type

export const ToolRejection = Schema.Literals(["unavailable", "invalid_arguments", "blocked"])
export type ToolRejection = typeof ToolRejection.Type

const MicroUsd = Schema.Int.check(
	Schema.isGreaterThanOrEqualTo(0),
	Schema.isLessThanOrEqualTo(MAX_QUERY_INTEGER),
).annotate({ description: "Millionths of one US dollar" })

export const ModelRequestCost = Schema.Union([
	Schema.Struct({
		type: Schema.Literals(["catalog_estimate", "provider_reported"]),
		micro_usd: MicroUsd,
	}),
	Schema.Struct({ type: Schema.Literal("unknown"), micro_usd: Schema.Null }),
	Schema.Struct({
		type: Schema.Literal("cancelled_before_dispatch"),
		micro_usd: Schema.Literal(0),
	}),
])
export type ModelRequestCost = typeof ModelRequestCost.Type

const CacheCreationUsage = Schema.Struct({
	ephemeral_5m_input_tokens: NonNegativeInt,
	ephemeral_1h_input_tokens: NonNegativeInt,
})

export const ModelUsage = Schema.Struct({
	input_tokens: NonNegativeInt,
	output_tokens: NonNegativeInt,
	cache_read_input_tokens: Schema.optionalKey(NonNegativeInt),
	cache_creation_input_tokens: Schema.optionalKey(NonNegativeInt),
	cache_creation: Schema.optionalKey(CacheCreationUsage),
})
export type ModelUsage = typeof ModelUsage.Type

const cacheCreationCounts = (usage: ModelUsage) => {
	if (usage.cache_creation !== undefined) {
		return usage.cache_creation
	}
	return {
		ephemeral_5m_input_tokens: usage.cache_creation_input_tokens ?? 0,
		ephemeral_1h_input_tokens: 0,
	}
}

export const addModelUsage = (a: ModelUsage, b: ModelUsage): ModelUsage => {
	const cacheRead = (a.cache_read_input_tokens ?? 0) + (b.cache_read_input_tokens ?? 0)
	const cacheCreation = (a.cache_creation_input_tokens ?? 0) + (b.cache_creation_input_tokens ?? 0)
	const hasBreakdown = a.cache_creation !== undefined || b.cache_creation !== undefined
	const breakdown =
		hasBreakdown && cacheCreation > 0
			? (() => {
					const left = cacheCreationCounts(a)
					const right = cacheCreationCounts(b)
					return {
						ephemeral_5m_input_tokens:
							left.ephemeral_5m_input_tokens + right.ephemeral_5m_input_tokens,
						ephemeral_1h_input_tokens:
							left.ephemeral_1h_input_tokens + right.ephemeral_1h_input_tokens,
					}
				})()
			: undefined
	return {
		input_tokens: a.input_tokens + b.input_tokens,
		output_tokens: a.output_tokens + b.output_tokens,
		...(cacheRead > 0 ? { cache_read_input_tokens: cacheRead } : {}),
		...(cacheCreation > 0 ? { cache_creation_input_tokens: cacheCreation } : {}),
		...(breakdown !== undefined ? { cache_creation: breakdown } : {}),
	}
}

export const EnvironmentNetworking = Schema.Union([
	Schema.Struct({
		type: Schema.Literal("unrestricted"),
	}),
	Schema.Struct({
		type: Schema.Literal("limited"),
		allow_mcp_servers: Schema.Boolean,
		allow_package_managers: Schema.Boolean,
		allowed_hosts: Schema.Array(NonEmptyString),
	}),
])
export type EnvironmentNetworking = typeof EnvironmentNetworking.Type

const reservedIpv4 = [
	"0.0.0.0/8",
	"10.0.0.0/8",
	"100.64.0.0/10",
	"127.0.0.0/8",
	"169.254.0.0/16",
	"172.16.0.0/12",
	"192.0.0.0/24",
	"192.0.2.0/24",
	"192.168.0.0/16",
	"198.18.0.0/15",
	"198.51.100.0/24",
	"203.0.113.0/24",
	"224.0.0.0/3",
].map(IpNetwork.fromStringUnsafe)

const ipv6GlobalUnicast = IpNetwork.fromStringUnsafe("2000::/3")
const reservedIpv6 = [
	"2001::/32",
	"2001:2::/48",
	"2001:10::/28",
	"2001:20::/28",
	"2001:db8::/32",
	"2002::/16",
].map(IpNetwork.fromStringUnsafe)

const isPublicAddress = (ip: NetAddress.IpAddress): boolean => {
	const address = NetAddress.isIpv6Address(ip)
		? Option.getOrElse(NetAddress.fromIpv4Mapped(ip), () => ip)
		: ip
	return NetAddress.isIpv4Address(address)
		? !reservedIpv4.some((range) => IpNetwork.contains(range, address))
		: IpNetwork.contains(ipv6GlobalUnicast, address) &&
				!reservedIpv6.some((range) => IpNetwork.contains(range, address))
}

const isPublicIpAddress = (ip: string): boolean => {
	const trimmed = ip.trim().toLowerCase()
	const bare = trimmed.startsWith("[") && trimmed.endsWith("]") ? trimmed.slice(1, -1) : trimmed
	if (
		bare.includes("%") ||
		(bare.includes(":") && bare.includes(".") && !bare.startsWith("::ffff:"))
	) {
		return false
	}
	const parsed = NetAddress.ipFromString(bare)
	return Result.isSuccess(parsed) && isPublicAddress(parsed.success)
}

const isLocalOrPrivateHost = (hostname: string): boolean => {
	const lower = hostname.toLowerCase().replace(/\.+$/u, "")
	if (lower.length === 0) {
		return true
	}
	if (
		lower === "localhost" ||
		lower.endsWith(".localhost") ||
		lower.endsWith(".local") ||
		lower.endsWith(".internal") ||
		lower.endsWith(".arpa")
	) {
		return true
	}
	if (lower.startsWith("[") && lower.endsWith("]")) {
		return !isPublicIpAddress(lower)
	}
	const ipv4 = NetAddress.ipv4FromString(lower)
	if (Result.isSuccess(ipv4)) {
		return !isPublicAddress(ipv4.success)
	}
	return !lower.includes(".")
}

const MAX_MCP_SERVER_URL_LENGTH = 2048
export const MAX_MCP_SERVERS = 20
export const MAX_OPENAPI_TOOLSETS = 20
export const MAX_MCP_SERVER_NAME_LENGTH = 32

export const McpServerUrl = Schema.String.check(
	Schema.isMinLength(1),
	Schema.isMaxLength(MAX_MCP_SERVER_URL_LENGTH),
)

export const McpServerName = Schema.String.check(
	Schema.isMinLength(1),
	Schema.isMaxLength(MAX_MCP_SERVER_NAME_LENGTH),
	Schema.isPattern(/^[A-Za-z0-9-]+(?:_[A-Za-z0-9-]+)*$/u, {
		expected:
			"letters, digits, hyphens and single underscores, not starting or ending with an underscore",
	}),
)

const PermissionPolicy = Schema.Literals(["always_allow", "always_ask"])
const MAX_MCP_TOOL_POLICIES = 128
const MAX_MCP_TOOL_NAME_LENGTH = 128
const MAX_CUSTOM_TOOLS = 64
const MAX_CUSTOM_TOOL_DESCRIPTION_LENGTH = 4096

const ConnectorPermissionPolicy = Schema.Literals([
	"always_allow",
	"always_ask",
	"allow_read_only",
]).annotate({
	description:
		"always_allow runs calls without asking; always_ask waits for a person; allow_read_only runs MCP tools the server marks read-only and GET or HEAD operations, and asks for the rest.",
})

const permissionConfig = <S extends Schema.Top>(policy: S) =>
	Schema.Struct({
		enabled: Schema.optionalKey(Schema.Boolean).annotate({
			description:
				"Set false to keep the tool out of the session. Unspecified tools are enabled by default.",
		}),
		permission_policy: Schema.optionalKey(Schema.Struct({ type: policy })),
	})

const PermissionConfig = permissionConfig(PermissionPolicy)
const ConnectorPermissionConfig = permissionConfig(ConnectorPermissionPolicy)

const McpToolset = Schema.Struct({
	type: Schema.Literal("mcp_toolset"),
	mcp_server_name: McpServerName,
	default_config: Schema.optionalKey(ConnectorPermissionConfig).annotate({
		description:
			"Defaults for this server's tools. Named configs can override enabled and permission_policy independently. MCP tools are enabled and require confirmation by default.",
	}),
	configs: Schema.optionalKey(
		Schema.Array(
			Schema.Struct({
				name: Schema.String.check(
					Schema.isMinLength(1),
					Schema.isMaxLength(MAX_MCP_TOOL_NAME_LENGTH),
				),
				...ConnectorPermissionConfig.fields,
			}),
		).check(Schema.isMaxLength(MAX_MCP_TOOL_POLICIES)),
	),
})

const CustomToolName = Schema.String.check(
	Schema.isPattern(/^[A-Za-z0-9_-]{1,64}$/u, {
		expected: "1-64 letters, digits, underscores or hyphens",
	}),
)

const CustomTool = Schema.Struct({
	type: Schema.Literal("custom"),
	name: CustomToolName,
	description: NonEmptyString.check(Schema.isMaxLength(MAX_CUSTOM_TOOL_DESCRIPTION_LENGTH)),
	input_schema: Schema.JsonObject,
})
export type CustomTool = typeof CustomTool.Type

const MAX_OPENAPI_OPERATIONS = 256
const MAX_OPENAPI_OPERATION_NAME_LENGTH = 64
const MAX_OPENAPI_DESCRIPTION_LENGTH = 1024
const MAX_OPENAPI_PATH_LENGTH = 2048
const MAX_OPENAPI_PARAMETERS = 64

const publicHttpsUrl = (refusal: string) =>
	Schema.String.check(
		Schema.isMaxLength(MAX_MCP_SERVER_URL_LENGTH),
		Schema.makeFilter((url) => {
			const parsed = URL.canParse(url) ? new URL(url) : undefined
			return (
				(parsed !== undefined &&
					parsed.protocol === "https:" &&
					parsed.username === "" &&
					parsed.password === "" &&
					parsed.search === "" &&
					parsed.hash === "" &&
					!isLocalOrPrivateHost(parsed.hostname) &&
					!url.includes("?") &&
					!url.includes("#")) ||
				refusal
			)
		}),
	)

export const OpenApiBaseUrl = publicHttpsUrl(
	"A base_url uses a public HTTPS address with only a server and optional path.",
).annotate({
	description:
		"The public HTTPS origin and path where the API is served. All calls use this origin and stay under this path.",
})

const OpenApiOperationName = Schema.String.check(
	Schema.isMaxLength(MAX_OPENAPI_OPERATION_NAME_LENGTH),
	Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]*$/u, {
		expected: "a letter or underscore, then letters, digits and underscores",
	}),
)

const OpenApiMethod = Schema.Literals(["get", "put", "post", "delete", "options", "head", "patch"])

const OpenApiParameter = Schema.Struct({
	name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
	in: Schema.Literals(["path", "query", "header"]),
	required: Schema.Boolean,
	style: Schema.Literals([
		"simple",
		"form",
		"spaceDelimited",
		"pipeDelimited",
		"deepObject",
		"json",
	]),
	explode: Schema.Boolean,
})
export type OpenApiParameter = typeof OpenApiParameter.Type

export const OpenApiOperation = Schema.Struct({
	name: OpenApiOperationName,
	description: Schema.String.check(Schema.isMaxLength(MAX_OPENAPI_DESCRIPTION_LENGTH)),
	method: OpenApiMethod,
	path: Schema.String.check(
		Schema.isMaxLength(MAX_OPENAPI_PATH_LENGTH),
		Schema.isPattern(/^\/[^?#]*$/u, { expected: "a path starting with a slash, without a query" }),
	),
	parameters: Schema.Array(OpenApiParameter).check(Schema.isMaxLength(MAX_OPENAPI_PARAMETERS)),
	body: Schema.optionalKey(
		Schema.Struct({
			content_type: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
			required: Schema.Boolean,
		}),
	),
	input_schema: Schema.JsonObject,
	output_schema: Schema.optionalKey(Schema.JsonObject),
}).annotate({
	description:
		"One operation of the API, read from its document when the agent version was created. The agent calls it as mcp__<name>__<operation>.",
})
export type OpenApiOperation = typeof OpenApiOperation.Type

const OpenApiSelection = Schema.Struct({
	operations: Schema.optionalKey(
		Schema.Array(OpenApiOperationName).check(Schema.isMaxLength(MAX_OPENAPI_OPERATIONS)),
	),
	tags: Schema.optionalKey(
		Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128))).check(
			Schema.isMaxLength(64),
		),
	),
}).annotate({
	description:
		"Keeps only the operations with one of these names (operationId, or method and path when it has none) or tags.",
})

const OpenApiDocumentSha256 = Schema.String.check(
	Schema.isPattern(/^[0-9a-f]{64}$/u, { expected: "64 lowercase hexadecimal characters" }),
)

const OpenApiSourceFields = {
	include: Schema.optionalKey(OpenApiSelection),
	base_url: Schema.optionalKey(OpenApiBaseUrl),
}

const OpenApiSource = Schema.Union([
	Schema.Struct({ document_url: OpenApiBaseUrl, ...OpenApiSourceFields }),
	Schema.Struct({ document_sha256: OpenApiDocumentSha256, ...OpenApiSourceFields }),
]).annotate({
	description:
		"What the operations were read from: the document_url, or the SHA-256 of the inline document's canonical JSON (keys sorted), with the include and base_url the request gave.",
})

const OpenApiToolset = Schema.Struct({
	type: Schema.Literal("openapi_toolset"),
	name: McpServerName,
	base_url: OpenApiBaseUrl,
	source: Schema.optionalKey(OpenApiSource),
	operations: Schema.Array(OpenApiOperation).check(
		Schema.isMinLength(1),
		Schema.isMaxLength(MAX_OPENAPI_OPERATIONS),
		Schema.makeFilter(
			(operations) =>
				new Set(operations.map((operation) => operation.name)).size === operations.length ||
				"Operations must have distinct names.",
		),
	),
	default_config: McpToolset.fields.default_config.annotate({
		description:
			"Defaults for this API’s operations. Named configs can override enabled and permission_policy independently. Operations are enabled and require confirmation by default.",
	}),
	configs: McpToolset.fields.configs,
})
export type OpenApiToolset = typeof OpenApiToolset.Type

const AgentToolset = Schema.Struct({
	type: Schema.Literal("agent_toolset"),
	default_config: Schema.optionalKey(PermissionConfig).annotate({
		description:
			"Defaults for the built-in workspace tools. Named configs can override enabled and permission_policy independently. Built-in tools are enabled and run without confirmation by default.",
	}),
	configs: Schema.optionalKey(
		Schema.Array(Schema.Struct({ name: BuiltinToolName, ...PermissionConfig.fields })).check(
			Schema.isMaxLength(BUILTIN_TOOL_NAMES.length),
		),
	),
})

const AgentTool = Schema.Union([McpToolset, CustomTool, OpenApiToolset, AgentToolset])
export type AgentTool = typeof AgentTool.Type

export const AgentTools = Schema.Array(AgentTool).check(
	Schema.isMaxLength(MAX_MCP_SERVERS + MAX_CUSTOM_TOOLS + MAX_OPENAPI_TOOLSETS + 1),
)

export type SessionPreviewType = "agent.message" | "agent.thinking"

export type SessionEventPreview =
	| {
			readonly type: "event_start"
			readonly event: { readonly id: string; readonly type: SessionPreviewType }
	  }
	| {
			readonly type: "event_delta"
			readonly event_id: string
			readonly delta: {
				readonly type: "content_delta"
				readonly index: number
				readonly content: { readonly type: "text"; readonly text: string }
			}
	  }
