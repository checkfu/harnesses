import { decodeAgentTools } from "../Protocol/Connectors.ts"
import { builtinPermission } from "../Protocol/BuiltinTools.ts"
import type { AgentTool } from "../Protocol/Connectors.ts"
import { compile } from "@earendil-works/pi-schema"
import { formats } from "@earendil-works/pi-schema/formats"
import type * as Schema from "effect/Schema"
import type { ToolAuthorization } from "../Protocol/ToolAuthorization.ts"
import type { ToolDisplay } from "../Protocol/ToolEventBounds.ts"
import { mcpFailureText } from "../Pi/PiMcpTypes.ts"
import { MAX_TOOL_RESULT_TEXT_LENGTH } from "../Protocol/SessionFields.ts"
import type { McpCallOutcome } from "../Pi/PiMcpTypes.ts"
import type { HarnessTurnRequest, McpServerError, McpTurn } from "./TurnContract.ts"
import type { WorkspaceTool } from "../Workspace/Tools.ts"
import { REPLAY_SAFE_WORKSPACE_TOOLS } from "../Workspace/PiWorkspace.ts"
import type { HarnessWorkspace } from "../Workspace/Host.ts"
import type { ToolResultFile } from "../Workspace/ToolResultFiles.ts"
import type { ConnectorCatalog, ConnectorDiscovery } from "./ConnectorCall.ts"
import type { HarnessToolDeclaration, HarnessToolHost, HarnessToolOutcome } from "./HarnessTools.ts"
import { createManagedLegacyDiscovery } from "../LegacyDiscovery/index.ts"
import { prepareMcpToolResult, publishedMcpResult } from "./McpToolResult.ts"
import { toolError } from "./ToolActions.ts"
import type { ManagedTool, ManagedToolResult, makeHarnessToolActions } from "./ToolActions.ts"

const parametersOf = (schema: {
	readonly [key: string]: Schema.Json
}): WorkspaceTool["parameters"] => ({
	...schema,
	type: "object",
})

type SaveFiles = (
	request: HarnessTurnRequest,
	files: ReadonlyArray<ToolResultFile>,
	taskId: number,
	signal: AbortSignal,
) => Promise<boolean>

const resultOf = async (
	outcome: McpCallOutcome,
	request: HarnessTurnRequest,
	taskId: number,
	signal: AbortSignal,
	save: SaveFiles,
	inlineImages: boolean,
	outputSchema: Schema.JsonObject | undefined,
): Promise<ManagedToolResult> => {
	if (!outcome.ok) {
		return {
			...toolError(mcpFailureText(outcome)),
			...(outcome.unconfirmed === true ? { unconfirmed: true as const } : {}),
		}
	}
	const result = await prepareMcpToolResult(
		outcome,
		{ turn: request.turn, taskId },
		(files) => save(request, files, taskId, signal),
		inlineImages,
		(text) => text.length <= MAX_TOOL_RESULT_TEXT_LENGTH,
	)
	return {
		...result,
		published: publishedMcpResult(outcome),
		...(outputSchema === undefined || outcome.structuredContent === undefined
			? {}
			: { structuredOutput: outcome.structuredContent }),
	}
}

interface ManagedConnector extends ToolDisplay {
	readonly name: string
	readonly publicName: string
	readonly server: string
	readonly description: string
	readonly parameters: Schema.JsonObject
	readonly outputSchema: Schema.JsonObject | undefined
	readonly structuredOutputOptional?: true
	readonly permission: "allow" | "ask"
	readonly readOnlyHint?: true
	readonly authorization?: ToolAuthorization | null
	readonly scriptDiscoverable?: false
	readonly execute: (
		args: Schema.JsonObject,
		signal: AbortSignal,
		authorization?: ToolAuthorization | null,
	) => Promise<McpCallOutcome>
}

export interface ManagedConnectorSession {
	readonly publish: (turn: number, mcp: McpTurn) => boolean
	readonly discover: (turn: number, signal?: AbortSignal) => Promise<void>
	readonly managedTools: () => ReadonlyArray<ManagedConnector>
	readonly mcpErrors: (turn: number) => ReadonlyArray<McpServerError>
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
	readonly managedCatalog?: () => {
		readonly tools: ReadonlyArray<ManagedConnector>
		readonly connections: ReadonlyArray<ConnectorDiscovery>
	}
}

interface Registration {
	readonly declaration: HarnessToolDeclaration
	readonly policy: ManagedTool
	readonly scriptDiscoverable?: false
}

interface RegistrationCatalog {
	readonly tools: ReadonlyMap<string, Registration>
	readonly connections: ReadonlyArray<ConnectorDiscovery>
}

export const makeManagedToolHost = (options: {
	readonly workspace: ReadonlyArray<WorkspaceTool>
	readonly executeWorkspace: HarnessWorkspace["call"]
	readonly actions: ReturnType<typeof makeHarnessToolActions>
	readonly createMcp: (
		turn: () => number,
		tools: () => ReadonlyArray<AgentTool>,
	) => ManagedConnectorSession | Promise<ManagedConnectorSession>
	readonly saveFiles: SaveFiles
	readonly inlineImages?: (request: HarnessTurnRequest) => boolean
}) => {
	const names = new Set(options.workspace.map(({ name }) => name))
	let admitted:
		| { readonly request: HarnessTurnRequest; readonly declared: ReadonlyArray<AgentTool> }
		| undefined
	let mcp: ManagedConnectorSession | undefined
	let current:
		| { readonly operation: string; readonly catalog: Promise<RegistrationCatalog> }
		| undefined

	const build = async (request: HarnessTurnRequest, signal?: AbortSignal) => {
		const declared = request.tools === undefined ? [] : decodeAgentTools(request.tools)
		admitted = { request, declared }
		const tools = new Map<string, Registration>()
		for (const tool of declared) {
			if (tool.type === "custom" && !names.has(tool.name)) {
				tools.set(tool.name, {
					declaration: {
						name: tool.name,
						description: tool.description,
						parameters: parametersOf(tool.input_schema),
					},
					policy: { name: tool.name, server: "", awaits: "result" },
				})
			}
		}
		if (request.mcp === undefined) {
			return { tools, connections: [] }
		}
		const loaded = (mcp ??= await options.createMcp(
			() => admitted?.request.turn ?? 0,
			() => admitted?.declared ?? [],
		))
		if (!loaded.publish(request.turn, request.mcp)) {
			throw new Error("This turn cannot publish its tool catalog.")
		}
		await loaded.discover(request.turn, signal)
		signal?.throwIfAborted()
		const discovered = loaded.managedCatalog?.()
		const enabledConnectors = new Set<string>()
		for (const tool of discovered?.tools ?? loaded.managedTools()) {
			if (names.has(tool.name) || tools.has(tool.name)) {
				continue
			}
			enabledConnectors.add(tool.server)
			const readOnlyHint =
				tool.permission === "allow" &&
				(tool.readOnlyHint === true || tool.annotations?.read_only === true)
			tools.set(tool.name, {
				...(tool.scriptDiscoverable === false ? { scriptDiscoverable: false as const } : {}),
				declaration: {
					name: tool.name,
					description: tool.description,
					parameters: parametersOf(tool.parameters),
					...(readOnlyHint ? { readOnlyHint: true } : {}),
					...(tool.permission === "allow" && tool.annotations?.destructive !== true
						? { parallel: true as const }
						: {}),
					...(tool.outputSchema === undefined
						? {}
						: {
								outputSchema: tool.outputSchema,
								...(tool.structuredOutputOptional === true
									? { structuredOutputOptional: tool.structuredOutputOptional }
									: {}),
							}),
				},
				policy: {
					name: tool.publicName,
					server: tool.server,
					awaits: tool.permission === "ask" ? "confirmation" : null,
					...(tool.title === undefined ? {} : { title: tool.title }),
					...(tool.annotations === undefined ? {} : { annotations: tool.annotations }),
					...(tool.permissionSource === undefined
						? {}
						: { permissionSource: tool.permissionSource }),
					...(tool.authorization === undefined ? {} : { authorization: tool.authorization }),
					execute: async (args, active, taskId, authorization) =>
						resultOf(
							await tool.execute(
								args,
								active,
								...(authorization === undefined ? [] : [authorization]),
							),
							request,
							taskId,
							active,
							options.saveFiles,
							options.inlineImages?.(request) === true,
							tool.outputSchema,
						),
				},
			})
		}
		const connections =
			discovered === undefined
				? Array.from(enabledConnectors, (name) => ({ name, status: "listed" as const }))
				: discovered.connections.map((connection) => ({
						...connection,
						status:
							connection.status === "listed" && !enabledConnectors.has(connection.name)
								? "empty"
								: connection.status,
					}))
		return { tools, connections }
	}

	const catalog = (request: HarnessTurnRequest, signal?: AbortSignal) => {
		if (current?.operation === request.operationId) {
			return current.catalog
		}
		const operation = request.operationId
		const loading = build(request, signal).catch((error: unknown) => {
			if (current?.operation === operation) {
				current = undefined
			}
			throw error
		})
		current = { operation, catalog: loading }
		return loading
	}

	const listWorkspace = (request: HarnessTurnRequest, includeApprovals: boolean) =>
		options.workspace.flatMap(({ parallel, ...tool }) => {
			const permission = builtinPermission(request.builtins, tool.name)
			if (permission === null || (permission === "ask" && !includeApprovals)) {
				return []
			}
			const readOnly =
				permission === "allow" &&
				(parallel === true || REPLAY_SAFE_WORKSPACE_TOOLS.has(tool.name) || tool.name === "glob")
			return [
				{
					...tool,
					...(permission === "allow" && parallel === true ? { parallel } : {}),
					...(readOnly ? { readOnlyHint: true as const } : {}),
				},
			]
		})

	const list: HarnessToolHost["list"] = async (request, signal) => [
		...listWorkspace(request, true),
		...Array.from(
			(await catalog(request, signal)).tools.values(),
			({ declaration }) => declaration,
		),
	]
	const listAutomaticallyAllowed: HarnessToolHost["list"] = async (request, signal) => [
		...listWorkspace(request, false),
		...Array.from((await catalog(request, signal)).tools.values())
			.filter(
				({ policy, scriptDiscoverable }) => policy.awaits === null && scriptDiscoverable !== false,
			)
			.map(({ declaration }) => declaration),
	]
	const connectorCatalog = async (
		request: HarnessTurnRequest,
		signal?: AbortSignal,
	): Promise<ConnectorCatalog> => {
		const { tools, connections } = await catalog(request, signal)
		const connectors = Array.from(tools.values()).filter(({ policy }) => policy.server !== "")
		return {
			tools: connectors.map(({ declaration }) => declaration),
			connections,
		}
	}
	const legacy = createManagedLegacyDiscovery({
		workspaceNames: names,
		isOrdinaryDiscoveryResult: options.actions.isOrdinaryDiscoveryResult,
		catalog,
		getSession: () => mcp,
	})
	const call: HarnessToolHost["call"] = async (request, call, signal, visibility) => {
		signal.throwIfAborted()
		if (names.has(call.name)) {
			return options.actions.invoke(
				request,
				call,
				{
					name: call.name,
					server: "",
					awaits: null,
					workspace: true,
					execute: (_arguments, active, taskId) =>
						options.executeWorkspace(request.turn, call, taskId, active),
				},
				signal,
				visibility,
				call.subagentId,
			)
		}
		const registered = await catalog(request, signal)
		const target = registered.tools.get(call.name)
		const legacyTarget =
			target === undefined ? legacy.fallbackTarget(request, call, registered) : undefined
		if (legacyTarget !== undefined) {
			return options.actions.invoke(
				request,
				call,
				legacyTarget,
				signal,
				visibility,
				call.subagentId,
			)
		}
		if (
			target === undefined ||
			!compile(target.declaration.parameters, { formats }).check(call.arguments)
		) {
			return {
				kind: "result",
				result: toolError("This tool and its arguments must match the offered catalog."),
			} satisfies HarnessToolOutcome
		}
		return options.actions.invoke(request, call, target.policy, signal, visibility, call.subagentId)
	}
	const mcpErrors = (turn: number): ReadonlyArray<McpServerError> => mcp?.mcpErrors(turn) ?? []
	return {
		call,
		list,
		listAutomaticallyAllowed,
		connectorCatalog,
		mcpErrors,
		projectLegacyDiscovery: legacy.projectLegacyDiscovery,
	}
}
