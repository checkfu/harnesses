import type {
	AbortSignal as WorkersAbortSignal,
	Response as WorkersResponse,
} from "@cloudflare/workers-types"

// Workers and the standard library describe the same runtime objects with separate types.
export const toWorkersSignal = (signal: AbortSignal): WorkersAbortSignal =>
	signal as unknown as WorkersAbortSignal

export const fromWorkersSignal = (signal: WorkersAbortSignal): AbortSignal =>
	signal as unknown as AbortSignal

export const fromWorkersResponse = (response: WorkersResponse): Response =>
	response as unknown as Response
