import type { Api, ImageContent, Model, TextContent } from "@earendil-works/pi-ai"
import type { UserInput } from "@earendil-works/pi-durable"
import { hasImages, imageInputLimit } from "../Harness/ImageInput.ts"
import type { HarnessImage } from "../Harness/TurnContract.ts"

export { hasImages } from "../Harness/ImageInput.ts"

export interface ImageRefusal {
	readonly error_type: string
	readonly message: string
}

type ImageBytes = Pick<HarnessImage, "data"> & { readonly media_type: string }

export const imageContent = (images: ReadonlyArray<ImageBytes>): Array<ImageContent> =>
	images.map(({ media_type, data }) => ({ type: "image", data, mimeType: media_type }))

export const contentWithImages = (
	text: string,
	images: ReadonlyArray<ImageBytes>,
): Array<TextContent | ImageContent> => [
	...(text.length === 0 ? [] : [{ type: "text" as const, text }]),
	...imageContent(images),
]

export const userInput = (text: string, images?: ReadonlyArray<HarnessImage>): UserInput =>
	hasImages(images) ? contentWithImages(text, images) : text

export const imageRefusal = (
	model: Model<Api> | undefined,
	provider: string,
	modelId: string,
	value: unknown,
): ImageRefusal | undefined => {
	if (model === undefined || !model.input.includes("image")) {
		return {
			error_type: "image_input_unsupported",
			message: `The model "${provider}/${modelId}" does not accept images. Choose a model with image input or send text only.`,
		}
	}
	return imageInputLimit(value)
}
