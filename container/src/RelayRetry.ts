const CALLBACK_RETRY_DELAYS_MS = [250, 750] as const

export const isTransientCallbackStatus = (status: number): boolean =>
	status === 502 || status === 503

const sleepWithSignal = (ms: number, signal?: AbortSignal): Promise<void> =>
	new Promise((resolve, reject) => {
		if (signal?.aborted === true) {
			reject(signal.reason)
			return
		}
		const onAbort = () => {
			clearTimeout(timer)
			reject(signal?.reason)
		}
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort)
			resolve()
		}, ms)
		signal?.addEventListener("abort", onAbort, { once: true })
	})

const defaultRetryableError = (error: unknown, signal?: AbortSignal): boolean => {
	if (signal?.aborted === true) {
		return false
	}
	if (error instanceof Error && error.name === "AbortError") {
		return false
	}
	return true
}

/**
 * Bounded transient retry ONLY for idempotent relay callbacks
 * (`/checkfu-tool`, `/transcript/*`, `/observed-tool`, `/step-receipt`).
 * Never use for model endpoints (`/v1/messages`, `/v1/responses`, `/v1/chat/completions`).
 */
export const retryTransientCallback = async <T>(
	attempt: () => Promise<T>,
	options: {
		readonly signal?: AbortSignal
		readonly isTransientResult?: (result: T) => boolean
		readonly onRetryResult?: (result: T) => void | Promise<void>
		readonly isRetryableError?: (error: unknown) => boolean
		readonly delaysMs?: ReadonlyArray<number>
	} = {},
): Promise<T> => {
	const delays = options.delaysMs ?? CALLBACK_RETRY_DELAYS_MS
	let retryIndex = 0
	for (;;) {
		options.signal?.throwIfAborted()
		try {
			const result = await attempt()
			if (options.isTransientResult?.(result) === true && retryIndex < delays.length) {
				await options.onRetryResult?.(result)
				const delay = delays[retryIndex] ?? 250
				retryIndex += 1
				await sleepWithSignal(delay, options.signal)
				continue
			}
			return result
		} catch (error) {
			const retryable =
				options.isRetryableError !== undefined
					? options.isRetryableError(error)
					: defaultRetryableError(error, options.signal)
			if (!retryable || options.signal?.aborted === true || retryIndex >= delays.length) {
				throw error
			}
			const delay = delays[retryIndex] ?? 250
			retryIndex += 1
			await sleepWithSignal(delay, options.signal)
		}
	}
}

export const fetchIdempotentCallback = (
	input: URL | string,
	init: Omit<RequestInit, "signal">,
	signal?: AbortSignal,
	delaysMs?: ReadonlyArray<number>,
): Promise<Response> =>
	retryTransientCallback(() => fetch(input, signal === undefined ? init : { ...init, signal }), {
		...(signal === undefined ? {} : { signal }),
		...(delaysMs === undefined ? {} : { delaysMs }),
		isTransientResult: (response) => isTransientCallbackStatus(response.status),
		onRetryResult: async (response) => {
			await response.body?.cancel().catch(() => undefined)
		},
	})
