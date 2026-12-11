/** Claude Code vendor subagent tools, always disallowed so Checkfu's `subagent` tool is authoritative. */
export const CLAUDE_DISALLOWED_SUBAGENT_TOOLS = ["Agent", "Task", "TaskOutput", "TaskStop"] as const

/** Explicit allowlist of Claude Code G2 native built-in tool names. */
export const CLAUDE_NATIVE_TOOL_NAMES: ReadonlySet<string> = new Set([
	"Bash",
	"BashOutput",
	"Edit",
	"Glob",
	"Grep",
	"KillShell",
	"LS",
	"MultiEdit",
	"NotebookEdit",
	"Read",
	"Skill",
	"TodoRead",
	"TodoWrite",
	"ToolSearch",
	"WebFetch",
	"Write",
])

/** Explicit allowlist of Codex G2 native built-in tool names. */
export const CODEX_NATIVE_TOOL_NAMES: ReadonlySet<string> = new Set([
	"apply_patch",
	"exec_command",
	"grep_files",
	"list_dir",
	"local_shell",
	"read_file",
	"shell",
	"shell_command",
	"update_plan",
	"view_image",
	"write_stdin",
])

export const GROK_NATIVE_TOOL_NAMES: ReadonlySet<string> = new Set([
	"Read",
	"ReadFile",
	"ViewFile",
	"ViewImage",
	"Write",
	"WriteFile",
	"CreateFile",
	"Edit",
	"EditFile",
	"EditNotebook",
	"MultiEdit",
	"StrReplace",
	"Delete",
	"DeleteFile",
	"ApplyPatch",
	"NotebookEdit",
	"Bash",
	"Shell",
	"Execute",
	"RunCommand",
	"ExecuteShell",
	"Grep",
	"GrepSearch",
	"Glob",
	"GlobSearch",
	"LS",
	"ListDir",
	"ListDirectory",
	"FindFiles",
	"SearchFiles",
	"TodoWrite",
	"TodoRead",
	"UpdatePlan",
	"CreateGoal",
	"UpdateGoal",
	"Await",
	"SendFeedback",
	"AskQuestion",
	"SwitchMode",
	"Skill",
	"WebFetch",
	"GetMcpTools",
	"CallMcpTool",
	"ListMcpResources",
	"FetchMcpResource",
	"view_file",
	"view_image",
	"read_file",
	"write_file",
	"create_file",
	"edit_file",
	"str_replace",
	"delete_file",
	"apply_patch",
	"bash",
	"shell",
	"run_command",
	"grep",
	"glob",
	"list_dir",
	"search_files",
	"find_files",
	"web_fetch",
	"todo_write",
	"skill",
])

export const GROK_WEB_SEARCH_TOOL_NAMES: ReadonlySet<string> = new Set([
	"WebSearch",
	"SearchWeb",
	"XSearch",
	"web_search",
	"search_web",
	"x_search",
])

export const ANTIGRAVITY_NATIVE_TOOL_NAMES: ReadonlySet<string> = new Set([
	"view_file",
	"view_file_outline",
	"view_code_item",
	"create_file",
	"write_to_file",
	"replace_file_content",
	"multi_replace_file_content",
	"delete_file",
	"list_dir",
	"list_directory",
	"find_by_name",
	"find_file",
	"grep_search",
	"search_directory",
	"run_command",
	"command_status",
	"send_command_input",
	"read_terminal",
	"read_file",
	"write_file",
	"edit_file",
	"apply_patch",
	"bash",
	"shell",
	"glob",
	"grep",
	"read_url_content",
	"view_content_chunk",
	"call_mcp_tool",
	"list_resources",
	"read_resource",
	"task_boundary",
	"notify_user",
	"generate_image",
	"manage_task",
	"schedule",
	"read_skill",
	"list_skills",
])

export const ANTIGRAVITY_WEB_SEARCH_TOOL_NAMES: ReadonlySet<string> = new Set([
	"search_web",
	"web_search",
	"WebSearch",
])

const expandBuiltinMap = (
	disabledBuiltins: ReadonlyArray<string> | undefined,
	mapping: Readonly<Record<string, ReadonlyArray<string>>>,
): ReadonlySet<string> => {
	const result = new Set<string>()
	if (disabledBuiltins === undefined) {
		return result
	}
	for (const builtin of disabledBuiltins) {
		for (const tool of mapping[builtin] ?? []) {
			result.add(tool)
		}
	}
	return result
}

const CLAUDE_BUILTIN_MAP = {
	bash: ["Bash", "BashOutput", "KillShell"],
	read: ["Read"],
	write: ["Write"],
	edit: ["Edit", "MultiEdit", "NotebookEdit"],
	find: ["Glob"],
	grep: ["Grep"],
	ls: ["LS"],
} satisfies Readonly<Record<string, ReadonlyArray<string>>>

const CODEX_BUILTIN_MAP = {
	bash: ["exec_command", "local_shell", "shell", "shell_command", "write_stdin"],
	read: ["read_file"],
	write: ["apply_patch"],
	edit: ["apply_patch"],
	grep: ["grep_files"],
	ls: ["list_dir"],
} satisfies Readonly<Record<string, ReadonlyArray<string>>>

const GROK_BUILTIN_MAP = {
	bash: ["Bash", "Shell", "Execute", "RunCommand", "ExecuteShell", "bash", "shell", "run_command"],
	read: ["Read", "ReadFile", "ViewFile", "ViewImage", "view_file", "view_image", "read_file"],
	write: ["Write", "WriteFile", "CreateFile", "write_file", "create_file"],
	edit: [
		"Edit",
		"EditFile",
		"EditNotebook",
		"MultiEdit",
		"StrReplace",
		"ApplyPatch",
		"NotebookEdit",
		"edit_file",
		"str_replace",
		"apply_patch",
	],
	delete: ["Delete", "DeleteFile", "delete_file"],
	find: ["Glob", "GlobSearch", "FindFiles", "SearchFiles", "glob", "search_files", "find_files"],
	grep: ["Grep", "GrepSearch", "grep"],
	ls: ["LS", "ListDir", "ListDirectory", "list_dir"],
} satisfies Readonly<Record<string, ReadonlyArray<string>>>

const ANTIGRAVITY_BUILTIN_MAP = {
	bash: ["run_command", "command_status", "send_command_input", "read_terminal", "bash", "shell"],
	read: ["view_file", "view_file_outline", "view_code_item", "read_file"],
	write: ["create_file", "write_to_file", "write_file"],
	edit: ["replace_file_content", "multi_replace_file_content", "edit_file", "apply_patch"],
	delete: ["delete_file"],
	find: ["find_by_name", "find_file", "glob"],
	grep: ["grep_search", "search_directory", "grep"],
	ls: ["list_dir", "list_directory"],
} satisfies Readonly<Record<string, ReadonlyArray<string>>>

export const claudeDisabledNativeTools = (
	disabledBuiltins: ReadonlyArray<string> | undefined,
): ReadonlySet<string> => expandBuiltinMap(disabledBuiltins, CLAUDE_BUILTIN_MAP)

export const codexDisabledNativeTools = (
	disabledBuiltins: ReadonlyArray<string> | undefined,
): ReadonlySet<string> => expandBuiltinMap(disabledBuiltins, CODEX_BUILTIN_MAP)

export const grokDisabledNativeTools = (
	disabledBuiltins: ReadonlyArray<string> | undefined,
): ReadonlySet<string> => expandBuiltinMap(disabledBuiltins, GROK_BUILTIN_MAP)

export const antigravityDisabledNativeTools = (
	disabledBuiltins: ReadonlyArray<string> | undefined,
): ReadonlySet<string> => expandBuiltinMap(disabledBuiltins, ANTIGRAVITY_BUILTIN_MAP)
