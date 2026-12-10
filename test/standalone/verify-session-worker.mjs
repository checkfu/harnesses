import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { cp, mkdtemp, readFile, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { convertV4MiniflareOptions, Miniflare } from "miniflare"
import { modelResponse } from "./messages.mjs"

const token = "fixture-session-token"
const firstPrompt = "Remember my city is Vancouver."
const secondPrompt = "What is my city?"

const starterConfigs = {
	pi: "wrangler.json",
	"pi-lifecycle": "wrangler.lifecycle.json",
	opencode: "wrangler.opencode.json",
}

export const verifySessionWorker = async (starter = "pi") => {
	const configFile = starterConfigs[starter]
	const directory = await mkdtemp(join(process.cwd(), ".session-worker-"))
	const persistence = await mkdtemp(join(tmpdir(), "harness-session-storage-"))
	let worker
	try {
		await cp("node_modules/@checkfu/harnesses/examples/session-worker", directory, {
			recursive: true,
		})
		const wrangler = fileURLToPath(
			new URL("./bin/wrangler.js", import.meta.resolve("wrangler/package.json")),
		)
		const build = join(directory, "dry-run")
		const config = JSON.parse(await readFile(join(directory, configFile), "utf8"))
		execFileSync(
			process.execPath,
			[
				wrangler,
				"deploy",
				"--config",
				configFile,
				"--dry-run",
				"--outdir",
				build,
				...(config.no_bundle ? [] : ["--minify"]),
			],
			{
				cwd: directory,
				stdio: "inherit",
			},
		)
		const bundles = (await readdir(build, { recursive: true })).filter((name) =>
			/\.m?js$/u.test(name),
		)
		const entries = bundles.filter((name) => dirname(name) === ".")
		assert.equal(entries.length, 1)
		const modules = [entries[0], ...bundles.filter((name) => name !== entries[0])].map((name) => ({
			type: "ESModule",
			path: join(build, name),
		}))
		const prompts = []
		const providerErrors = []
		const start = () =>
			new Miniflare(
				convertV4MiniflareOptions({
					compatibilityDate: config.compatibility_date,
					compatibilityFlags: config.compatibility_flags,
					modulesRoot: build,
					modules,
					bindings: {
						...config.vars,
						ANTHROPIC_API_KEY: "fixture-anthropic-key",
						SESSION_TOKEN: token,
					},
					durableObjects: { SESSIONS: { className: "Session", useSQLite: true } },
					resourcePersistencePath: persistence,
					outboundService: async (request) => {
						try {
							const url = new URL(request.url)
							assert.equal(url.origin + url.pathname, "https://api.anthropic.com/v1/messages")
							assert.equal(request.headers.get("x-api-key"), "fixture-anthropic-key")
							return await modelResponse(request, (body) => {
								assert.equal(body.model, config.vars.MODEL_ID)
								assert.deepEqual(body.tools ?? [], [])
								const messages = JSON.stringify(body.messages)
								prompts.push(messages)
								if (messages.includes(secondPrompt)) {
									return messages.includes(firstPrompt) ? "Vancouver." : "I don't know."
								}
								return "I will remember."
							})
						} catch (error) {
							providerErrors.push(error.message)
							return new Response("Unexpected provider request.", { status: 400 })
						}
					},
				}),
			)
		const send = (session, turn, body, authorization = `Bearer ${token}`) =>
			worker.dispatchFetch(`http://starter.test/sessions/${session}/turns/${turn}`, {
				method: "POST",
				headers: { authorization },
				body,
			})
		const reply = async (session, turn, text) => {
			const response = await send(session, turn, text)
			assert.equal(response.status, 200, await response.clone().text())
			const outcome = await response.json()
			assert.deepEqual(providerErrors, [])
			if (starter === "pi-lifecycle") {
				assert.equal(outcome.status, "done", JSON.stringify(outcome))
				return outcome.text
			}
			assert.equal(outcome.ok, true, JSON.stringify(outcome))
			return outcome.reply.text
		}

		worker = start()
		assert.equal((await send("example", 1, firstPrompt, "Bearer incorrect")).status, 401)
		const unsupported = await worker.dispatchFetch(
			"http://starter.test/sessions/example/turns/1/approvals/tu_1_1",
			{
				method: "POST",
				headers: { authorization: `Bearer ${token}` },
				body: "approve",
			},
		)
		assert.equal(unsupported.status, 404)
		await unsupported.body?.cancel()
		assert.equal(prompts.length, 0)
		assert.equal(await reply("example", 1, firstPrompt), "I will remember.")
		await worker.dispose()
		worker = start()
		if (starter !== "pi") {
			assert.equal(await reply("example", 1, firstPrompt), "I will remember.")
			assert.equal(prompts.length, 1)
		}
		assert.equal(await reply("example", 2, secondPrompt), "Vancouver.")
		assert.equal(await reply("separate", 1, secondPrompt), "I don't know.")
		assert.equal(prompts.length, 3)
	} finally {
		await worker?.dispose()
		await rm(directory, { recursive: true, force: true })
		await rm(persistence, { recursive: true, force: true })
	}
}
