import {
	MAX_MCP_SERVERS,
	McpServerBinding,
	mcpHostAllowed,
	openApiToolsets,
} from "../Protocol/Connectors.ts"
import type { AgentTool, OpenApiToolset } from "../Protocol/Connectors.ts"
import type { WorkerObjectState } from "../Protocol/Cloudflare.ts"
import { APPROVAL_AUTHORIZATION_CHANGED } from "../Protocol/ToolAuthorization.ts"
import type { ToolAuthorization } from "../Protocol/ToolAuthorization.ts"
import type { Extension } from "@earendil-works/pi-durable"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import {
	API_CALL_TIMEOUT_MS,
	ApiAnswer,
	fetchAnswer,
	outcomeOf,
	uncertainApiAnswer,
} from "../OpenApi/OpenApiCall.ts"
import type { ApiRequest } from "../OpenApi/OpenApiCall.ts"
import { buildRequest } from "../OpenApi/OpenApiRequest.ts"
import type { ConnectorDiscovery } from "../Harness/ConnectorCall.ts"
import {
	legacyDescriptionName,
	legacyDescriptionText,
	legacySearchPage,
	savedSearchCatalog,
} from "../Harness/LegacyConnectorDiscovery.ts"
import {
	MAX_TOOL_LIST_BYTES,
	cacheableTools,
	legacyMcpDiscovery,
	mcpExtension,
	mcpRegistry,
	mcpToolDeclaration,
	withinCatalog,
} from "./PiMcp.ts"
import type {
	McpDispatch,
	McpRegistered,
	McpRegistry,
	McpResultWorkspace,
	McpServerEntry,
} from "./PiMcp.ts"
import { mcpPermission } from "./PiActions.ts"
import type { McpCaller, McpPeer } from "./PiMcpCaller.ts"
import { schemaFault } from "./PiSchemaFault.ts"
import { projectSavedConnectorResult } from "./SavedConnectorResults.ts"
import type { SavedConnectorResultProjection } from "./SavedConnectorResults.ts"
import {
	MAX_MCP_RESPONSE_BYTES,
	MCP_CALL_TIMEOUT_MS,
	MCP_CREDENTIAL_EMPTY,
	MCP_CREDENTIAL_ENDED,
	MCP_RELAY_TIMEOUT_MS,
	McpCallOutcome,
	McpListOutcome,
	McpToolDescriptors,
	NO_CREDENTIAL,
	mcpCallScope,
	mcpTimedOut,
	toolDisplay,
	unconfirmedMcp,
	withMcpDeadline,
} from "./PiMcpTypes.ts"
import type { McpFailure, McpToolDescriptor } from "./PiMcpTypes.ts"
import { MCP_TURN_KEY } from "./Admission.ts"
import {
	MAX_MCP_ERROR_MESSAGE_LENGTH,
	McpServerErrorType,
	McpServerErrors,
	McpTurn,
} from "../Harness/TurnContract.ts"
import type { McpServerError } from "../Harness/TurnContract.ts"
import { truncateText } from "../Protocol/TextBounds.ts"

const MCP_DISCOVERY_RETRY_MS = 300_000
const MCP_SLOW_FAILURE_MS = 5000

export const McpTurnAdmission = Schema.Struct({
	turn: Schema.Finite,
	admittedAt: Schema.Finite,
	...McpTurn.fields,
	// Old turns did not write a format and can still refer to mcp__describe_tool.
	toolDiscovery: Schema.optionalKey(Schema.Literal(2)),
})
const broughtJson = Schema.fromJsonString(McpTurnAdmission)
const encodeBrought = Schema.encodeSync(broughtJson)
const decodeBrought = Schema.decodeOption(broughtJson)
const catalogKey = (server: string) => `mcp-catalog:${server}`
export const McpCatalogEntry = Schema.Struct({
	binding: McpServerBinding,
	turn: Schema.Finite,
	checkedAt: Schema.Finite,
	generation: Schema.optionalKey(Schema.NullOr(Schema.String)),
	catalog: Schema.Union([
		Schema.Struct({ status: Schema.Literal("listed"), tools: McpToolDescriptors }),
		Schema.Struct({
			status: Schema.Literal("unavailable"),
			reason: Schema.String,
			error_type: McpServerErrorType,
			retryAt: Schema.NullOr(Schema.Finite),
		}),
	]),
})
const MCP_ERRORS_KEY = "mcp-errors"
export const McpTurnErrors = Schema.Struct({ turn: Schema.Finite, errors: McpServerErrors })
const turnErrorsJson = Schema.fromJsonString(McpTurnErrors)
const encodeTurnErrors = Schema.encodeSync(turnErrorsJson)
const decodeTurnErrors = Schema.decodeOption(turnErrorsJson)
const catalogJson = Schema.fromJsonString(McpCatalogEntry)
const encodeCatalog = Schema.encodeSync(catalogJson)
const decodeCatalog = Schema.decodeOption(catalogJson)
const sameBinding = (a: McpServerBinding, b: McpServerBinding) =>
	a.name === b.name &&
	a.url === b.url &&
	a.vault_id === b.vault_id &&
	a.credential_id === b.credential_id

export interface SessionKv {
	readonly get: (key: string) => string | undefined
	readonly put: (key: string, value: string) => void
}

const INTERRUPTED: McpFailure = {
	ok: false,
	kind: "connection",
	message: "The turn was interrupted before this call finished.",
	interrupted: true,
}

export interface SessionVaults {
	readonly authorization?: (
		vaultId: string,
		credentialId: string,
		signal: AbortSignal | undefined,
	) => Promise<string | null>
	readonly list: (
		vaultId: string,
		credentialId: string,
		url: string,
		limit: number,
		signal: AbortSignal | undefined,
		expectedAuthorization?: string,
	) => Promise<McpListOutcome>
	readonly call: (
		vaultId: string,
		credentialId: string,
		url: string,
		tool: McpToolDescriptor,
		args: Schema.JsonObject,
		signal: AbortSignal | undefined,
		expectedAuthorization?: string,
	) => Promise<McpCallOutcome>
	readonly api: (
		vaultId: string,
		credentialId: string,
		request: ApiRequest,
		signal: AbortSignal | undefined,
		expectedAuthorization?: string,
	) => Promise<ApiAnswer | McpFailure>
}

/**
 * Keep the authorization identity across automatic token refresh. Change it
 * after replacement or reconnect, and validate the supplied identity at dispatch.
 */
export interface VaultMcpRemote {
	readonly toolAuthorization?: (credentialId: string) => Promise<string | null>
	readonly mcpList: (
		credentialId: string,
		sessionKey: string,
		url: string,
		limit: number,
		callId: string,
		expectedAuthorization?: string,
	) => Promise<Schema.Json>
	readonly mcpCall: (
		credentialId: string,
		sessionKey: string,
		url: string,
		tool: McpToolDescriptor,
		args: Schema.JsonObject,
		callId: string,
		expectedAuthorization?: string,
	) => Promise<Schema.Json>
	readonly mcpCancel: (callId: string) => Promise<void>
	readonly apiCall: (
		credentialId: string,
		request: ApiRequest,
		callId: string,
		expectedAuthorization?: string,
		responseLimit?: number,
	) => Promise<Schema.Json>
}

const authorizationArgs = (generation?: string): [] | [string] =>
	generation === undefined ? [] : [generation]
const decodeList = Schema.decodeUnknownOption(McpListOutcome)
const decodeCall = Schema.decodeUnknownOption(McpCallOutcome)
const decodeAnswer = Schema.decodeUnknownOption(ApiAnswer)
const unreadable = (): McpFailure => ({
	ok: false,
	kind: "connection",
	message: "The MCP server's answer could not be returned.",
})
const unreached = (): McpFailure => ({
	ok: false,
	kind: "connection",
	message: "The MCP server's connection could not be reached.",
})

export const vaultsOver = (
	remote: (vaultId: string) => VaultMcpRemote,
	sessionKey: string,
	authorize: (
		vaultId: string,
		credentialId: string,
		signal: AbortSignal | undefined,
	) => Promise<"held" | "empty" | "ended">,
): SessionVaults => {
	const asked = async <A>(
		vaultId: string,
		credentialId: string,
		callerSignal: AbortSignal | undefined,
		decode: (answer: Schema.Json) => Option.Option<A>,
		ask: (vault: VaultMcpRemote, callId: string) => Promise<Schema.Json>,
		options:
			| { readonly type: "list" | "call" }
			| { readonly type: "api"; readonly responseFailure: McpFailure },
	): Promise<A | McpFailure> => {
		const mcpToolCall = options.type === "call"
		const responseFailure = options.type === "api" ? options.responseFailure : undefined
		let cancel: (() => void) | undefined
		// A lost Vault receipt cannot rule out dispatch once the relay was called.
		const afterRelay = (failure: McpFailure): McpFailure =>
			mcpToolCall && cancel !== undefined ? unconfirmedMcp(failure) : failure
		const request = async (signal: AbortSignal | undefined): Promise<A | McpFailure> => {
			const { promise: gaveUp, resolve } = Promise.withResolvers<McpFailure>()
			const giveUp = () => {
				cancel?.()
				resolve(afterRelay(INTERRUPTED))
			}
			const perform = async (): Promise<A | McpFailure> => {
				const access = await authorize(vaultId, credentialId, signal)
				if (signal?.aborted === true) {
					return INTERRUPTED
				}
				if (access !== "held") {
					return {
						ok: false,
						kind: "authentication",
						message: access === "empty" ? MCP_CREDENTIAL_EMPTY : MCP_CREDENTIAL_ENDED,
						...(options.type === "list" && access === "ended" ? { credentialEnded: true } : {}),
					}
				}
				const vault = remote(vaultId)
				const callId = crypto.randomUUID()
				cancel = () => {
					vault.mcpCancel(callId).catch(() => undefined)
				}
				return Option.getOrElse(
					decode(await ask(vault, callId)),
					() => responseFailure ?? afterRelay(unreadable()),
				)
			}
			if (signal?.aborted === true) {
				return INTERRUPTED
			}
			signal?.addEventListener("abort", giveUp, { once: true })
			try {
				return await Promise.race([
					perform().catch(
						() => responseFailure ?? afterRelay(mcpToolCall ? unreadable() : unreached()),
					),
					gaveUp,
				])
			} finally {
				signal?.removeEventListener("abort", giveUp)
			}
		}
		return mcpToolCall
			? withMcpDeadline(request, callerSignal, MCP_RELAY_TIMEOUT_MS, () =>
					afterRelay(mcpTimedOut(MCP_CALL_TIMEOUT_MS)),
				)
			: request(callerSignal)
	}
	return {
		authorization: async (vaultId, credentialId, signal) => {
			try {
				if (signal?.aborted) {
					return null
				}
				const vault = remote(vaultId)
				if (
					vault.toolAuthorization === undefined ||
					(await authorize(vaultId, credentialId, signal)) !== "held" ||
					signal?.aborted
				) {
					return null
				}
				return await vault.toolAuthorization(credentialId)
			} catch {
				return null
			}
		},
		list: (vaultId, credentialId, url, limit, signal, expectedAuthorization) =>
			asked(
				vaultId,
				credentialId,
				signal,
				decodeList,
				(vault, callId) =>
					vault.mcpList(
						credentialId,
						sessionKey,
						url,
						limit,
						callId,
						...authorizationArgs(expectedAuthorization),
					),
				{ type: "list" },
			),
		call: (vaultId, credentialId, url, tool, args, signal, expectedAuthorization) =>
			asked(
				vaultId,
				credentialId,
				signal,
				decodeCall,
				(vault, callId) =>
					vault.mcpCall(
						credentialId,
						sessionKey,
						url,
						tool,
						args,
						callId,
						...authorizationArgs(expectedAuthorization),
					),
				{ type: "call" },
			),
		api: (vaultId, credentialId, request, signal, expectedAuthorization) =>
			asked(
				vaultId,
				credentialId,
				signal,
				decodeAnswer,
				(vault, callId) =>
					vault.apiCall(credentialId, request, callId, ...authorizationArgs(expectedAuthorization)),
				{
					type: "api",
					responseFailure: {
						...uncertainApiAnswer(request.method, "The API response could not be read."),
						kind: "connection",
					},
				},
			),
	}
}

export const makeSessionMcp = (options: {
	readonly kv: SessionKv
	readonly vaults: SessionVaults
	readonly admittedTurn: () => number
	readonly agentTools: () => ReadonlyArray<AgentTool>
	readonly fetch?: typeof fetch
	readonly now?: () => number
	readonly listTimeoutMs?: number
}) => {
	const { kv, now = Date.now } = options
	const pending = new Map<
		string,
		{
			readonly request: Promise<void>
			readonly admission: string
			readonly signal: AbortSignal | undefined
		}
	>()

	const brought = (): typeof McpTurnAdmission.Type | undefined =>
		Option.getOrUndefined(Option.flatMap(Option.fromNullishOr(kv.get(MCP_TURN_KEY)), decodeBrought))
	const current = (): McpTurn => brought() ?? { servers: [], networking: null }

	const refusal = (
		binding: McpServerBinding,
		turn: number,
		signal: AbortSignal | undefined,
	): string | undefined => {
		const selected = current()
		if (
			options.admittedTurn() !== turn ||
			!selected.servers.some((server) => sameBinding(server, binding))
		) {
			return "This turn is no longer the session's current one, so the request was not sent."
		}
		const { host } = new URL(binding.url)
		if (!mcpHostAllowed(selected.networking, host)) {
			return `The environment's network rules do not allow MCP server "${binding.name}" (${host}). Check the Environment's allowed hosts before trying again.`
		}
		return signal?.aborted === true
			? "The turn was interrupted before this request was sent."
			: undefined
	}

	let local: McpCaller | undefined
	const loaded = async (): Promise<McpCaller> => {
		const { makeMcpCaller } = await import("./PiMcpCaller.ts")
		local ??= makeMcpCaller({
			capacity: MAX_MCP_SERVERS,
			...(options.fetch === undefined ? {} : { fetch: options.fetch }),
		})
		return local
	}
	const peerOf = (binding: McpServerBinding): McpPeer => ({
		url: binding.url,
		exit: (_url, scope) => {
			const refused = refusal(binding, scope.turn, scope.signal)
			return refused === undefined ? NO_CREDENTIAL : { refused, kind: "connection" }
		},
	})

	const apiOf = (binding: McpServerBinding): OpenApiToolset | undefined =>
		openApiToolsets(options.agentTools()).find(
			(toolset) => toolset.name === binding.name && toolset.base_url === binding.url,
		)

	const catalogOf = (binding: McpServerBinding): typeof McpCatalogEntry.Type | undefined => {
		const text = kv.get(catalogKey(binding.name))
		if (text === undefined) {
			return undefined
		}
		const saved = Option.getOrUndefined(decodeCatalog(text))
		return saved !== undefined && sameBinding(binding, saved.binding) ? saved : undefined
	}

	const turnErrors = (turn: number): ReadonlyArray<McpServerError> => {
		const text = kv.get(MCP_ERRORS_KEY)
		const saved = text === undefined ? undefined : Option.getOrUndefined(decodeTurnErrors(text))
		return saved?.turn === turn ? saved.errors : []
	}

	const listed = async (
		binding: McpServerBinding,
		turn: number,
		signal: AbortSignal | undefined,
		generation: string | undefined,
	): Promise<McpListOutcome> => {
		if (binding.credential_id === null) {
			const scope = mcpCallScope(turn, MAX_TOOL_LIST_BYTES, signal)
			return (await loaded()).list(binding.name, peerOf(binding), scope)
		}
		const { vault_id, credential_id, url } = binding
		return vault_id === null
			? { ok: false, kind: "authentication", message: MCP_CREDENTIAL_ENDED }
			: withMcpDeadline(
					(deadline) =>
						options.vaults.list(
							vault_id,
							credential_id,
							url,
							MAX_TOOL_LIST_BYTES,
							deadline,
							...authorizationArgs(generation),
						),
					signal,
					options.listTimeoutMs,
				)
	}

	const list = async (
		binding: McpServerBinding,
		turn: number,
		admission: string,
		signal: AbortSignal | undefined,
	): Promise<void> => {
		const refused = refusal(binding, turn, signal)
		const started = now()
		const { vault_id, credential_id } = binding
		const authorization = options.vaults.authorization
		const generation =
			refused === undefined &&
			vault_id !== null &&
			credential_id !== null &&
			authorization !== undefined
				? await withMcpDeadline(
						(deadline) => authorization(vault_id, credential_id, deadline),
						signal,
					)
				: null
		const active = () =>
			!signal?.aborted && options.admittedTurn() === turn && kv.get(MCP_TURN_KEY) === admission
		if (!active()) {
			return
		}
		const currentGeneration = typeof generation === "string" ? generation : undefined
		const cached = catalogOf(binding)
		const fresh =
			refused === undefined &&
			cached?.catalog.status === "listed" &&
			started < cached.checkedAt + MCP_DISCOVERY_RETRY_MS
		if (fresh && currentGeneration !== undefined && cached.generation === currentGeneration) {
			kv.put(catalogKey(binding.name), encodeCatalog({ ...cached, turn }))
			return
		}
		const outcome: McpListOutcome =
			refused !== undefined
				? { ok: false as const, kind: "connection" as const, message: refused }
				: apiOf(binding) === undefined
					? await listed(binding, turn, signal, currentGeneration)
					: { ok: true as const, tools: [] }
		if (!active()) {
			return
		}
		// Retain names within the original catalog lifetime so the Vault can explain a known refusal.
		if (
			fresh &&
			currentGeneration === undefined &&
			!outcome.ok &&
			outcome.credentialEnded === true
		) {
			kv.put(catalogKey(binding.name), encodeCatalog({ ...cached, turn }))
			return
		}
		const kept = cacheableTools(outcome)
		const finished = now()
		const slow = refused === undefined && finished - started >= MCP_SLOW_FAILURE_MS
		const catalog: (typeof McpCatalogEntry.Type)["catalog"] =
			"tools" in kept
				? { status: "listed", tools: kept.tools }
				: {
						status: "unavailable",
						reason: kept.unavailable,
						error_type: kept.error_type,
						retryAt: kept.retry ? finished + (slow ? MCP_DISCOVERY_RETRY_MS : 0) : null,
					}
		kv.put(
			catalogKey(binding.name),
			encodeCatalog({
				binding,
				turn,
				checkedAt: finished,
				catalog,
				...(credential_id === null ? {} : { generation: currentGeneration ?? null }),
			}),
		)
		if (!("tools" in kept)) {
			const recorded = turnErrors(turn)
			kv.put(
				MCP_ERRORS_KEY,
				encodeTurnErrors({
					turn,
					errors: [
						...recorded,
						{
							mcp_server_name: binding.name,
							type: kept.error_type,
							message: truncateText(kept.message, MAX_MCP_ERROR_MESSAGE_LENGTH),
							attempt: finished,
						},
					],
				}),
			)
		}
	}

	const listOnce = async (
		binding: McpServerBinding,
		turn: typeof McpTurnAdmission.Type,
		admission: string,
		signal?: AbortSignal,
	): Promise<void> => {
		if (
			signal?.aborted === true ||
			options.admittedTurn() !== turn.turn ||
			kv.get(MCP_TURN_KEY) !== admission ||
			!needsListing(binding, turn)
		) {
			return
		}
		const previous = pending.get(binding.name)
		if (previous?.admission === admission && !previous.signal?.aborted) {
			const interrupted = Promise.withResolvers<void>()
			const leave = () => interrupted.resolve()
			signal?.addEventListener("abort", leave, { once: true })
			try {
				await Promise.race([previous.request, interrupted.promise])
			} finally {
				signal?.removeEventListener("abort", leave)
			}
			if (previous.signal?.aborted && !signal?.aborted) {
				await listOnce(binding, turn, admission, signal)
			}
			return
		}
		const request = list(binding, turn.turn, admission, signal)
		pending.set(binding.name, { request, admission, signal })
		try {
			await request
		} finally {
			if (pending.get(binding.name)?.request === request) {
				pending.delete(binding.name)
			}
		}
	}

	const needsListing = (binding: McpServerBinding, turn: typeof McpTurnAdmission.Type): boolean => {
		if (apiOf(binding) !== undefined && binding.credential_id === null) {
			return false
		}
		const entry = catalogOf(binding)
		if (entry === undefined) {
			return true
		}
		if (entry.turn === turn.turn) {
			return false
		}
		if (
			binding.credential_id !== null &&
			entry.catalog.status === "listed" &&
			entry.generation !== null
		) {
			return true
		}
		const retryAt = entry.catalog.status === "unavailable" ? entry.catalog.retryAt : null
		return turn.admittedAt >= (retryAt ?? entry.checkedAt + MCP_DISCOVERY_RETRY_MS)
	}

	const authorizationOf = (binding: McpServerBinding): ToolAuthorization | null | undefined => {
		const { vault_id, credential_id, url } = binding
		if (credential_id === null) {
			return undefined
		}
		const generation = catalogOf(binding)?.generation
		return vault_id === null || typeof generation !== "string"
			? null
			: { vaultId: vault_id, credentialId: credential_id, url, generation }
	}

	const servers = (): ReadonlyArray<McpServerEntry> =>
		current().servers.map((binding) => {
			const api = apiOf(binding)
			const authorization = authorizationOf(binding)
			return {
				binding,
				...(authorization === undefined ? {} : { authorization }),
				kind: api === undefined ? "MCP server" : "HTTP API",
				tools:
					api !== undefined
						? {
								status: "listed" as const,
								tools: api.operations.map((operation) => ({
									name: operation.name,
									description: operation.description,
									inputSchema: operation.input_schema,
									...(operation.output_schema === undefined
										? {}
										: { outputSchema: operation.output_schema }),
								})),
							}
						: (catalogOf(binding)?.catalog ?? {
								status: "unavailable" as const,
								reason: "it has not been reached yet",
							}),
			}
		})

	const discoverCatalog = () => {
		const declared = options.agentTools()
		const discovered = servers()
		const scriptCatalog = withinCatalog(discovered, declared)
		const original = mcpRegistry(scriptCatalog, declared)
		// A parked turn can already refer to the model aliases from the script-sized catalog.
		const registry = scriptCatalog.every((entry, index) => entry === discovered[index])
			? original
			: mcpRegistry(
					discovered,
					declared,
					Array.from(original.byName.values(), ({ names }) => names),
				)
		return {
			discovered,
			registry,
			scriptSources: new Set(
				scriptCatalog.flatMap(({ binding, tools }) =>
					tools.status === "listed" ? [binding.name] : [],
				),
			),
		}
	}
	let registry: McpRegistry = discoverCatalog().registry

	const send = options.fetch ?? fetch

	const callApi = async (
		toolset: OpenApiToolset,
		binding: McpServerBinding,
		tool: McpToolDescriptor,
		args: Schema.JsonObject,
		signal: AbortSignal | undefined,
		generation: string | undefined,
	): Promise<McpCallOutcome> => {
		const operation = toolset.operations.find((declared) => declared.name === tool.name)
		if (operation === undefined) {
			return {
				ok: false,
				kind: "connection",
				message: `${tool.name} is not an operation of ${toolset.name}.`,
			}
		}
		const built = Effect.runSync(Effect.result(buildRequest(operation, args, toolset.base_url)))
		if (Result.isFailure(built)) {
			return { ok: false, kind: "connection", message: built.failure.message }
		}
		const request: ApiRequest = {
			...built.success,
			headers: built.success.headers.map(([name, value]) => [name, value] as const),
		}
		const { vault_id, credential_id } = binding
		const timedOut = uncertainApiAnswer(
			request.method,
			`The API did not answer within ${API_CALL_TIMEOUT_MS / 1000} seconds.`,
		)
		const answer =
			credential_id === null
				? await withMcpDeadline(
						(deadline) => fetchAnswer(send, request, deadline),
						signal,
						API_CALL_TIMEOUT_MS,
						() => timedOut,
					)
				: vault_id === null
					? { ok: false as const, kind: "authentication" as const, message: MCP_CREDENTIAL_ENDED }
					: await withMcpDeadline(
							(deadline) =>
								options.vaults.api(
									vault_id,
									credential_id,
									request,
									deadline,
									...authorizationArgs(generation),
								),
							signal,
							API_CALL_TIMEOUT_MS,
							() => timedOut,
						)
		return answer.ok
			? outcomeOf(operation, answer)
			: { ok: false, kind: "kind" in answer ? answer.kind : "connection", message: answer.message }
	}

	const dispatch: McpDispatch = async (binding, tool, args, signal, authorization) => {
		const turn = options.admittedTurn()
		const refused = refusal(binding, turn, signal)
		if (refused !== undefined) {
			return { ok: false, kind: "connection", message: refused }
		}
		if (
			authorization === null ||
			(authorization !== undefined &&
				(authorization.vaultId !== binding.vault_id ||
					authorization.credentialId !== binding.credential_id ||
					authorization.url !== binding.url))
		) {
			return { ok: false, kind: "authentication", message: APPROVAL_AUTHORIZATION_CHANGED }
		}
		const generation = authorization?.generation
		const toolset = apiOf(binding)
		if (toolset !== undefined) {
			return callApi(toolset, binding, tool, args, signal, generation)
		}
		if (binding.credential_id === null) {
			const scope = mcpCallScope(turn, MAX_MCP_RESPONSE_BYTES, signal)
			return (await loaded()).call(binding.name, peerOf(binding), scope, tool, args)
		}
		const { vault_id, credential_id, url } = binding
		return vault_id === null
			? { ok: false, kind: "authentication", message: MCP_CREDENTIAL_ENDED }
			: options.vaults.call(
					vault_id,
					credential_id,
					url,
					tool,
					args,
					signal,
					...authorizationArgs(generation),
				)
	}

	const legacyDiscovery = (turn: number): boolean => {
		const admission = brought()
		return (
			admission?.turn === turn &&
			admission.toolDiscovery === undefined &&
			admission.servers.length > 0 &&
			options.admittedTurn() === turn
		)
	}

	const legacyAuthority = async (
		turn: number,
		binding: McpServerBinding,
		authorization: ToolAuthorization | null | undefined,
		signal: AbortSignal | undefined,
	): Promise<boolean> => {
		const admitted = () => legacyDiscovery(turn) && refusal(binding, turn, signal) === undefined
		if (!admitted()) {
			return false
		}
		const { vault_id, credential_id } = binding
		if (credential_id === null) {
			return true
		}
		const authorize = options.vaults.authorization
		if (vault_id === null || authorize === undefined || authorization == null) {
			return false
		}
		const generation = await withMcpDeadline(
			(deadline) => authorize(vault_id, credential_id, deadline),
			signal,
		)
		return generation === authorization.generation && admitted()
	}

	const describeLegacyTool = async (
		turn: number,
		name: string,
		{ binding, tool, authorization }: McpRegistered,
		signal: AbortSignal | undefined,
	): Promise<Schema.JsonObject | undefined> => {
		if (
			schemaFault(tool.inputSchema) !== null ||
			!(await legacyAuthority(turn, binding, authorization, signal)) ||
			mcpPermission(options.agentTools(), binding.name, tool) === null
		) {
			return undefined
		}
		return {
			name,
			input_schema: tool.inputSchema,
			...(tool.outputSchema !== undefined && schemaFault(tool.outputSchema) === null
				? { output_schema: tool.outputSchema }
				: {}),
		}
	}
	const refresh = () => {
		const catalog = discoverCatalog()
		registry = catalog.registry
		return catalog
	}
	const connectionsOf = (
		kept: ReadonlyArray<McpServerEntry>,
	): ReadonlyArray<ConnectorDiscovery> => {
		const available = new Set(Array.from(registry.byName.values(), ({ binding }) => binding.name))
		return kept.map(({ binding, tools }) =>
			tools.status === "unavailable"
				? {
						name: binding.name,
						status: "unavailable",
						reason: tools.reason,
						...(tools.error_type === undefined ? {} : { error_type: tools.error_type }),
					}
				: { name: binding.name, status: available.has(binding.name) ? "listed" : "empty" },
		)
	}
	const managedCatalog = () => {
		const { discovered, scriptSources } = refresh()
		const httpServers = new Set(
			discovered.filter(({ kind }) => kind === "HTTP API").map(({ binding }) => binding.name),
		)
		const tools = Array.from(
			registry.byName,
			([name, { binding, tool, names, permission, permissionSource, authorization }]) => ({
				name,
				server: binding.name,
				publicName: names.public,
				permission,
				...(authorization === undefined ? {} : { authorization }),
				...mcpToolDeclaration(tool),
				permissionSource,
				...toolDisplay(tool),
				...(scriptSources.has(binding.name) ? {} : { scriptDiscoverable: false as const }),
				...(httpServers.has(binding.name) ? { structuredOutputOptional: true as const } : {}),
				execute: (
					args: Schema.JsonObject,
					signal: AbortSignal,
					approved?: ToolAuthorization | null,
				) => dispatch(binding, tool, args, signal, approved),
			}),
		)
		return { tools, connections: connectionsOf(discovered) }
	}
	const legacySearchableServers = async (turn: number, signal?: AbortSignal) => {
		const allowed = await Promise.all(
			current().servers.map(async (binding) =>
				(await legacyAuthority(turn, binding, authorizationOf(binding), signal))
					? binding.name
					: undefined,
			),
		)
		return new Set(allowed.filter((name) => name !== undefined))
	}
	const searchLegacyTool = async (turn: number, args: unknown, signal?: AbortSignal) => {
		const { tools, connections } = managedCatalog()
		const allowed = await legacySearchableServers(turn, signal)
		const page = await legacySearchPage(savedSearchCatalog(tools, connections, allowed), args)
		signal?.throwIfAborted()
		return legacyDiscovery(turn) ? page : undefined
	}
	const savedCatalogProjection =
		(turn: number): SavedConnectorResultProjection =>
		(message, call, signal) =>
			projectSavedConnectorResult(message, call, async (submitted, discovery) => {
				signal?.throwIfAborted()
				if (!legacyDiscovery(turn)) return undefined
				try {
					if (discovery === "search") {
						return (await searchLegacyTool(turn, submitted.arguments, signal))?.text
					}
					const name = legacyDescriptionName(submitted.arguments)
					const tool = name === undefined ? undefined : registry.byName.get(name)
					const definition =
						name === undefined || tool === undefined
							? undefined
							: await describeLegacyTool(turn, name, tool, signal)
					return definition === undefined ? undefined : legacyDescriptionText(definition)
				} catch {
					signal?.throwIfAborted()
					return undefined
				}
			})

	return {
		managedTools: () => managedCatalog().tools,
		managedCatalog,
		mcpErrors: turnErrors,
		legacyDiscovery,
		legacySearchableServers,
		savedCatalogProjection,
		legacyDescribe: (turn: number, name: string, signal: AbortSignal) => {
			const registered = registry.byName.get(name)
			return registered === undefined
				? Promise.resolve(undefined)
				: describeLegacyTool(turn, name, registered, signal)
		},
		extensions: (workspace?: McpResultWorkspace): ReadonlyArray<Extension> => {
			const { discovered, scriptSources } = refresh()
			const extensions = discovered.map(({ binding, tools, kind }) =>
				mcpExtension(
					binding,
					tools,
					registry,
					dispatch,
					kind,
					workspace,
					scriptSources.has(binding.name),
				),
			)
			const turn = options.admittedTurn()
			if (discovered.length > 0 && legacyDiscovery(turn)) {
				extensions.push(
					legacyMcpDiscovery(
						registry.byName,
						(args, signal) => searchLegacyTool(turn, args, signal),
						(name, tool, signal) => describeLegacyTool(turn, name, tool, signal),
						savedCatalogProjection(turn),
					),
				)
			}
			return extensions
		},
		toolOf: (name: string) => registry.toolOf(name),
		publish: (turn: number, mcp: McpTurn): boolean => {
			const kept = brought()
			if (kept !== undefined && kept.turn > turn) {
				return false
			}
			const admittedAt = kept?.turn === turn ? kept.admittedAt : now()
			const toolDiscovery = kept?.turn === turn ? kept.toolDiscovery : 2
			const text = encodeBrought({
				...mcp,
				turn,
				admittedAt,
				...(toolDiscovery === undefined ? {} : { toolDiscovery }),
			})
			if (kv.get(MCP_TURN_KEY) !== text) {
				kv.put(MCP_TURN_KEY, text)
			}
			return true
		},
		undiscovered: (): boolean => {
			const kept = brought()
			return kept?.servers.some((binding) => needsListing(binding, kept)) ?? false
		},
		discover: async (turn: number, signal?: AbortSignal): Promise<void> => {
			const kept = brought()
			if (kept === undefined || kept.turn !== turn) {
				return
			}
			const admission = encodeBrought(kept)
			await Promise.all(kept.servers.map((binding) => listOnce(binding, kept, admission, signal)))
		},
	}
}

export type SessionMcp = ReturnType<typeof makeSessionMcp>

export const durableSessionMcp =
	(
		storage: WorkerObjectState["storage"],
		vault: Parameters<typeof vaultsOver>[0],
		authorize: Parameters<typeof vaultsOver>[2],
	) =>
	async (
		session: string,
		admittedTurn: () => number,
		agentTools: () => ReadonlyArray<AgentTool>,
	): Promise<SessionMcp> =>
		makeSessionMcp({
			kv: {
				get: (key) => storage.kv.get<string>(key),
				put: (key, value) => {
					storage.kv.put(key, value)
				},
			},
			vaults: vaultsOver(vault, session, authorize),
			admittedTurn,
			agentTools,
		})
