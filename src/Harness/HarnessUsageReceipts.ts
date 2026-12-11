import type { ModelUsageRecorder } from "../Pi/ModelUsageCalls.ts"
import { makeDeepSeekReceipts } from "./DeepSeek/RequestUsage.ts"
import {
	SUBAGENT_RECEIPT_PREFIX,
	makeKeyedProviderUsageReceipts,
	makeProviderUsageReceipts,
} from "./ProviderUsageReceipts.ts"
import type { KeyedModelReceiptStorage } from "./ProviderUsageReceipts.ts"

export const makeHarnessUsageReceipts = (
	storage: KeyedModelReceiptStorage,
	record: ModelUsageRecorder,
) => {
	const deepSeek = makeDeepSeekReceipts(storage, record)
	const custom = makeProviderUsageReceipts(storage, "custom-pending-model-receipt", record)
	const openCode = makeProviderUsageReceipts(
		storage,
		"checkfu/opencode/pending-model-receipt",
		record,
	)
	const subagent = makeKeyedProviderUsageReceipts(storage, SUBAGENT_RECEIPT_PREFIX, record)
	return {
		deepSeek,
		custom,
		openCode,
		subagent,
		recover: async () => {
			await Promise.all([deepSeek.recover(), custom.recover(), subagent.recover()])
		},
	}
}
