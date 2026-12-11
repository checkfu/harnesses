import assert from "node:assert/strict"
import { setTimeout } from "node:timers/promises"

const recoveryJob = "checkfu-opencode-receipt-recovery"

async function expectEventually(snapshot, verify, timeout) {
	const expires = Date.now() + timeout
	for (;;) {
		const state = await snapshot()
		try {
			verify(state)
			return
		} catch (error) {
			if (Date.now() >= expires) {
				throw error
			}
		}
		await setTimeout(100)
	}
}

export async function verifyOpenCodeReceipt(worker) {
	for (const mode of [
		"cold",
		"warm",
		"idle-close",
		"cold-catalog",
		"persistent-catalog",
		"pi",
		"pi-priced",
	]) {
		const url = "http://standalone.test/opencode-receipt/" + mode
		const started = await worker.dispatchFetch(url, { method: "POST" })
		assert.equal(started.status, 200, await started.clone().text())
		const receipt = await started.json()
		const snapshot = async () => {
			const response = await worker.dispatchFetch(url)
			assert.equal(response.status, 200, await response.clone().text())
			return response.json()
		}
		const settlements = mode === "idle-close" ? [] : [{ receipt, fromJob: false }]
		if (mode !== "idle-close" && mode !== "pi-priced") {
			settlements.push({ receipt, fromJob: true })
		}
		const assertSettled = (state) => {
			assert.deepEqual(state.errors, [])
			assert.equal(state.pending, false)
			assert.equal(state.modelStarts, 0)
			assert.equal(state.providerDispatches, 0)
			assert.deepEqual(state.settlements, settlements)
		}
		if (mode === "cold-catalog" || mode === "persistent-catalog") {
			await expectEventually(
				snapshot,
				(state) => {
					assertSettled(state)
					assert.equal(state.catalogBeforeSettlement, false)
					assert.equal(state.toolDiscoveries, 1)
					assert.ok(state.nextAlarm !== null && state.nextAlarm > Date.now())
					assert.ok(state.jobs.includes("opencode-wake:ses_root"))
				},
				12_000,
			)
		}
		if (mode !== "persistent-catalog") {
			await expectEventually(
				snapshot,
				(state) => {
					assertSettled(state)
					assert.ok(state.alarms > 0)
					if (mode !== "cold-catalog") {
						assert.deepEqual(state.jobs, [])
					} else {
						assert.ok(!state.jobs.includes(recoveryJob))
					}
					assert.equal(state.toolDiscoveries, mode === "cold-catalog" ? 2 : 0)
				},
				mode === "cold-catalog" ? 45_000 : 15_000,
			)
		}
		process.stdout.write("Installed receipt alarm recovered " + mode + ".\n")
	}
}
