import asyncio
import base64
import json
import os
import signal
import sys
import time
import urllib.error
import urllib.request

from google.antigravity import Agent, LocalOpenAIAgentConfig, types

try:
    import google.antigravity.hooks as antigravity_hooks
except Exception:
    antigravity_hooks = getattr(sys.modules.get("google.antigravity"), "hooks", None)

try:
    from google.antigravity.hooks import policy as antigravity_policy
except Exception:
    antigravity_policy = (
        getattr(antigravity_hooks, "policy", None) if antigravity_hooks is not None else None
    )

CHECKFU_MCP_TOOL_NAMES = {"call_mcp_tool", "read_resource", "list_resources"}
WEB_SEARCH_TOOL_CANDIDATES = ("search_web", "web_search", "google_search")


def _is_checkfu_mcp_tool(name, server_name=None):
    return (
        server_name == "checkfu"
        or name in CHECKFU_MCP_TOOL_NAMES
        or name.startswith("mcp_checkfu_")
        or name.startswith("mcp__checkfu__")
    )


def _first_attr(obj, names):
    if obj is None:
        return None
    for attr in names:
        val = getattr(obj, attr, None)
        if val is not None:
            return val
    return None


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


def _persist_observed_tool(request, entry):
    path = request.get("observed_tools_path")
    if not path:
        return
    try:
        line = json.dumps(entry, ensure_ascii=False) + "\n"
        with open(path, "a", encoding="utf-8") as handle:
            handle.write(line)
    except Exception:
        pass


def _report_observed_tool(request, entry):
    url = request.get("observed_tool_url")
    token = request.get("observed_tool_token")
    if not url or not token:
        return
    data = json.dumps(entry, ensure_ascii=False).encode("utf-8")
    delays = (0.25, 0.75)
    for attempt in range(len(delays) + 1):
        try:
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
                return
        except urllib.error.HTTPError as err:
            if err.code not in (502, 503) or attempt >= len(delays):
                return
            time.sleep(delays[attempt])
        except Exception:
            if attempt >= len(delays):
                return
            time.sleep(delays[attempt])


def _valid_disabled_tools(candidates):
    accepted = []
    for name in candidates:
        try:
            types.CapabilitiesConfig(disabled_tools=[name])
            accepted.append(name)
        except Exception:
            pass
    return accepted


def _make_config(config_kwargs, workspace_dir, native_mode):
    def _construct(kwargs):
        if native_mode and workspace_dir:
            try:
                return LocalOpenAIAgentConfig(**kwargs, workspaces=[workspace_dir])
            except Exception:
                workspace_cls = getattr(types, "Workspace", None)
                if workspace_cls is not None:
                    try:
                        return LocalOpenAIAgentConfig(
                            **kwargs, workspaces=[workspace_cls(path=workspace_dir)]
                        )
                    except Exception:
                        pass
        return LocalOpenAIAgentConfig(**kwargs)

    if "hooks" in config_kwargs:
        try:
            return _construct(config_kwargs)
        except TypeError:
            fallback_kwargs = dict(config_kwargs)
            fallback_kwargs.pop("hooks", None)
            return _construct(fallback_kwargs)
    return _construct(config_kwargs)


def _build_config(request, conversation_id, lifecycle_hooks=None):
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
    if native_mode and lifecycle_hooks:
        config_kwargs["hooks"] = list(lifecycle_hooks)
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
    return _make_config(config_kwargs, workspace_dir, native_mode)


def _build_observed_hooks(record_completed):
    if antigravity_hooks is None:
        return []
    registered = []
    post_hook_factory = getattr(antigravity_hooks, "post_tool_call", None)
    error_hook_factory = getattr(antigravity_hooks, "on_tool_error", None)

    if callable(post_hook_factory):
        async def _on_post_tool_call(*args, **kwargs):
            try:
                if len(args) >= 2:
                    tool_call, tool_result = args[0], args[1]
                elif len(args) == 1:
                    first = args[0]
                    tool_call = kwargs.get("tool_call") or getattr(first, "tool_call", None)
                    tool_result = (
                        kwargs.get("tool_result")
                        or kwargs.get("result")
                        or getattr(first, "tool_result", None)
                        or first
                    )
                else:
                    tool_call = kwargs.get("tool_call")
                    tool_result = kwargs.get("tool_result") or kwargs.get("result")

                call_id = _first_attr(tool_result, ("id", "call_id", "tool_call_id")) or _first_attr(
                    tool_call, ("id", "call_id", "tool_call_id")
                )
                name = _first_attr(tool_result, ("name", "tool_name")) or _first_attr(
                    tool_call, ("name", "tool_name")
                )
                server_name = _first_attr(tool_result, ("server_name",)) or _first_attr(
                    tool_call, ("server_name",)
                )
                raw_args = _first_attr(tool_call, ("args", "arguments", "input"))
                error_val = _first_attr(tool_result, ("error",))
                has_error = error_val is not None and error_val != "" and error_val is not False
                is_error = bool(
                    getattr(tool_result, "is_error", False)
                    or getattr(tool_result, "isError", False)
                    or has_error
                )
                raw_output = _first_attr(tool_result, ("output", "result", "content"))
                if raw_output is None and has_error:
                    raw_output = error_val
                record_completed(
                    call_id=call_id,
                    name=name,
                    server_name=server_name,
                    raw_args=raw_args,
                    output=_serialize_output(raw_output),
                    is_error=is_error,
                )
            except Exception:
                pass
            return None

        try:
            hook = post_hook_factory(_on_post_tool_call)
            if hook is not None:
                registered.append(hook)
        except Exception:
            pass

    if callable(error_hook_factory):
        async def _on_tool_error(*args, **kwargs):
            try:
                if len(args) >= 2:
                    tool_call, err = args[0], args[1]
                elif len(args) == 1:
                    first = args[0]
                    tool_call = kwargs.get("tool_call") or getattr(first, "tool_call", None)
                    err = (
                        kwargs.get("error")
                        or kwargs.get("err")
                        or getattr(first, "error", None)
                        or first
                    )
                else:
                    tool_call = kwargs.get("tool_call")
                    err = kwargs.get("error") or kwargs.get("err")

                call_id = _first_attr(err, ("call_id", "id", "tool_call_id")) or _first_attr(
                    tool_call, ("id", "call_id", "tool_call_id")
                )
                name = _first_attr(err, ("tool_name", "name")) or _first_attr(
                    tool_call, ("name", "tool_name")
                )
                server_name = _first_attr(err, ("server_name",)) or _first_attr(
                    tool_call, ("server_name",)
                )
                raw_args = _first_attr(tool_call, ("args", "arguments", "input"))
                raw_msg = _first_attr(err, ("message", "error"))
                if raw_msg is None:
                    raw_msg = str(err) if err is not None else "Tool execution failed."
                record_completed(
                    call_id=call_id,
                    name=name,
                    server_name=server_name,
                    raw_args=raw_args,
                    output=_serialize_output(raw_msg),
                    is_error=True,
                )
            except Exception:
                pass
            return None

        try:
            hook = error_hook_factory(_on_tool_error)
            if hook is not None:
                registered.append(hook)
        except Exception:
            pass

    return registered


async def _run_once(request, conversation_id, state):
    native_mode = bool(request.get("native_mode", False))
    observed_tools = []
    pending = {}
    ignored_call_ids = set()
    recorded_ids = set()
    tool_seq = 0
    tool_result_type = getattr(types, "ToolResult", None)
    completed_normally = False

    def _emit_observed(entry):
        observed_tools.append(entry)
        _persist_observed_tool(request, entry)
        _report_observed_tool(request, entry)

    def _record_completed(call_id, name, server_name, raw_args, output, is_error):
        state["activity"] = True
        resolved_id = str(call_id) if call_id else ""
        started = None
        if resolved_id:
            started = pending.pop(resolved_id, None)
            if resolved_id in ignored_call_ids or resolved_id in recorded_ids:
                return
        elif name:
            for pid, entry in list(pending.items()):
                if entry["name"] == str(name):
                    started = pending.pop(pid)
                    resolved_id = pid
                    break

        final_name = started["name"] if started is not None else str(name or "tool")
        final_server = (
            started.get("server_name") if started is not None else None
        ) or server_name
        if _is_checkfu_mcp_tool(final_name, final_server):
            if resolved_id:
                ignored_call_ids.add(resolved_id)
            return

        final_id = resolved_id or f"ag_{len(observed_tools) + 1}"
        if final_id in recorded_ids:
            return
        recorded_ids.add(final_id)
        final_input = started["input"] if started is not None else _to_json_object(raw_args)
        _emit_observed(
            {
                "id": final_id,
                "name": final_name,
                "input": final_input,
                "output": output,
                "isError": bool(is_error),
            }
        )

    lifecycle_hooks = _build_observed_hooks(_record_completed) if native_mode else []
    config = _build_config(request, conversation_id, lifecycle_hooks=lifecycle_hooks)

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
                        elif call_id not in recorded_ids:
                            raw_args = getattr(chunk, "args", None)
                            if raw_args is None:
                                raw_args = getattr(chunk, "arguments", None)
                            pending[call_id] = {
                                "id": call_id,
                                "name": name,
                                "server_name": server_name,
                                "input": _to_json_object(raw_args),
                            }
                elif native_mode and tool_result_type is not None and isinstance(chunk, tool_result_type):
                    call_id = _first_attr(chunk, ("id", "call_id", "tool_call_id"))
                    name = _first_attr(chunk, ("name", "tool_name"))
                    server_name = _first_attr(chunk, ("server_name",))
                    error_val = _first_attr(chunk, ("error",))
                    has_error = error_val is not None and error_val != "" and error_val is not False
                    is_error = bool(
                        getattr(chunk, "is_error", False)
                        or getattr(chunk, "isError", False)
                        or has_error
                    )
                    raw_output = _first_attr(chunk, ("output", "result", "content"))
                    if raw_output is None and has_error:
                        raw_output = error_val
                    _record_completed(
                        call_id=call_id,
                        name=name,
                        server_name=server_name,
                        raw_args=None,
                        output=_serialize_output(raw_output),
                        is_error=is_error,
                    )
                elif isinstance(chunk, types.Text):
                    state["activity"] = True
                    part = chunk.text[: 131072 - characters]
                    if part:
                        chunks.append(part)
                        characters += len(part)
            if response.stop_reason != types.StopReason.UNSPECIFIED:
                raise RuntimeError("Antigravity did not finish the Checkfu step.")
            completed_normally = True
            for remaining in list(pending.values()):
                pending.pop(remaining["id"], None)
                if remaining["id"] in recorded_ids:
                    continue
                recorded_ids.add(remaining["id"])
                _emit_observed(
                    {
                        "id": remaining["id"],
                        "name": remaining["name"],
                        "input": remaining["input"],
                        "output": "",
                        "isError": False,
                    }
                )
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
                if remaining["id"] in recorded_ids:
                    continue
                recorded_ids.add(remaining["id"])
                _emit_observed(
                    {
                        "id": remaining["id"],
                        "name": remaining["name"],
                        "input": remaining["input"],
                        "output": "",
                        "isError": not completed_normally,
                    }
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
            fallback_prompt = request.get("fallback_prompt")
            fallback_req = {**request, "prompt": fallback_prompt} if fallback_prompt else request
            return await _run_once(fallback_req, None, {"activity": False})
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
