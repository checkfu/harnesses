import { describe, expect, it, vi } from "vitest"
import * as Effect from "effect/Effect"
import * as Stream from "effect/Stream"
import {
	createOpenCodeNativeToolDefinitions,
	isOpenCodeNativeToolAllowed,
	openCodeReplacedCheckfuTools,
	OPENCODE_RETAINED_BUILTIN_TOOLS,
	OPENCODE_UNSUPPORTED_BUILTIN_TOOLS,
	toOpenCodeVirtualSkills,
} from "../src/Harness/OpenCodeNativeTools.ts"
import {
	createCheckfuOpenCodeEnvironmentDriver,
	createCheckfuOpenCodeWorkspaceDriver,
} from "../src/Harness/OpenCodeWorkspaceDriver.ts"
import type {
	HarnessWorkspaceNative,
	HarnessWorkspaceNativeFs,
	HarnessWorkspaceNativeFsEntry,
} from "../src/Workspace/Host.ts"

const encoder = new TextEncoder()
const decoder = new TextDecoder()

const createMemoryFs = (initial: Record<string, string> = {}): HarnessWorkspaceNativeFs => {
	const files = new Map<string, Uint8Array>()
	for (const [k, v] of Object.entries(initial)) {
		files.set(k.replace(/^\/+/u, ""), encoder.encode(v))
	}
	const hasDir = (dir: string) => {
		const prefix = dir === "" ? "" : `${dir}/`
		for (const key of files.keys()) {
			if (key.startsWith(prefix)) {
				return true
			}
		}
		return false
	}
	return {
		root: "/workspace",
		stat: async (raw) => {
			const rel = raw.replace(/^\/+/u, "").replace(/\/+$/u, "")
			if (rel === "") {
				return { type: "directory" }
			}
			const data = files.get(rel)
			if (data !== undefined) {
				return { type: "file", size: data.byteLength }
			}
			if (hasDir(rel)) {
				return { type: "directory" }
			}
			return undefined
		},
		readBytes: async (raw) => {
			const rel = raw.replace(/^\/+/u, "")
			const data = files.get(rel)
			if (data === undefined) {
				throw new Error(`ENOENT: ${rel}`)
			}
			return data
		},
		writeBytes: async (raw, content) => {
			files.set(raw.replace(/^\/+/u, ""), new Uint8Array(content))
		},
		deleteFile: async (raw) => {
			files.delete(raw.replace(/^\/+/u, ""))
		},
		listDir: async (raw) => {
			const dir = raw.replace(/^\/+/u, "").replace(/\/+$/u, "")
			const prefix = dir === "" ? "" : `${dir}/`
			const seen = new Map<string, HarnessWorkspaceNativeFsEntry>()
			for (const [key, data] of files.entries()) {
				if (!key.startsWith(prefix)) {
					continue
				}
				const rest = key.slice(prefix.length)
				const slash = rest.indexOf("/")
				if (slash === -1) {
					seen.set(rest, { name: rest, type: "file", size: data.byteLength })
				} else {
					const name = rest.slice(0, slash)
					if (!seen.has(name)) {
						seen.set(name, { name, type: "directory" })
					}
				}
			}
			return [...seen.values()]
		},
	}
}

const textOf = (result: { readonly content: ReadonlyArray<{ readonly text: string }> }) =>
	result.content.map((part) => part.text).join("\n")

describe("OpenCode native tools", () => {
	it("registers read, write, edit, patch, glob, grep, shell, and gates web tools by capability", async () => {
		const fs = createMemoryFs({
			"src/hello.ts": "export const greet = () => 'hello'\nexport const bye = () => 'bye'\n",
			"README.md": "# Demo\nHello workspace\n",
		})
		const shellExec = vi.fn(
			async (req: { readonly command: string; readonly timeoutMs: number }) => ({
				exitCode: 0,
				stdout: `ran:${req.command}:${req.timeoutMs}`,
				stderr: "",
			}),
		)
		const webFetch = vi.fn(async ({ url }: { readonly url: string }) => ({
			url,
			statusCode: 200,
			contentType: "text/plain",
			body: "egress-ok",
		}))

		// Limited networking: web.fetch allowed through egress, web.search omitted (C15)
		const limitedTools = createOpenCodeNativeToolDefinitions({
			cwd: "/workspace",
			fs,
			shell: { defaultTimeoutMs: 30_000, maxTimeoutMs: 60_000, exec: shellExec },
			web: { fetch: webFetch },
		})
		const byName = new Map(limitedTools.map((tool) => [tool.name, tool]))
		expect([...byName.keys()].sort()).toEqual([
			"edit",
			"glob",
			"grep",
			"patch",
			"read",
			"shell",
			"webfetch",
			"write",
		])
		expect(byName.has("websearch")).toBe(false)

		const signal = new AbortController().signal

		// read file with line numbers
		const readOut = await byName
			.get("read")!
			.execute({ filePath: "/workspace/src/hello.ts" }, { signal })
		expect(textOf(readOut)).toContain("00001| export const greet = () => 'hello'")

		// read directory listing
		const dirOut = await byName.get("read")!.execute({ filePath: "/workspace" }, { signal })
		expect(textOf(dirOut)).toContain("README.md")
		expect(textOf(dirOut)).toContain("src/")

		// write + read back
		await byName
			.get("write")!
			.execute({ filePath: "notes/todo.txt", content: "alpha\nbeta\n" }, { signal })
		const written = decoder.decode(await fs.readBytes("notes/todo.txt"))
		expect(written).toBe("alpha\nbeta\n")

		// edit exact match
		await byName
			.get("edit")!
			.execute({ filePath: "notes/todo.txt", oldString: "beta", newString: "gamma" }, { signal })
		expect(decoder.decode(await fs.readBytes("notes/todo.txt"))).toBe("alpha\ngamma\n")

		// patch add + update + delete
		const patchRes = await byName.get("patch")!.execute(
			{
				patchText: [
					"*** Begin Patch",
					"*** Add File: src/new.ts",
					"+export const added = 1",
					"*** Update File: src/hello.ts",
					"@@",
					"-export const greet = () => 'hello'",
					"+export const greet = () => 'hi'",
					"*** Delete File: notes/todo.txt",
					"*** End Patch",
				].join("\n"),
			},
			{ signal },
		)
		expect(textOf(patchRes)).toContain("A src/new.ts")
		expect(textOf(patchRes)).toContain("M src/hello.ts")
		expect(textOf(patchRes)).toContain("D notes/todo.txt")
		expect(decoder.decode(await fs.readBytes("src/hello.ts"))).toContain("'hi'")
		expect(await fs.stat("notes/todo.txt")).toBeUndefined()

		// glob
		const globRes = await byName.get("glob")!.execute({ pattern: "**/*.ts" }, { signal })
		expect(textOf(globRes)).toContain("src/hello.ts")
		expect(textOf(globRes)).toContain("src/new.ts")

		// grep
		const grepRes = await byName
			.get("grep")!
			.execute({ pattern: "added = 1", include: "*.ts" }, { signal })
		expect(textOf(grepRes)).toContain("src/new.ts:1: export const added = 1")

		// shell clamps timeout to maxTimeoutMs
		const shellRes = await byName
			.get("shell")!
			.execute({ command: "echo hi", timeout: 999_999 }, { signal })
		expect(textOf(shellRes)).toBe("ran:echo hi:60000")

		// webfetch routes through native.web.fetch
		const fetchRes = await byName
			.get("webfetch")!
			.execute({ url: "https://example.test/doc" }, { signal })
		expect(textOf(fetchRes)).toContain("egress-ok")
		expect(webFetch).toHaveBeenCalledWith({ url: "https://example.test/doc" }, signal)
	})

	it("registers websearch only when native.web.search is enabled (unrestricted networking)", async () => {
		const search = vi.fn(async ({ query }: { readonly query: string }) => ({
			sources: [{ url: "https://docs.test/1", title: "Doc 1", snippet: `Hit for ${query}` }],
		}))
		const tools = createOpenCodeNativeToolDefinitions({
			web: { search },
		})
		expect(tools.map((t) => t.name)).toEqual(["websearch"])
		const res = await tools[0]!.execute(
			{ query: "checkfu", numResults: 3 },
			{ signal: new AbortController().signal },
		)
		expect(textOf(res)).toContain("Doc 1")
		expect(textOf(res)).toContain("Hit for checkfu")
		expect(search).toHaveBeenCalledWith({ query: "checkfu", maxResults: 3 }, expect.anything())
	})

	it("blocks path traversal outside workspace root", async () => {
		const tools = createOpenCodeNativeToolDefinitions({
			cwd: "/workspace",
			fs: createMemoryFs({ "a.txt": "ok" }),
		})
		const readTool = tools.find((t) => t.name === "read")!
		await expect(
			readTool.execute({ filePath: "../../etc/passwd" }, { signal: new AbortController().signal }),
		).rejects.toThrow("Path escapes workspace root")
	})

	it("maps Checkfu skills to OpenCode virtual Skill.Info records without filesystem scanning", () => {
		const virtual = toOpenCodeVirtualSkills([
			{
				name: "deploy-check",
				description: "Verify release readiness",
				whenToUse: "before shipping",
				content: "# Deploy Check\nRun smoke tests.",
			},
			{
				name: "custom-path",
				description: "Explicit path",
				path: "/mnt/skills/custom/SKILL.md",
				content: "body",
			},
		])
		expect(virtual).toEqual([
			{
				id: "checkfu:deploy-check",
				name: "deploy-check",
				description: "Verify release readiness (When to use: before shipping)",
				path: "/mnt/skills/deploy-check/SKILL.md",
				content: "# Deploy Check\nRun smoke tests.",
			},
			{
				id: "checkfu:custom-path",
				name: "custom-path",
				description: "Explicit path",
				path: "/mnt/skills/custom/SKILL.md",
				content: "body",
			},
		])
	})

	it("keeps unsupported OpenCode built-ins separated from retained workerd built-ins", () => {
		expect(OPENCODE_RETAINED_BUILTIN_TOOLS.has("todowrite")).toBe(true)
		expect(OPENCODE_RETAINED_BUILTIN_TOOLS.has("skill")).toBe(true)
		for (const dropped of [
			"generate_image",
			"generate_video",
			"question",
			"subagent",
			"websearch",
		]) {
			expect(OPENCODE_UNSUPPORTED_BUILTIN_TOOLS.has(dropped)).toBe(true)
			expect(OPENCODE_RETAINED_BUILTIN_TOOLS.has(dropped)).toBe(false)
		}
	})

	it("never replaces Checkfu ls or delete and respects always_ask builtin overrides", () => {
		const fs = createMemoryFs({ "a.txt": "ok" })
		const defs = createOpenCodeNativeToolDefinitions({
			cwd: "/workspace",
			fs,
			shell: { exec: async () => ({ exitCode: 0, stdout: "", stderr: "" }) },
		})
		const builtins = {
			tools: {
				bash: { enabled: false },
				write: { policy: "always_ask" as const },
			},
		}
		const activeNative = new Set(
			defs.filter((tool) => isOpenCodeNativeToolAllowed(builtins, tool.name)).map((t) => t.name),
		)
		expect(activeNative.has("shell")).toBe(false)
		expect(activeNative.has("write")).toBe(false)
		expect(activeNative.has("read")).toBe(true)

		const replaced = openCodeReplacedCheckfuTools(activeNative, new Set(["todowrite"]))
		// OpenCode exposes neither ls nor delete natively, so Checkfu's tools remain available.
		expect(replaced.has("ls")).toBe(false)
		expect(replaced.has("delete")).toBe(false)
		// Active native tools replace their Checkfu counterparts (including aliases find/todo_write).
		expect(replaced.has("read")).toBe(true)
		expect(replaced.has("find")).toBe(true)
		expect(replaced.has("grep")).toBe(true)
		expect(replaced.has("todo_write")).toBe(true)
		// Disabled or always_ask tools are not marked replaced so Checkfu's always_ask tool stays offered.
		expect(replaced.has("write")).toBe(false)
		expect(replaced.has("bash")).toBe(false)
		// Unconfigured web/skill tools are not marked replaced.
		expect(replaced.has("web_fetch")).toBe(false)
		expect(replaced.has("web_search")).toBe(false)
		expect(replaced.has("skill")).toBe(false)
	})
})

describe("OpenCode WorkspaceDriver & EnvironmentDriver adapter", () => {
	it("backs FilesImpl operations directly with Workspace DO fs and spawner with SandboxMachine shell", async () => {
		const fs = createMemoryFs({ "src/app.ts": "0123456789" })
		const native: HarnessWorkspaceNative = {
			cwd: "/workspace",
			fs,
			shell: {
				exec: async ({ command, cwd }) => ({
					exitCode: 0,
					stdout: `${cwd}:${command}`,
					stderr: "",
				}),
			},
		}
		const workspaceDriver = createCheckfuOpenCodeWorkspaceDriver(native)
		const created = await Effect.runPromise(workspaceDriver.create({ workspaceID: "ws_1" }))
		expect(created.binding).toEqual({
			provider: "checkfu",
			workspaceID: "ws_1",
			root: "/workspace",
		})
		const env = await Effect.runPromise(
			workspaceDriver.connect({ workspaceID: "ws_1", binding: created.binding }),
		)
		expect(env.overrides).toBeDefined()

		// Range read
		const ranged = await Effect.runPromise(
			env.overrides!.read("/workspace/src/app.ts", { offset: 2, length: 4 }),
		)
		expect(decoder.decode(ranged.bytes)).toBe("2345")
		expect(ranged.info.size).toBe(10)

		// Append + move + remove
		await Effect.runPromise(env.overrides!.append("src/app.ts", encoder.encode("AB")))
		await Effect.runPromise(env.overrides!.move("src/app.ts", "src/moved.ts"))
		const moved = await Effect.runPromise(env.overrides!.read("src/moved.ts"))
		expect(decoder.decode(moved.bytes)).toBe("0123456789AB")

		// Spawner routes to SandboxMachine shell
		const handle = await Effect.runPromise(
			env.spawner.spawn({ command: "sh", args: ["-c", "ls -la"], cwd: "/workspace" }),
		)
		expect(await Effect.runPromise(handle.exitCode)).toBe(0)
		const chunks = await Effect.runPromise(Stream.runCollect(handle.stdout))
		expect(chunks.map((c) => decoder.decode(c)).join("")).toBe("/workspace:ls -la")

		// suspendForIdle and destroy are safe no-ops
		await Effect.runPromise(
			workspaceDriver.suspendForIdle({ workspaceID: "ws_1", binding: created.binding }),
		)
		await Effect.runPromise(
			workspaceDriver.destroy({ workspaceID: "ws_1", binding: created.binding }),
		)

		// Direct environment driver helper works identically
		const directEnv = createCheckfuOpenCodeEnvironmentDriver(native)
		const entries = await Effect.runPromise(directEnv.overrides!.list("src"))
		expect(entries).toEqual([{ name: "moved.ts", type: "file" }])
	})
})
