import type * as Schema from "effect/Schema"
import type { ConnectorDiscovery } from "../Harness/ConnectorCall.ts"
import type { HarnessTurnRequest } from "../Harness/TurnContract.ts"
import type { WorkspaceToolCall, WorkspaceToolResult } from "../Workspace/Tools.ts"
import {
	LEGACY_DESCRIPTION_UNAVAILABLE,
	LEGACY_DISCLOSURE_UNAVAILABLE,
	legacyConnectorDeclarations,
	legacyConnectorName,
	legacyDescriptionName,
	legacyDescriptionText,
	legacySearchPage,
	savedSearchCatalog,
} from "./Catalog.ts"
import type { LegacyConnectorDiscovery, SavedConnectorDiscovery } from "./Catalog.ts"

const toolError = (text: string) => ({
	content: [{ type: "text" as const, text }],
	isError: true,
})

export type ProjectLegacyDiscovery = (
	request: HarnessTurnRequest,
	call: WorkspaceToolCall & { readonly arguments: Schema.JsonObject },
	discovery: SavedConnectorDiscovery,
	signal: AbortSignal,
) => Promise<WorkspaceToolResult | undefined>

interface LegacyManagedSession {
	readonly legacyDiscovery?: (turn: number) => boolean
	readonly legacySearchableServers?: (
		turn: number,
		signal: AbortSignal,
	) => Promise<ReadonlySet<string>>
	readonly legacyDescribe?: (
		turn: number,
		name: string,
		signal: AbortSignal,
	) => Promise<Schema.JsonObject | undefined>
}

interface LegacyRegistrationCatalog {
	readonly tools: ReadonlyMap<
		string,
		{
			readonly declaration: {
				readonly name: string
				readonly title?: string
				readonly description?: string
			}
			readonly policy: { readonly server: string }
		}
	>
	readonly connections: ReadonlyArray<ConnectorDiscovery>
}

const legacyResult = async (
	session: LegacyManagedSession,
	catalog: LegacyRegistrationCatalog,
	turn: number,
	kind: LegacyConnectorDiscovery,
	args: Schema.JsonObject,
	signal: AbortSignal,
): Promise<WorkspaceToolResult> => {
	if (kind === "describe") {
		const name = legacyDescriptionName(args)
		const connector = name === undefined ? undefined : catalog.tools.get(name)
		const definition =
			name === undefined || connector === undefined || connector.policy.server === ""
				? undefined
				: await session.legacyDescribe?.(turn, name, signal)
		const text = definition === undefined ? undefined : legacyDescriptionText(definition)
		return text === undefined
			? toolError(LEGACY_DESCRIPTION_UNAVAILABLE)
			: { content: [{ type: "text", text }], isError: false }
	}
	const allowed = await session.legacySearchableServers?.(turn, signal)
	if (allowed === undefined || !session.legacyDiscovery?.(turn)) {
		return toolError("The connector catalog is unavailable.")
	}
	const tools = Array.from(catalog.tools.values(), ({ declaration, policy }) => ({
		...declaration,
		server: policy.server,
	}))
	const page = await legacySearchPage(savedSearchCatalog(tools, catalog.connections, allowed), args)
	signal.throwIfAborted()
	if (!session.legacyDiscovery?.(turn)) {
		return toolError("The connector catalog is unavailable.")
	}
	return page === undefined
		? toolError("Provide a nonempty tool search query and valid page options.")
		: { content: [{ type: "text", text: page.text }], isError: false }
}

export const createManagedLegacyDiscovery = (options: {
	readonly workspaceNames: ReadonlySet<string>
	readonly isOrdinaryDiscoveryResult: (
		request: HarnessTurnRequest,
		call: WorkspaceToolCall,
	) => boolean
	readonly catalog: (
		request: HarnessTurnRequest,
		signal?: AbortSignal,
	) => Promise<LegacyRegistrationCatalog>
	readonly getSession: () => LegacyManagedSession | undefined
}) => {
	const projectLegacyDiscovery: ProjectLegacyDiscovery = async (request, call, legacy, signal) => {
		signal.throwIfAborted()
		if (request.repliesOnly) {
			return toolError(LEGACY_DISCLOSURE_UNAVAILABLE)
		}
		try {
			const registered = await options.catalog(request, signal)
			if (
				legacy === "ambiguous" ||
				options.workspaceNames.has(call.name) ||
				registered.tools.has(call.name)
			) {
				return options.isOrdinaryDiscoveryResult(request, call)
					? undefined
					: toolError(LEGACY_DISCLOSURE_UNAVAILABLE)
			}
			const session = options.getSession()
			if (session?.legacyDiscovery?.(request.turn)) {
				return await legacyResult(session, registered, request.turn, legacy, call.arguments, signal)
			}
		} catch {
			signal.throwIfAborted()
		}
		return toolError(LEGACY_DISCLOSURE_UNAVAILABLE)
	}

	const fallbackTarget = (
		request: HarnessTurnRequest,
		call: WorkspaceToolCall & { readonly legacyDiscovery?: LegacyConnectorDiscovery },
		registered: LegacyRegistrationCatalog,
	) => {
		const legacy = call.legacyDiscovery
		const session = options.getSession()
		if (legacy === undefined || !session?.legacyDiscovery?.(request.turn)) {
			return undefined
		}
		return {
			name: call.name,
			server: "",
			awaits: null,
			execute: (args: Schema.JsonObject, active: AbortSignal) =>
				legacyResult(session, registered, request.turn, legacy, args, active),
		}
	}

	return { projectLegacyDiscovery, fallbackTarget }
}

export const legacyDiscoveryForStepCall = (
	tools: ReadonlyArray<{
		readonly name: string
		readonly description: string
		readonly parameters: unknown
	}>,
	name: string,
): LegacyConnectorDiscovery | undefined => {
	const saved = legacyConnectorDeclarations(tools).get(name)
	return saved === "ambiguous" ? undefined : saved
}

export const projectLegacyStep = async <
	Step extends {
		readonly tools: ReadonlyArray<{
			readonly name: string
			readonly description: string
			readonly parameters: unknown
		}>
		readonly tool_results: ReadonlyArray<Wire>
	},
	Wire extends {
		readonly id: string
		readonly name: string
		readonly arguments: Schema.JsonObject
		readonly text: string
		readonly is_error: boolean
	},
	Protocol,
>(
	step: Step,
	protocol: Protocol,
	turn: HarnessTurnRequest,
	project: ProjectLegacyDiscovery | undefined,
	formatResult: (
		call: {
			readonly type: "tool_call"
			readonly id: string
			readonly name: string
			readonly arguments: Schema.JsonObject
		},
		result: WorkspaceToolResult,
		truncated: true | undefined,
		protocol: Protocol,
	) => Wire,
	signal: AbortSignal,
): Promise<Step> => {
	const legacy = legacyConnectorDeclarations(step.tools)
	if (legacy.size === 0) {
		return step
	}
	const tool_results = await Promise.all(
		step.tool_results.map(async (wire) => {
			const kind = legacy.get(wire.name)
			if (kind === undefined || wire.is_error) {
				return wire
			}
			const call = {
				type: "tool_call" as const,
				id: wire.id,
				name: wire.name,
				arguments: wire.arguments,
			}
			if (project === undefined) {
				return formatResult(call, toolError(LEGACY_DISCLOSURE_UNAVAILABLE), undefined, protocol)
			}
			const current = await project(turn, call, kind, signal)
			if (
				current === undefined ||
				(!current.isError && formatResult(call, current, undefined, protocol).text === wire.text)
			) {
				return wire
			}
			return formatResult(call, toolError(LEGACY_DISCLOSURE_UNAVAILABLE), undefined, protocol)
		}),
	)
	return { ...step, tool_results }
}

export const nonLegacyToolResultIds = (
	tools: ReadonlyArray<{
		readonly name: string
		readonly description: string
		readonly parameters: unknown
	}>,
	results: ReadonlyArray<{ readonly id: string; readonly name: string }>,
): ReadonlyArray<string> => {
	const legacy = legacyConnectorDeclarations(tools)
	return results.filter(({ name }) => !legacy.has(name)).map(({ id }) => id)
}

interface LegacyActionRowView {
	readonly state: "pending" | "running" | "finished"
	readonly operation: string
	readonly providerName: string
	readonly tool: {
		readonly server: string
		readonly awaits: "confirmation" | "result" | null
		readonly workspace?: true
		readonly visibility?: "private"
	}
	readonly input: Schema.JsonObject
	readonly result?: {
		readonly content: ReadonlyArray<unknown>
		readonly isError: boolean
	}
}

const legacyActionDiscoveryOf = (
	row: Pick<LegacyActionRowView, "providerName" | "tool">,
): LegacyConnectorDiscovery | undefined =>
	row.tool.server === "" && row.tool.awaits === null && row.tool.workspace !== true
		? legacyConnectorName(row.providerName)
		: undefined

export const isLegacyActionRow = (
	row: Pick<LegacyActionRowView, "providerName" | "tool">,
): boolean => legacyActionDiscoveryOf(row) !== undefined

export const legacyDisclosureUnavailableError = () => toolError(LEGACY_DISCLOSURE_UNAVAILABLE)

export const confirmLegacyActionEvents = async (
	request: HarnessTurnRequest,
	admittedTaskIds: ReadonlyArray<number>,
	toolUseIdOf: (turn: number, taskId: number) => string,
	readAction: (id: string) => LegacyActionRowView | undefined,
	reported: ReadonlySet<string>,
	project: ProjectLegacyDiscovery | undefined,
	signal: AbortSignal,
): Promise<ReadonlySet<string>> => {
	const confirmed = new Set<string>()
	if (project === undefined) {
		return confirmed
	}
	for (const taskId of admittedTaskIds) {
		const id = toolUseIdOf(request.turn, taskId)
		const row = reported.has(id) ? undefined : readAction(id)
		if (
			row?.state !== "finished" ||
			row.result === undefined ||
			row.operation !== request.operationId ||
			row.result.isError ||
			row.tool.visibility === "private"
		) {
			continue
		}
		const legacy = legacyActionDiscoveryOf(row)
		if (legacy === undefined) {
			continue
		}
		const current = await project(
			request,
			{ id, name: row.providerName, arguments: row.input },
			legacy,
			signal,
		)
		if (
			current !== undefined &&
			!current.isError &&
			JSON.stringify(current.content) === JSON.stringify(row.result.content)
		) {
			confirmed.add(id)
		}
	}
	return confirmed
}
