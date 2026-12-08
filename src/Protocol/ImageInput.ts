import * as Schema from "effect/Schema"

export const HARNESS_IMAGE_MEDIA_TYPES = [
	"image/png",
	"image/jpeg",
	"image/gif",
	"image/webp",
] as const

/** An image the model reads, as base64 bytes. */
export const HarnessImage = Schema.Struct({
	media_type: Schema.Literals(HARNESS_IMAGE_MEDIA_TYPES),
	data: Schema.String.check(Schema.isMinLength(1)),
})
export type HarnessImage = typeof HarnessImage.Type

export const HarnessImages = Schema.Array(HarnessImage)

// Keep the host's aggregate tool images within the upstream request budget.
export const MAX_HARNESS_TOOL_IMAGE_CHARS = 128 * 1024
export const TOOL_IMAGE_METADATA_CHARS = 128

export const toolImageWireSize = (bytes: number) =>
	4 * Math.ceil(bytes / 3) + TOOL_IMAGE_METADATA_CHARS
