/** Read UTF-8 without waiting for an oversized or cancelled body to finish. */
export const readBoundedBody = async (
	message: Pick<Request, "body">,
	signal: AbortSignal,
	maximumBytes: number,
) => {
	const reader = message.body?.getReader()
	if (reader === undefined) {
		return { text: "", bytes: 0 }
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
				return { text: text + decoder.decode(), bytes }
			}
			bytes += chunk.value.byteLength
			if (bytes > maximumBytes) {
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
