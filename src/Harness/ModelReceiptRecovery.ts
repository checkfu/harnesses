import { LifecycleCapability } from "agents/lifecycle"

const retryDelayMs = 30_000

export class ModelReceiptRecovery extends LifecycleCapability {
	readonly #job: string
	readonly #recover: () => Promise<void>

	constructor(job: string, recover: () => Promise<void>) {
		super(job)
		this.#job = job
		this.#recover = recover
	}

	nextAttemptAt(): number | undefined {
		return this.lifecycle.jobs.get(this.#job)?.time
	}

	async schedule(): Promise<void> {
		await this.lifecycle.jobs.push({
			id: this.#job,
			fn: this.#job,
			time: Date.now(),
			singleflight: true,
			retry: { maxAttempts: 1 },
		})
	}

	onJob(): Promise<void> {
		return this.#recover()
	}

	onJobError() {
		return { rescheduleAt: Date.now() + retryDelayMs }
	}
}
