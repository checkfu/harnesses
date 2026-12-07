import { MAX_NATIVE_REQUEST_BYTES } from "../../Protocol/Native.ts"

export const readNativeBody = async (
	message: Pick<Request, "body">,
	signal: AbortSignal,
	maxBytes = MAX_NATIVE_REQUEST_BYTES,
) => {
	const reader = message.body?.getReader()
	if (reader === undefined) {
		return ""
	}
	const cancel = () => {
		void reader.cancel().catch(() => undefined)
	}
	const decoder = new TextDecoder("utf-8", { fatal: true })
	let bytes = 0
	let text = ""
	signal.addEventListener("abort", cancel, { once: true })
	try {
		signal.throwIfAborted()
		for (;;) {
			const chunk = await reader.read()
			signal.throwIfAborted()
			if (chunk.done) {
				return text + decoder.decode()
			}
			bytes += chunk.value.byteLength
			if (bytes > maxBytes) {
				return null
			}
			text += decoder.decode(chunk.value, { stream: true })
		}
	} finally {
		signal.removeEventListener("abort", cancel)
		cancel()
		reader.releaseLock()
	}
}
