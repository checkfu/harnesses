import type { AlarmInvocationInfo } from "@cloudflare/workers-types"
import type { CapabilityStartContext, DurableObjectCapability } from "agents/lifecycle"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Stream from "effect/Stream"
import { makeHarnessSession } from "../Harness/Session.ts"
import type { HarnessSessionOptions, RelayHarnessSession } from "../Harness/Session.ts"
import type {
	HarnessActionAnswer,
	HarnessTurnOutcome,
	HarnessTurnRequest,
} from "../Harness/TurnContract.ts"
import { turnOperationId } from "../Harness/TurnContract.ts"
import type { PreviewPacket } from "../Harness/TurnPreviews.ts"
import type { WorkerObjectState } from "../Protocol/Cloudflare.ts"
import type { HarnessImage } from "../Protocol/ImageInput.ts"
import type { AgentEffort } from "../Protocol/ModelEffort.ts"

export interface HarnessLifecycleDefaults {
	readonly provider: string
	readonly modelId: string
	readonly system?: string | null
	readonly systemContext?: string
	readonly effort?: AgentEffort
	readonly builtins?: HarnessTurnRequest["builtins"]
	readonly repliesOnly?: true
}

export interface HarnessLifecycleSubmitOptions {
	readonly operationId?: string
	readonly turn?: number
	readonly provider?: string
	readonly modelId?: string
	readonly system?: string | null
	readonly systemContext?: string
	readonly effort?: AgentEffort
	readonly images?: ReadonlyArray<HarnessImage>
	readonly builtins?: HarnessTurnRequest["builtins"]
	readonly repliesOnly?: true
	readonly unpublishedOperationIds?: ReadonlyArray<string>
}

export interface HarnessLifecycleSubmission {
	readonly operationId: string
	readonly turn: number
	readonly done: Promise<HarnessTurnOutcome>
}

export interface HarnessLifecycleOptions {
	readonly state: WorkerObjectState
	readonly open: (state: WorkerObjectState) => HarnessSessionOptions
	readonly defaults: HarnessLifecycleDefaults
	readonly instanceName?: string
}

const NEXT_TURN_KEY = "lifecycle:next-turn"
const ACTIVE_OP_KEY = "lifecycle:active-operation"

const waitWithSignal = <T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> => {
	if (signal === undefined) {
		return promise
	}
	if (signal.aborted) {
		return Promise.reject(
			signal.reason instanceof Error ? signal.reason : new Error("Wait aborted."),
		)
	}
	return new Promise<T>((resolve, reject) => {
		const onAbort = () => {
			reject(signal.reason instanceof Error ? signal.reason : new Error("Wait aborted."))
		}
		signal.addEventListener("abort", onAbort, { once: true })
		promise.then(
			(value) => {
				signal.removeEventListener("abort", onAbort)
				resolve(value)
			},
			(error: unknown) => {
				signal.removeEventListener("abort", onAbort)
				reject(error)
			},
		)
	})
}

/**
 * Promise-based Cloudflare Agents Lifecycle capability wrapping any of the
 * eight Checkfu harnesses with durable submit, wait, watch, answer, abort,
 * and reset semantics.
 */
export class HarnessLifecycle implements DurableObjectCapability {
	readonly kind = "checkfu-harness"
	readonly instanceName: string | undefined
	readonly capabilityId: string
	readonly claims = "selective" as const
	readonly #state: WorkerObjectState
	readonly #open: (state: WorkerObjectState) => HarnessSessionOptions
	readonly #defaults: HarnessLifecycleDefaults
	#sessionPromise: Promise<RelayHarnessSession> | undefined
	readonly #inflight = new Map<string, Promise<HarnessTurnOutcome>>()

	constructor(options: HarnessLifecycleOptions) {
		this.instanceName = options.instanceName
		this.capabilityId =
			options.instanceName === undefined ? this.kind : `${this.kind}/${options.instanceName}`
		this.#state = options.state
		this.#open = options.open
		this.#defaults = options.defaults
	}

	onStart(_context: CapabilityStartContext<object>): Promise<void> {
		return this.#session().then(() => undefined)
	}

	#session(): Promise<RelayHarnessSession> {
		if (this.#sessionPromise === undefined) {
			this.#sessionPromise = Effect.runPromise(makeHarnessSession(this.#open(this.#state)))
		}
		return this.#sessionPromise
	}

	#allocateTurn(explicitTurn?: number): number {
		const stored = this.#state.storage.kv.get<number>(NEXT_TURN_KEY)
		const next = explicitTurn ?? (typeof stored === "number" && stored >= 1 ? stored : 1)
		const advanced = Math.max(next + 1, typeof stored === "number" ? stored : 1)
		this.#state.storage.kv.put(NEXT_TURN_KEY, advanced)
		return next
	}

	/**
	 * Submit a prompt to the durable harness session. The returned promise
	 * resolves as soon as the turn is accepted; await `wait(operationId)` or
	 * `submission.done` for the settled or paused outcome.
	 */
	async submit(
		text: string,
		options: HarnessLifecycleSubmitOptions = {},
	): Promise<HarnessLifecycleSubmission> {
		const session = await this.#session()
		const turn = this.#allocateTurn(options.turn)
		const operationId = options.operationId ?? turnOperationId(turn)
		const existing = this.#inflight.get(operationId)
		if (existing !== undefined) {
			return { operationId, turn, done: existing }
		}
		const request: HarnessTurnRequest = {
			operationId,
			turn,
			provider: options.provider ?? this.#defaults.provider,
			modelId: options.modelId ?? this.#defaults.modelId,
			system: options.system === undefined ? (this.#defaults.system ?? null) : options.system,
			text,
			...(options.systemContext !== undefined
				? { systemContext: options.systemContext }
				: this.#defaults.systemContext !== undefined
					? { systemContext: this.#defaults.systemContext }
					: {}),
			...(options.effort !== undefined
				? { effort: options.effort }
				: this.#defaults.effort !== undefined
					? { effort: this.#defaults.effort }
					: {}),
			...(options.images === undefined ? {} : { images: options.images }),
			...(options.builtins !== undefined
				? { builtins: options.builtins }
				: this.#defaults.builtins !== undefined
					? { builtins: this.#defaults.builtins }
					: {}),
			...(options.repliesOnly !== undefined
				? { repliesOnly: options.repliesOnly }
				: this.#defaults.repliesOnly !== undefined
					? { repliesOnly: this.#defaults.repliesOnly }
					: {}),
			unpublishedOperationIds: options.unpublishedOperationIds ?? [],
		}
		this.#state.storage.kv.put(ACTIVE_OP_KEY, operationId)
		const done = Effect.runPromise(session.runTurn(request)).finally(() => {
			if (this.#inflight.get(operationId) === done) {
				this.#inflight.delete(operationId)
			}
		})
		this.#inflight.set(operationId, done)
		return { operationId, turn, done }
	}

	/**
	 * Wait for a submitted or recovered operation to settle or pause.
	 * Safe to call after a Durable Object restart or eviction.
	 */
	async wait(
		operationId: string,
		options?: { readonly signal?: AbortSignal },
	): Promise<HarnessTurnOutcome> {
		const active = this.#inflight.get(operationId)
		if (active !== undefined) {
			return waitWithSignal(active, options?.signal)
		}
		const session = await this.#session()
		const recovered = await waitWithSignal(
			Effect.runPromise(session.recoverTurn(operationId)),
			options?.signal,
		)
		if (recovered === null) {
			throw new Error(`Operation "${operationId}" was not found in this session.`)
		}
		return recovered
	}

	/**
	 * Watch live preview packets for this session (optionally filtered to one
	 * operationId) as a standard Promise-based AsyncIterable.
	 */
	async *watch(
		operationId?: string,
		options?: { readonly signal?: AbortSignal },
	): AsyncIterable<PreviewPacket> {
		if (options?.signal?.aborted) {
			return
		}
		const session = await this.#session()
		const sessionName = this.#state.id.name ?? this.#state.id.toString()
		const queue: Array<PreviewPacket> = []
		let done = false
		let wake: (() => void) | undefined
		const notify = () => {
			const resolve = wake
			wake = undefined
			resolve?.()
		}
		const fiber = Effect.runFork(
			Stream.runForEach(session.watchPreviews(sessionName), (packet) =>
				Effect.sync(() => {
					if (operationId === undefined || turnOperationId(packet.request.turn) === operationId) {
						queue.push(packet)
						notify()
					}
				}),
			).pipe(
				Effect.ensuring(
					Effect.sync(() => {
						done = true
						notify()
					}),
				),
			),
		)
		const onAbort = () => {
			done = true
			notify()
			void Effect.runPromise(Fiber.interrupt(fiber)).catch(() => undefined)
		}
		options?.signal?.addEventListener("abort", onAbort, { once: true })
		try {
			while (true) {
				while (queue.length > 0) {
					const next = queue.shift()
					if (next !== undefined) {
						yield next
					}
				}
				if (done || options?.signal?.aborted) {
					break
				}
				await new Promise<void>((resolve) => {
					wake = resolve
				})
			}
		} finally {
			options?.signal?.removeEventListener("abort", onAbort)
			await Effect.runPromise(Fiber.interrupt(fiber)).catch(() => undefined)
		}
	}

	/**
	 * Deliver a host-owned tool approval or custom tool result for a paused
	 * call. Returns `"delivered"` or `"gone"`.
	 */
	async answer(
		toolUseId: string,
		answer: typeof HarnessActionAnswer.Type,
	): Promise<"delivered" | "gone"> {
		const session = await this.#session()
		return Effect.runPromise(session.answerCall(toolUseId, answer))
	}

	/**
	 * Abort an in-flight or paused operation. Defaults to the latest submitted
	 * operation in this Durable Object.
	 */
	async abort(operationId?: string): Promise<boolean> {
		const target = operationId ?? this.#state.storage.kv.get<string>(ACTIVE_OP_KEY)
		if (target === undefined) {
			return false
		}
		const session = await this.#session()
		return Effect.runPromise(session.abortTurn(target))
	}

	/**
	 * Abort active work and wipe durable session storage so the same Durable
	 * Object can begin a fresh session cleanly.
	 */
	async reset(): Promise<void> {
		await this.abort().catch(() => false)
		this.#inflight.clear()
		this.#sessionPromise = undefined
		await this.#state.storage.deleteAlarm()
		await this.#state.storage.deleteAll()
	}

	/** Forward a Durable Object alarm to the underlying harness session. */
	async alarm(info?: AlarmInvocationInfo): Promise<void> {
		const session = await this.#session()
		await Effect.runPromise(session.alarm(info))
	}

	/** Forward native container relay traffic to the underlying harness session. */
	async fetch(request: Request): Promise<Response> {
		const session = await this.#session()
		return session.fetch(request)
	}
}

export const createHarnessLifecycle = (options: HarnessLifecycleOptions): HarnessLifecycle =>
	new HarnessLifecycle(options)
