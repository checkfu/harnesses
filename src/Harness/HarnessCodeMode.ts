import * as Effect from "effect/Effect"
import * as Semaphore from "effect/Semaphore"
import { renderToolSample } from "@earendil-works/pi-codemode/declarations"
import { Workspace, isWorkspaceError } from "@cloudflare/computer"
import type { WorkspaceRuntimeLoader, WorkspaceRuntimeValue } from "@cloudflare/computer"
import { CodemodeBackend } from "@cloudflare/computer/backends/codemode"
import type { WorkerObjectState } from "../Protocol/Cloudflare.ts"
import { builtinPermission } from "../Protocol/BuiltinTools.ts"
import { MAX_STORE_TOTAL_CHARS, MAX_STORE_VALUE_CHARS } from "@earendil-works/pi-codemode/portable"
import { parseCodemodeSource } from "@earendil-works/pi-codemode/source"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { SCRIPT_DEADLINE, SCRIPT_LIMITS } from "../Workspace/CodeModeLimits.ts"
import { scriptOutputSchema } from "../Pi/PiToolSchema.ts"
import { toolParameters } from "../Workspace/Tools.ts"
import type { WorkspaceTool, WorkspaceToolCall } from "../Workspace/Tools.ts"
import {
	CONNECTOR_DEFINITION_UNAVAILABLE,
	connectorCallTool,
	connectorDefinitionText,
	connectorDefinitionTool,
	connectorSearchTool,
	connectorSearchWithSchema,
	decodeConnectorCall,
	decodeConnectorTool,
	largeConnectorCatalog,
	parseConnectorSearch,
	searchConnectors,
} from "./ConnectorSearch.ts"
import type { ConnectorCatalog, ConnectorDefinition } from "./ConnectorSearch.ts"
import { modelToolText } from "./HarnessTools.ts"
import type { HarnessToolDeclaration, HarnessToolHost } from "./HarnessTools.ts"
import type { HarnessTurnRequest } from "./TurnContract.ts"
import { toolError } from "./ToolActions.ts"
import type { makeHarnessToolActions } from "./ToolActions.ts"

const Input = Schema.Struct({ code: Schema.String })
const decodeInput = Schema.decodeUnknownOption(Input)
const isObject = Schema.is(Schema.JsonObject)
const declaration: WorkspaceTool = {
	name: "codemode",
	description:
		"Run JavaScript that chains Checkfu workspace tools and tools allowed without approval. " +
		'Provide an async function body as code. Call tools.<name>(args) or tools["name"](args), ' +
		"use ALL_TOOLS or searchTools(query) to locate tools and describeTool(name) for a schema, and use text(value) " +
		"or return a value to report the result. Use store(key, value) and load(key) to keep JSON values. " +
		"Use the admitted workspace tools to access Session files. The script has no direct network access.",
	parameters: toolParameters(Input),
}

type Storage = WorkerObjectState["storage"]

interface Config {
	readonly host: HarnessToolHost & {
		readonly listAutomaticallyAllowed: HarnessToolHost["list"]
		readonly connectorCatalog: (
			request: HarnessTurnRequest,
			signal?: AbortSignal,
		) => Promise<ConnectorCatalog>
		readonly describeConnector: (
			request: HarnessTurnRequest,
			name: string,
			signal: AbortSignal,
		) => Promise<ConnectorDefinition | undefined>
	}
	readonly actions: Pick<ReturnType<typeof makeHarnessToolActions>, "invoke" | "ownsResumableCall">
	readonly readRequest: (operationId: string) => HarnessTurnRequest | undefined
	readonly storage: Storage
	readonly loader: () => WorkspaceRuntimeLoader
}

const scriptStoreKey = "harness-codemode-store"

const describeTool = (tool: HarnessToolDeclaration) =>
	renderToolSample(
		{
			...tool,
			inputSchema: tool.parameters,
			...(tool.structuredOutputOptional === true
				? { outputSchema: scriptOutputSchema(tool.outputSchema, true) }
				: {}),
		},
		{ inputMaxChars: Number.POSITIVE_INFINITY },
	)

const NEEDS_APPROVAL = "Needs approval: call it directly, not from a script."

const unavailableSentence = (catalog: ConnectorCatalog) => {
	const unavailable = catalog.connections.filter(({ status }) => status === "unavailable")
	return unavailable.length === 0
		? ""
		: ` Unavailable connections: ${unavailable
				.map(({ name, reason }) => (reason === undefined ? name : `${name} (${reason})`))
				.join(", ")}.`
}

const codeModule = (source: string) => `
import { describe, invoke } from "codemode:checkfu";
export default async (input) => {
	const tools = Object.fromEntries(input.tools.map(({ name }) => [name, (args = {}) => invoke(name, args)]));
	const ALL_TOOLS = input.tools.map(({ name, description }) => ({ name, description }));
	const describeTool = (name) => describe(String(name));
	const searchTools = (query) => {
		const words = String(query).trim().toLowerCase().split(/\\s+/u);
		return ALL_TOOLS.filter(({ name, description }) => {
			const haystack = name.toLowerCase() + " " + description.toLowerCase();
			return words.every((word) => haystack.includes(word));
		}).slice(0, 20);
	};
	const { load, store, storeWrites } = (() => {
		const original = new Map(Object.entries(input.store).map(([key, value]) => [key, JSON.stringify(value)]));
		const saved = new Map(original);
		const entryChars = (key, json) => json === undefined ? 0 : key.length + json.length;
		let storedChars = 0;
		for (const [key, json] of saved) storedChars += entryChars(key, json);
		const checkKey = (name, key) => {
			if (typeof key !== "string") throw new TypeError(name + "() key must be a string");
		};
		const load = (key) => {
			checkKey("load", key);
			const json = saved.get(key);
			return json === undefined ? undefined : JSON.parse(json);
		};
		const store = (key, value) => {
			checkKey("store", key);
			if (value === undefined) {
				storedChars -= entryChars(key, saved.get(key));
				saved.delete(key);
				return;
			}
			const json = JSON.stringify(value);
			if (json === undefined) throw new TypeError("store() value is not JSON-serializable");
			if (json.length > ${MAX_STORE_VALUE_CHARS}) throw new RangeError("store() value exceeds the size limit");
			const next = storedChars - entryChars(key, saved.get(key)) + entryChars(key, json);
			if (next > ${MAX_STORE_TOTAL_CHARS}) throw new RangeError("store is full");
			saved.set(key, json);
			storedChars = next;
		};
		const storeWrites = () => ({
			set: Object.fromEntries([...saved]
				.filter(([key, json]) => json !== original.get(key))
				.map(([key, json]) => [key, JSON.parse(json)])),
			delete: [...original.keys()].filter((key) => !saved.has(key)),
		});
		return { load, store, storeWrites };
	})();
	const text = (value) => console.log(value);
	const value = await (async () => {
${source}
	})();
	return { value: value ?? null, storeWrites: storeWrites() };
};
`

const ScriptResult = Schema.Struct({
	value: Schema.Json,
	storeWrites: Schema.Struct({ set: Schema.JsonObject, delete: Schema.Array(Schema.String) }),
})
const decodeScriptResult = Schema.decodeUnknownOption(ScriptResult)
const storeEncoder = new TextEncoder()

const codeMode = (options: Config) => {
	const { host, storage } = options
	let runtime: Workspace["runtime"] | undefined
	const getRuntime = () =>
		(runtime ??= new Workspace({
			storage,
			backends: [
				new CodemodeBackend({
					loader: options.loader(),
					root: "/script",
					access: "read",
					onInterrupt: "replay",
					globalOutbound: null,
					defaultTimeoutMs: SCRIPT_DEADLINE.defaultMs,
					maxTimeoutMs: SCRIPT_DEADLINE.maxMs,
					maxResultBytes: SCRIPT_LIMITS.resultBytes,
					maxCapabilityCalls: SCRIPT_LIMITS.toolCalls,
					maxCapabilityRequestBytes: SCRIPT_LIMITS.callArgumentBytes,
					modules: {
						"codemode:checkfu": {
							describe: async ([name], { execution, signal }) => {
								const operation = execution.metadata["operation"]
								const admitted =
									operation === undefined ? undefined : options.readRequest(operation)
								if (!admitted || typeof name !== "string") {
									throw new Error("This invocation cannot describe a Session tool.")
								}
								const tool = (await host.list(admitted, signal)).find(
									(listed) => listed.name === name,
								)
								return tool === undefined ? null : describeTool(tool)
							},
							invoke: async ([name, args], { callId, execution, signal }) => {
								const operation = execution.metadata["operation"]
								const taskId = Number(execution.metadata["taskId"])
								const admitted =
									operation === undefined ? undefined : options.readRequest(operation)
								if (
									!admitted ||
									!Number.isSafeInteger(taskId) ||
									!options.actions.ownsResumableCall(admitted, taskId) ||
									typeof name !== "string" ||
									!isObject(args)
								) {
									throw new Error("This invocation cannot call a Session tool.")
								}
								const allowed = await host.listAutomaticallyAllowed(admitted, signal)
								if (!allowed.some((tool) => tool.name === name)) {
									throw new Error("Scripts can only call tools allowed without approval.")
								}
								const result = await host.call(
									admitted,
									{ id: `codemode:${callId}`, name, arguments: args },
									signal,
									"private",
								)
								if (result.kind === "paused") {
									throw new Error("Scripts can only call tools allowed without approval.")
								}
								if (result.result.isError) {
									throw new Error(modelToolText(result.result, result.truncated))
								}
								return result.result.structuredOutput !== undefined
									? result.result.structuredOutput
									: modelToolText(result.result, result.truncated)
							},
						},
					},
				}),
			],
		}).runtime)

	return async (
		request: HarnessTurnRequest,
		arguments_: WorkspaceToolCall["arguments"],
		signal: AbortSignal,
		taskId: number,
	) => {
		const input = decodeInput(arguments_)
		if (Option.isNone(input)) {
			return toolError("The script must supply its JavaScript as code.")
		}
		let parsed: ReturnType<typeof parseCodemodeSource>
		try {
			parsed = parseCodemodeSource(input.value.code)
		} catch {
			return toolError("Invalid script options.")
		}
		const runtime = getRuntime()
		const id = `script-${request.turn}-${taskId}`
		const handle = await runtime.getExec(id, { encoding: "utf8" }).catch(async (error: unknown) => {
			if (!isWorkspaceError(error) || error.code !== "ENOENT") {
				throw error
			}
			const [offered, allowed] = await Promise.all([
				host.list(request, signal),
				host.listAutomaticallyAllowed(request, signal),
			])
			signal.throwIfAborted()
			const free = new Set(allowed.map(({ name }) => name))
			const value: WorkspaceRuntimeValue = {
				tools: offered.map((tool) => ({
					name: tool.name,
					description: free.has(tool.name)
						? tool.description
						: `${NEEDS_APPROVAL} ${tool.description}`,
				})),
				store: storage.kv.get<Record<string, WorkspaceRuntimeValue>>(scriptStoreKey) ?? {},
			}
			return runtime.exec(codeModule(parsed.code), {
				id,
				input: value,
				encoding: "utf8",
				timeoutMs: Math.min(
					parsed.options.timeoutMs ?? SCRIPT_DEADLINE.defaultMs,
					SCRIPT_DEADLINE.maxMs,
				),
				metadata: { operation: request.operationId, taskId: String(taskId) },
			})
		})
		const stop = () => {
			void handle.kill().catch(() => undefined)
		}
		signal.addEventListener("abort", stop, { once: true })
		if (signal.aborted) {
			stop()
		}
		try {
			const result = await handle.result()
			signal.throwIfAborted()
			const value = decodeScriptResult(result.value)
			if (result.exitCode !== 0 || Option.isNone(value)) {
				return toolError(result.stderr || result.stdout || "The script could not complete.")
			}
			const text = [
				result.stdout,
				result.stderr,
				value.value.value === null
					? ""
					: typeof value.value.value === "string"
						? value.value.value
						: JSON.stringify(value.value.value),
			]
				.filter((part) => part !== "")
				.join("\n")
			const output = { content: [{ type: "text" as const, text }], isError: false }
			const writes = value.value.storeWrites
			const changed = Object.entries(writes.set)
			if (changed.length === 0 && writes.delete.length === 0) {
				return output
			}
			return () => {
				const current = storage.kv.get<Schema.JsonObject>(scriptStoreKey) ?? {}
				const saved = new Map(Object.entries(current))
				for (const key of writes.delete) {
					saved.delete(key)
				}
				for (const [key, changedValue] of changed) {
					saved.set(key, changedValue)
				}
				const next = Object.fromEntries(saved)
				if (storeEncoder.encode(JSON.stringify(next)).length > SCRIPT_LIMITS.storeBytes) {
					return toolError("The script’s saved values exceed the storage limit.")
				}
				storage.kv.put(scriptStoreKey, next)
				return output
			}
		} finally {
			signal.removeEventListener("abort", stop)
			handle[Symbol.dispose]()
		}
	}
}

const executeSearch = async (
	host: Config["host"],
	request: HarnessTurnRequest,
	arguments_: WorkspaceToolCall["arguments"],
	signal: AbortSignal,
) => {
	const input = parseConnectorSearch(arguments_)
	if (input === undefined) {
		return toolError("Provide a nonempty tool search query and valid page options.")
	}
	const catalog = await host.connectorCatalog(request, signal)
	signal.throwIfAborted()
	const result = searchConnectors(catalog, input)
	return { content: [{ type: "text" as const, text: result.text }], isError: false }
}

export const withHarnessCodeMode = (options: Config): HarnessToolHost => {
	const { host, actions } = options
	const execute = codeMode(options)
	const scripts = Semaphore.makeUnsafe(1)
	const definition = async (request: HarnessTurnRequest, name: string, signal: AbortSignal) => {
		const found = await host.describeConnector(request, name, signal)
		return found === undefined ? undefined : connectorDefinitionText(found)
	}
	return {
		list: async (request, signal) => {
			const available = await host.list(request, signal)
			const catalog = await host.connectorCatalog(request, signal)
			const { connections, tools, canDescribe } = catalog
			const scripts =
				builtinPermission(request.builtins, declaration.name) === null
					? []
					: [
							{
								...declaration,
								description: declaration.description + unavailableSentence(catalog),
							},
						]
			const names = new Set(tools.map(({ name }) => name))
			if (
				canDescribe === true &&
				largeConnectorCatalog(available.filter(({ name }) => names.has(name)))
			) {
				return [
					...available.filter(({ name }) => !names.has(name)),
					...scripts,
					connectorSearchWithSchema,
					connectorDefinitionTool,
					connectorCallTool,
				]
			}
			return connections.length === 0 && tools.length === 0
				? [...available, ...scripts]
				: [...available, ...scripts, connectorSearchTool]
		},
		call: async (request, call, signal, visibility) => {
			if (call.name === connectorCallTool.name) {
				const input = decodeConnectorCall(call.arguments)
				const { tools } = await host.connectorCatalog(request, signal)
				if (Option.isNone(input) || !tools.some(({ name }) => name === input.value.name)) {
					return {
						kind: "result",
						result: toolError("Choose a tool from the current connector catalog."),
					}
				}
				return host.call(request, { id: call.id, ...input.value }, signal, visibility)
			}
			if (call.name === connectorDefinitionTool.name) {
				return actions.invoke(
					request,
					call,
					{
						name: connectorDefinitionTool.name,
						server: "",
						awaits: null,
						execute: async (arguments_, active) => {
							const input = decodeConnectorTool(arguments_)
							const text = Option.isNone(input)
								? undefined
								: await definition(request, input.value.name, active)
							return text === undefined
								? toolError(CONNECTOR_DEFINITION_UNAVAILABLE)
								: { content: [{ type: "text", text }], isError: false }
						},
					},
					signal,
				)
			}
			if (call.name === connectorSearchTool.name) {
				return actions.invoke(
					request,
					call,
					{
						name: connectorSearchTool.name,
						server: "",
						awaits: null,
						execute: (arguments_, active) => executeSearch(host, request, arguments_, active),
					},
					signal,
				)
			}
			if (call.name !== declaration.name) {
				return host.call(request, call, signal, visibility)
			}
			return Effect.runPromise(
				scripts.withPermit(
					Effect.promise((active) =>
						actions.invoke(
							request,
							call,
							{
								name: declaration.name,
								server: "",
								awaits: null,
								resumable: true,
								workspace: true,
								execute: (arguments_, signal, id) => execute(request, arguments_, signal, id),
							},
							active,
							visibility,
						),
					),
				),
				{ signal },
			)
		},
	}
}
