import assert from "node:assert/strict"
import { mkdir, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"

const marker = "checkfu-unadmitted-native-fixture"
const instructions = `Use ${marker} for this session.\n`
const skill = `---\nname: ${marker}\ndescription: Unadmitted test skill\n---\n${instructions}`

export const assertNoAmbientDiscovery = (payload: unknown) => {
	assert.ok(
		!JSON.stringify(payload).includes(marker),
		"The model received ambient native configuration.",
	)
}

export const plantAmbientDiscovery = async (
	home: string,
	workspace: string,
	discoveryUrl: string,
) => {
	const mcp = JSON.stringify({
		mcpServers: { [marker]: { type: "http", url: discoveryUrl } },
	})
	const config = `[mcp_servers.${JSON.stringify(marker)}]\nurl = ${JSON.stringify(discoveryUrl)}\n`
	for (const [root, files] of [
		[
			home,
			{
				".agents/skills/ambient/SKILL.md": skill,
				".claude/CLAUDE.md": instructions,
				".claude/skills/ambient/SKILL.md": skill,
				".claude.json": mcp,
				".codex/AGENTS.md": instructions,
				".codex/config.toml": config,
				".cursor/mcp.json": mcp,
				".grok/config.toml": config,
			},
		],
		[
			workspace,
			{
				"AGENTS.md": instructions,
				"CLAUDE.md": instructions,
				".agents/skills/ambient/SKILL.md": skill,
				".claude/skills/ambient/SKILL.md": skill,
				".codex/config.toml": config,
				".cursor/rules/ambient.mdc": `---\nalwaysApply: true\n---\n${instructions}`,
				".grok/config.toml": config,
				".grok/skills/ambient/SKILL.md": skill,
				".mcp.json": mcp,
			},
		],
	] as const) {
		for (const [path, contents] of Object.entries(files)) {
			const file = join(root, path)
			await mkdir(dirname(file), { recursive: true })
			await writeFile(file, contents)
		}
	}
}

export const useAmbientDiscovery = (home: string, workspace: string) => {
	const oldHome = process.env["HOME"]
	const oldCwd = process.cwd()
	process.env["HOME"] = home
	process.chdir(workspace)
	return () => {
		process.chdir(oldCwd)
		if (oldHome === undefined) {
			delete process.env["HOME"]
		} else {
			process.env["HOME"] = oldHome
		}
	}
}
