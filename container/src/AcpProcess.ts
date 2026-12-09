import { ndJsonStream } from "@agentclientprotocol/sdk"
import type { ClientApp, ClientContext } from "@agentclientprotocol/sdk"
import { spawn } from "node:child_process"
import { Writable } from "node:stream"

const MAX_ACP_MESSAGE_BYTES = 4 * 1024 * 1024
const MAX_STDERR_CHARS = 4096
const PROCESS_STOP_TIMEOUT_MS = 1000

interface ProcessOptions {
	readonly executable: string
	readonly args: ReadonlyArray<string>
	readonly cwd: string
	readonly env: NodeJS.ProcessEnv
	readonly signal: AbortSignal
}

export const runAcpProcess = async <A>(
	options: ProcessOptions,
	app: ClientApp,
	run: (agent: ClientContext) => Promise<A>,
): Promise<A> => {
	const { executable, args, cwd, env, signal } = options
	signal.throwIfAborted()
	const child = spawn(executable, args, {
		cwd,
		env,
		detached: true,
		stdio: ["pipe", "pipe", "pipe"],
	})
	let stderrTail = ""
	child.stderr.on("data", (chunk: Buffer | string) => {
		const text = typeof chunk === "string" ? chunk : chunk.toString("utf8")
		stderrTail = (stderrTail + text).slice(-MAX_STDERR_CHARS)
	})
	const closed = new Promise<void>((resolve) => {
		child.once("close", () => resolve())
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
	let forceStop: ReturnType<typeof setTimeout> | undefined
	let drainOutput: ReturnType<typeof setTimeout> | undefined
	const stop = () => {
		if (forceStop !== undefined) {
			return
		}
		kill("SIGTERM")
		forceStop = setTimeout(() => {
			kill("SIGKILL")
			// Allow buffered replies to reach the parser even if another process still holds stdout.
			drainOutput = setTimeout(() => {
				child.stdout.destroy(new Error("ACP engine output did not close."))
				child.stderr.destroy()
			}, PROCESS_STOP_TIMEOUT_MS)
		}, PROCESS_STOP_TIMEOUT_MS)
	}
	let connection: ReturnType<ClientApp["connect"]> | undefined
	const abort = () => connection?.close(signal.reason)
	const onError = () => connection?.close(new Error("Could not start the ACP engine."))
	child.once("exit", stop)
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
		if (!signal.aborted) {
			const message = error instanceof Error ? error.message : String(error)
			const detail = stderrTail.trim()
			console.error(
				`[checkfu-acp] executable=${executable} exit=${String(child.exitCode)} signal=${String(child.signalCode)} error=${message}${detail === "" ? "" : ` stderr=${detail}`}`,
			)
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
			child.removeListener("exit", stop)
			child.removeListener("error", onError)
		}
	}
}
