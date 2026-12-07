import { expect, it } from "vitest"
import * as Schema from "effect/Schema"
import { HarnessPausedTurn } from "../src/Harness/TurnContract.ts"

it("keeps each parked call's permission source when a paused turn is decoded", () => {
	const call = (tool_use_id: string, permission_source: "method" | "annotation") => ({
		tool_use_id,
		awaits: "confirmation",
		name: tool_use_id,
		mcp_server_name: "docs",
		permission_source,
		input: {},
	})
	const paused = {
		ok: "paused",
		calls: [call("void_invoice", "method"), call("delete_page", "annotation")],
	}
	expect(Schema.decodeUnknownSync(HarnessPausedTurn)(paused)).toEqual(paused)
})
