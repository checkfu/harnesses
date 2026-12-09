import { readFile, writeFile } from "node:fs/promises"

const sandbox = await readFile(new URL("../container/Sandbox.Dockerfile", import.meta.url), "utf8")
await writeFile(
	new URL("../container/Dockerfile", import.meta.url),
	sandbox + "\nFROM standalone AS native-runner\n",
)
