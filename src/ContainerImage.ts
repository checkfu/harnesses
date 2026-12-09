import { fileURLToPath } from "node:url"

export const sandboxContainerImage = () => ({
	context: fileURLToPath(new URL("../", import.meta.url)),
	dockerfile: "container/Sandbox.Dockerfile",
})
