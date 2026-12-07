import * as Schema from "effect/Schema"

export const HARNESS_IMAGE_MEDIA_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const

/** An image the model reads, as base64 bytes. */
export const HarnessImage = Schema.Struct({
	media_type: Schema.Literals(HARNESS_IMAGE_MEDIA_TYPES),
	data: Schema.String.check(Schema.isMinLength(1)),
})
export type HarnessImage = typeof HarnessImage.Type

export const HarnessImages = Schema.Array(HarnessImage)
