import { MAX_NATIVE_REQUEST_BYTES } from "../../Protocol/Native.ts"
import { readBoundedBody } from "../../Protocol/BoundedBody.ts"

export const readNativeBody = async (
	message: Pick<Request, "body">,
	signal: AbortSignal,
	maxBytes = MAX_NATIVE_REQUEST_BYTES,
) => (await readBoundedBody(message, signal, maxBytes))?.text ?? null
