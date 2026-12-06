import { utf8ByteLength } from "@earendil-works/chord/output"
import { MAX_IMAGE_INPUT_BYTES } from "./TurnContract.ts"
import type { HarnessImage } from "./TurnContract.ts"

export const hasImages = (
	images: ReadonlyArray<HarnessImage> | undefined,
): images is ReadonlyArray<HarnessImage> => images !== undefined && images.length > 0

export const imageInputLimit = (value: unknown) => {
	const bytes = value === undefined ? 0 : utf8ByteLength(JSON.stringify(value))
	if (bytes > MAX_IMAGE_INPUT_BYTES) {
		return {
			error_type: "images_too_large",
			message: `This input with its images takes ${bytes} bytes; at most ${MAX_IMAGE_INPUT_BYTES} fit. Send fewer or smaller images.`,
		}
	}
}
