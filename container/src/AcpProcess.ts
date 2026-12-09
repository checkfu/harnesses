import { ndJsonStream } from "@agentclientprotocol/sdk"
import type { ClientApp, ClientContext } from "@agentclientprotocol/sdk"
import { spawn } from "node:child_process"
import { Writable } from "node:stream"

const MAX_ACP_MESSAGE_BYTES = 4 * 1024 * 1024
const PROCESS_STOP_TIMEOUT_MS = 1000
const EXIT_SETTLE_WAIT_MS = 100

export interface AcpProcessOutcome {
	readonly spawnFailed: boolean
	readonly exitCode: number | null
	readonly signalCode: NodeJS.Signals | null
}

interface ProcessOptions {
	readonly executable: string
	readonly args: ReadonlyArray<string>
	readonly cwd: string
	readonly env: NodeJS.ProcessEnv
	readonly signal: AbortSignal
	readonly classifyFailure?: (error: unknown, outcome: AcpProcessOutcome) => unknown
}

export const runAcpProcess = async <A>(
	options: ProcessOptions,
	app: ClientApp,
	run: (agent: ClientContext) => Promise<A>,
): Promise<A> => {
	const { executable, args, cwd, env, signal, classifyFailure } = options
	signal.throwIfAborted()
	const child = spawn(executable, args, {
		cwd,
		env,
		detached: true,
		stdio: ["pipe", "pipe", "ignore"],
	})
	const closed = new Promise<void>((resolve) => {
		child.once("close", () => resolve())
	})
	const exited = new Promise<void>((resolve) => {
		child.once("exit", () => resolve())
	})
	const kill = (termination: NodeJS.Signals) => {
		if (child.pid !== undefined) {
			try {
				process.kill(-child.pid, termination)
			} catch {
				// The process group may already have exited.
			}
		}
	}
	let stopping = false
	let spawnFailed = false
	let naturalExit:
		| { readonly code: number | null; readonly signal: NodeJS.Signals | null }
		| undefined
	let forceStop: ReturnType<typeof setTimeout> | undefined
	let drainOutput: ReturnType<typeof setTimeout> | undefined
	const stop = () => {
		stopping = true
		if (forceStop !== undefined) {
			return
		}
		kill("SIGTERM")
		forceStop = setTimeout(() => {
			kill("SIGKILL")
			// Allow buffered replies to reach the parser even if another process still holds stdout.
			drainOutput = setTimeout(() => {
				child.stdout.destroy(new Error("ACP engine output did not close."))
			}, PROCESS_STOP_TIMEOUT_MS)
		}, PROCESS_STOP_TIMEOUT_MS)
	}
	let connection: ReturnType<ClientApp["connect"]> | undefined
	const abort = () => connection?.close(signal.reason)
	const onError = () => {
		spawnFailed = true
		connection?.close(new Error("Could not start the ACP engine."))
	}
	const onExit = (code: number | null, signalCode: NodeJS.Signals | null) => {
		if (!stopping && naturalExit === undefined) {
			naturalExit = { code, signal: signalCode }
		}
		stop()
	}
	child.once("exit", onExit)
	child.once("error", onError)
	try {
		const read = async function* () {
			for await (const chunk of child.stdout) {
				if (!Buffer.isBuffer(chunk)) {
					throw new Error("The ACP engine returned a non-binary stream.")
				}
				yield Uint8Array.from(chunk)
			}
		}
		const stream = ndJsonStream(Writable.toWeb(child.stdin), ReadableStream.from(read()), {
			maxMessageBytes: MAX_ACP_MESSAGE_BYTES,
		})
		connection = app.connect(stream)
		signal.addEventListener("abort", abort, { once: true })
		signal.throwIfAborted()
		return await run(connection.agent)
	} catch (error) {
		if (classifyFailure !== undefined && !signal.aborted) {
			if (!spawnFailed && naturalExit === undefined) {
				let timer: ReturnType<typeof setTimeout> | undefined
				let settle: (() => void) | undefined
				try {
					await Promise.race([
						exited,
						new Promise<void>((resolve) => {
							settle = () => resolve()
							if (signal.aborted) {
								resolve()
								return
							}
							signal.addEventListener("abort", settle, { once: true })
							timer = setTimeout(settle, EXIT_SETTLE_WAIT_MS)
						}),
					])
				} finally {
					if (settle !== undefined) {
						signal.removeEventListener("abort", settle)
					}
					clearTimeout(timer)
				}
			}
			signal.throwIfAborted()
			throw classifyFailure(error, {
				spawnFailed,
				exitCode: naturalExit?.code ?? child.exitCode,
				signalCode: naturalExit?.signal ?? child.signalCode,
			})
		}
		throw error
	} finally {
		signal.removeEventListener("abort", abort)
		connection?.close()
		stop()
		try {
			await closed
		} finally {
			if (drainOutput === undefined) {
				kill("SIGKILL")
			}
			clearTimeout(forceStop)
			clearTimeout(drainOutput)
			child.removeListener("exit", onExit)
			child.removeListener("error", onError)
		}
	}
}
