import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { cp, mkdtemp, readFile, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { convertV4MiniflareOptions, Miniflare } from "miniflare"
import { modelResponse } from "./messages.mjs"

const token = "fixture-session-token"
const endpoint = "https://custom-harness.test/step"
const endpointToken = "fixture-endpoint-token"
const reportPrompt = "Read the service report."
const reportTurn = "/sessions/example/turns/1"
const readCall = {
	version: 2,
	type: "tool_call",
	id: "read-report",
	name: "read",
	arguments: { path: "/report" },
}

const customResponse = async (request, requests) => {
	assert.equal(request.url, endpoint)
	assert.equal(request.headers.get("authorization"), `Bearer ${endpointToken}`)
	assert.equal(request.headers.get("x-api-key"), null)
	requests.push(request.method)
	if (request.method === "GET") {
		return Response.json({ versions: [2] })
	}
	assert.equal(request.method, "POST")
	const step = await request.json()
	assert.equal(step.version, 2)
	assert.equal(step.input, reportPrompt)
	assert.deepEqual(
		step.tools.map(({ name }) => name),
		["read"],
	)
	if (step.step === 1) {
		assert.deepEqual(step.tool_results, [])
		return Response.json(readCall)
	}
	assert.equal(step.step, 2)
	assert.deepEqual(step.tool_results, [
		{
			id: readCall.id,
			name: readCall.name,
			arguments: readCall.arguments,
			text: "The service is healthy.",
			is_error: false,
		},
	])
	return Response.json({ version: 2, type: "reply", text: "Approved report read." })
}

const post = (worker, path, body, authorization = `Bearer ${token}`) =>
	worker.dispatchFetch(`http://starter.test${path}`, {
		method: "POST",
		headers: { authorization },
		body,
	})

const verifyCustomSession = async (start, requests, providerErrors) => {
	let worker = start(null)
	try {
		assert.equal((await post(worker, reportTurn, reportPrompt)).status, 401)
		await worker.dispose()
		for (const invalid of [
			{ HARNESS_ENDPOINT: "http://custom-harness.test/step" },
			{ HARNESS_TOKEN: "" },
		]) {
			worker = start(token, invalid)
			assert.equal((await post(worker, reportTurn, reportPrompt)).status, 503)
			await worker.dispose()
		}
		worker = start()
		assert.equal((await post(worker, reportTurn, reportPrompt, "Bearer incorrect")).status, 401)
		assert.deepEqual(requests, [])
		const first = await post(worker, reportTurn, reportPrompt)
		assert.equal(first.status, 200)
		const paused = await first.json()
		assert.deepEqual(providerErrors, [])
		assert.equal(paused.ok, "paused", JSON.stringify(paused))
		const approval = paused.calls[0].approval_path
		assert.equal(typeof approval, "string")
		assert.deepEqual(requests, ["GET", "POST"])
		await worker.dispose()
		worker = start()
		assert.equal(
			(await post(worker, approval.replace("/turns/1/", "/turns/2/"), "approve")).status,
			404,
		)
		assert.deepEqual(requests, ["GET", "POST"])
		const accepted = await post(worker, approval, "approve")
		assert.equal(accepted.status, 200)
		assert.deepEqual(await accepted.json(), { status: "delivered" })
		const completed = await (await post(worker, reportTurn, reportPrompt)).json()
		assert.deepEqual(providerErrors, [])
		assert.equal(completed.ok, true, JSON.stringify(completed))
		assert.equal(completed.reply.text, "Approved report read.")
		const retry = await post(worker, approval, "approve")
		assert.equal(retry.status, 200)
		assert.deepEqual(await retry.json(), { status: "delivered" })
		assert.equal((await post(worker, approval, "deny")).status, 409)
		assert.deepEqual(await (await post(worker, reportTurn, reportPrompt)).json(), completed)
		assert.deepEqual(requests, ["GET", "POST", "POST"])
	} finally {
		await worker.dispose()
	}
}

const firstPrompt = "Remember my city is Vancouver."
const secondPrompt = "What is my city?"

const starterConfigs = {
	pi: "wrangler.json",
	"pi-lifecycle": "wrangler.lifecycle.json",
	deepseek: "wrangler.deepseek.json",
	opencode: "wrangler.opencode.json",
	custom: "wrangler.custom.json",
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
		const requests = []
		const start = (sessionToken = token, bindings = {}) =>
			new Miniflare(
				convertV4MiniflareOptions({
					compatibilityDate: config.compatibility_date,
					compatibilityFlags: config.compatibility_flags,
					modulesRoot: build,
					modules,
					bindings: {
						...config.vars,
						...(starter === "custom"
							? { HARNESS_ENDPOINT: endpoint, HARNESS_TOKEN: endpointToken }
							: starter === "deepseek"
								? {
										DEEPSEEK_API_KEY: "fixture-deepseek-key",
										DEEPSEEK_BASE_URL: "https://provider.deepseek.test",
									}
								: { ANTHROPIC_API_KEY: "fixture-anthropic-key" }),
						...(sessionToken === null ? {} : { SESSION_TOKEN: sessionToken }),
						...bindings,
					},
					durableObjects: { SESSIONS: { className: "Session", useSQLite: true } },
					resourcePersistencePath: persistence,
					outboundService: async (request) => {
						try {
							if (starter === "custom") {
								return await customResponse(request, requests)
							}
							const url = new URL(request.url)
							if (starter === "deepseek") {
								assert.equal(
									url.origin + url.pathname,
									"https://provider.deepseek.test/v1/messages",
								)
								assert.equal(request.headers.get("x-api-key"), "fixture-deepseek-key")
							} else {
								assert.equal(url.origin + url.pathname, "https://api.anthropic.com/v1/messages")
								assert.equal(request.headers.get("x-api-key"), "fixture-anthropic-key")
							}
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
		if (starter === "custom") {
			await verifyCustomSession(start, requests, providerErrors)
			return
		}
		const send = (session, turn, body, authorization) =>
			post(worker, `/sessions/${session}/turns/${turn}`, body, authorization)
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
