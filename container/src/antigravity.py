import asyncio
import base64
import json
import os
import signal
import sys
import urllib.request

from google.antigravity import Agent, LocalOpenAIAgentConfig, types

try:
    from google.antigravity.hooks import policy as antigravity_policy
except Exception:
    antigravity_policy = None

CHECKFU_MCP_TOOL_NAMES = {"call_mcp_tool", "read_resource", "list_resources"}
WEB_SEARCH_TOOL_CANDIDATES = ("search_web", "web_search", "google_search")


def _is_checkfu_mcp_tool(name, server_name=None):
    return (
        server_name == "checkfu"
        or name in CHECKFU_MCP_TOOL_NAMES
        or name.startswith("mcp_checkfu_")
        or name.startswith("mcp__checkfu__")
    )


def _to_json_object(value):
    if isinstance(value, dict):
        return value
    if isinstance(value, str):
        try:
            parsed = json.loads(value)
            if isinstance(parsed, dict):
                return parsed
        except Exception:
            pass
    return {}


def _serialize_output(value):
    if value is None:
        return ""
    if isinstance(value, str):
        return value
    try:
        return json.dumps(value, ensure_ascii=False)
    except Exception:
        return str(value)


def _report_observed_tool(request, entry):
    url = request.get("observed_tool_url")
    token = request.get("observed_tool_token")
    if not url or not token:
        return
    try:
        data = json.dumps(entry, ensure_ascii=False).encode("utf-8")
        req = urllib.request.Request(
            url,
            data=data,
            headers={
                "Authorization": f"Bearer {token}",
                "Content-Type": "application/json",
            },
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=2):
            pass
    except Exception:
        pass


def _valid_disabled_tools(candidates):
    accepted = []
    for name in candidates:
        try:
            types.CapabilitiesConfig(disabled_tools=[name])
            accepted.append(name)
        except Exception:
            pass
    return accepted


def _build_config(request, conversation_id):
    native_mode = bool(request.get("native_mode", False))
    allow_web_search = bool(request.get("allow_web_search", False))
    state_directory = request["state_directory"]
    save_directory = request.get("save_directory") or os.path.join(state_directory, "saves")
    os.makedirs(state_directory, exist_ok=True)
    os.makedirs(save_directory, exist_ok=True)

    mcp_servers = []
    mcp_url = request.get("mcp_url")
    if mcp_url:
        mcp_servers.append(
            types.McpStreamableHttpServer(
                name="checkfu",
                force_all_tools_eager=not request.get("lazy_tools", False),
                url=mcp_url,
                headers={"Authorization": "Bearer " + request.get("mcp_token", "")},
            )
        )

    if native_mode:
        candidates = [] if allow_web_search else list(WEB_SEARCH_TOOL_CANDIDATES)
        extra = request.get("disabled_tools_extra") or []
        for name in extra:
            if isinstance(name, str) and name not in candidates:
                candidates.append(name)
        disabled = _valid_disabled_tools(candidates) if candidates else []
        capabilities_kwargs = {
            "agent_behavior": "autonomous",
            "enable_subagents": False,
            "mcp_max_output_bytes": request.get("max_mcp_output_bytes"),
        }
        if disabled:
            capabilities_kwargs["disabled_tools"] = disabled
        capabilities = types.CapabilitiesConfig(**capabilities_kwargs)
    else:
        capabilities = types.CapabilitiesConfig(
            agent_behavior="autonomous",
            enable_subagents=False,
            enabled_tools=[],
            mcp_max_output_bytes=request.get("max_mcp_output_bytes"),
        )

    config_kwargs = {
        "model": request["model"],
        "base_url": request["model_url"],
        "system_instructions": request["instructions"],
        "app_data_dir": state_directory,
        "save_dir": save_directory,
        "capabilities": capabilities,
        "mcp_servers": mcp_servers,
    }
    if native_mode and antigravity_policy is not None:
        config_kwargs["policies"] = [
            *(antigravity_policy.deny(name) for name in disabled),
            antigravity_policy.allow_all(),
        ]
    skills_paths = request.get("skills_paths")
    if native_mode and skills_paths:
        existing_skills = [p for p in skills_paths if os.path.isdir(p)]
        if existing_skills:
            config_kwargs["skills_paths"] = existing_skills
    if native_mode and conversation_id:
        config_kwargs["conversation_id"] = conversation_id
        continuation_enum = getattr(types, "SessionContinuationMode", None)
        if continuation_enum is not None:
            for attr in ("RESUME", "CREATE_OR_RESUME", "CONTINUE"):
                mode = getattr(continuation_enum, attr, None)
                if mode is not None:
                    config_kwargs["session_continuation_mode"] = mode
                    break

    workspace_dir = request.get("workspace_dir")
    if native_mode and workspace_dir:
        try:
            return LocalOpenAIAgentConfig(**config_kwargs, workspaces=[workspace_dir])
        except Exception:
            workspace_cls = getattr(types, "Workspace", None)
            if workspace_cls is not None:
                try:
                    return LocalOpenAIAgentConfig(
                        **config_kwargs, workspaces=[workspace_cls(path=workspace_dir)]
                    )
                except Exception:
                    pass
    return LocalOpenAIAgentConfig(**config_kwargs)


async def _run_once(request, conversation_id, state):
    native_mode = bool(request.get("native_mode", False))
    config = _build_config(request, conversation_id)
    observed_tools = []
    pending = {}
    ignored_call_ids = set()
    tool_seq = 0
    tool_result_type = getattr(types, "ToolResult", None)

    try:
        async with Agent(config) as agent:
            prompt = request["prompt"]
            images = request.get("images", [])
            if images:
                prompt = [
                    prompt,
                    *[
                        types.Image(
                            data=base64.b64decode(image["data"], validate=True),
                            mime_type=image["media_type"],
                        )
                        for image in images
                    ],
                ]
            response = await agent.chat(prompt)
            chunks = []
            characters = 0
            async for chunk in response.chunks:
                if isinstance(chunk, types.ToolCall):
                    state["activity"] = True
                    chunks.clear()
                    characters = 0
                    if native_mode:
                        tool_seq += 1
                        call_id = str(
                            getattr(chunk, "id", None)
                            or getattr(chunk, "call_id", None)
                            or f"ag_{tool_seq}"
                        )
                        name = str(getattr(chunk, "name", None) or "tool")
                        server_name = getattr(chunk, "server_name", None)
                        if _is_checkfu_mcp_tool(name, server_name):
                            ignored_call_ids.add(call_id)
                        else:
                            raw_args = getattr(chunk, "args", None)
                            if raw_args is None:
                                raw_args = getattr(chunk, "arguments", None)
                            pending[call_id] = {
                                "id": call_id,
                                "name": name,
                                "input": _to_json_object(raw_args),
                            }
                elif native_mode and tool_result_type is not None and isinstance(chunk, tool_result_type):
                    state["activity"] = True
                    call_id = str(getattr(chunk, "id", None) or getattr(chunk, "call_id", None) or "")
                    started = pending.pop(call_id, None)
                    name = (
                        started["name"]
                        if started is not None
                        else str(getattr(chunk, "name", None) or "tool")
                    )
                    server_name = getattr(chunk, "server_name", None)
                    if call_id not in ignored_call_ids and not _is_checkfu_mcp_tool(name, server_name):
                        output = _serialize_output(
                            getattr(chunk, "output", getattr(chunk, "result", getattr(chunk, "content", "")))
                        )
                        is_error = bool(getattr(chunk, "is_error", False))
                        entry = {
                            "id": call_id or f"ag_{len(observed_tools) + 1}",
                            "name": name,
                            "input": started["input"] if started is not None else {},
                            "output": output,
                            "isError": is_error,
                        }
                        observed_tools.append(entry)
                        _report_observed_tool(request, entry)
                elif isinstance(chunk, types.Text):
                    state["activity"] = True
                    part = chunk.text[: 131072 - characters]
                    if part:
                        chunks.append(part)
                        characters += len(part)
            if response.stop_reason != types.StopReason.UNSPECIFIED:
                raise RuntimeError("Antigravity did not finish the Checkfu step.")
            for remaining in list(pending.values()):
                pending.pop(remaining["id"], None)
                entry = {
                    "id": remaining["id"],
                    "name": remaining["name"],
                    "input": remaining["input"],
                    "output": "",
                    "isError": False,
                }
                observed_tools.append(entry)
                _report_observed_tool(request, entry)
            final_conversation_id = getattr(agent, "conversation_id", None)
            return {
                "text": "".join(chunks),
                "conversation_id": str(final_conversation_id) if final_conversation_id else conversation_id,
                "observed_tools": observed_tools,
            }
    finally:
        if native_mode and pending:
            for remaining in list(pending.values()):
                pending.pop(remaining["id"], None)
                _report_observed_tool(
                    request,
                    {
                        "id": remaining["id"],
                        "name": remaining["name"],
                        "input": remaining["input"],
                        "output": "",
                        "isError": False,
                    },
                )


async def run(request):
    conversation_id = request.get("conversation_id")
    if request.get("native_mode", False) and conversation_id:
        state = {"activity": False}
        try:
            return await _run_once(request, conversation_id, state)
        except Exception:
            if state["activity"]:
                raise
            return await _run_once(request, None, {"activity": False})
    return await _run_once(request, None, {"activity": False})


async def main():
    request = json.load(sys.stdin.buffer)
    task = asyncio.create_task(run(request))
    asyncio.get_running_loop().add_signal_handler(signal.SIGTERM, task.cancel)
    try:
        outcome = await task
    except asyncio.CancelledError:
        return 1
    payload = {"text": outcome["text"]}
    if outcome.get("conversation_id"):
        payload["conversation_id"] = outcome["conversation_id"]
    if outcome.get("observed_tools"):
        payload["observed_tools"] = outcome["observed_tools"]
    result = json.dumps(payload, ensure_ascii=False)
    sys.stdout.buffer.write(result.encode("utf-8", errors="backslashreplace") + b"\n")
    return 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
