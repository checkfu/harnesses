import { fileURLToPath } from "node:url"

export const harnessContainerImage = () => ({
	context: fileURLToPath(new URL("../", import.meta.url)),
	dockerfile: "container/Dockerfile",
})

export const sandboxContainerImage = () => ({
	context: fileURLToPath(new URL("../", import.meta.url)),
	dockerfile: "container/Sandbox.Dockerfile",
})
