import asyncio
import base64
import json
import signal
import sys

from google.antigravity import Agent, LocalOpenAIAgentConfig, types


async def run(request):
    config = LocalOpenAIAgentConfig(
        model=request["model"],
        base_url=request["model_url"],
        system_instructions=request["instructions"],
        app_data_dir=request["state_directory"],
        capabilities=types.CapabilitiesConfig(
            enabled_tools=[],
            file_reads=False,
            file_writes=False,
            command_execution=False,
            subagents=False,
            mcp=True,
            mcp_max_output_bytes=request.get("max_mcp_output_bytes"),
        ),
        mcp_servers=[
            types.McpStreamableHttpServer(
                name="checkfu",
                force_all_tools_eager=not request.get("lazy_tools", False),
                url=request["mcp_url"],
                headers={"Authorization": "Bearer " + request["mcp_token"]},
            )
        ],
    )
    async with Agent(config) as agent:
        prompt = request["prompt"]
        images = request.get("images", [])
        if images:
            prompt = [prompt, *[
                types.Image(data=base64.b64decode(image["data"], validate=True), mime_type=image["media_type"])
                for image in images
            ]]
        response = await agent.chat(prompt)
        chunks = []
        characters = 0
        async for chunk in response.chunks:
            if isinstance(chunk, types.ToolCall):
                chunks.clear()
                characters = 0
            elif isinstance(chunk, types.Text):
                part = chunk.text[: 131072 - characters]
                if part:
                    chunks.append(part)
                    characters += len(part)
        if response.stop_reason != types.StopReason.UNSPECIFIED:
            raise RuntimeError("Antigravity did not finish the Checkfu step.")
        return "".join(chunks)


async def main():
    request = json.load(sys.stdin.buffer)
    task = asyncio.create_task(run(request))
    asyncio.get_running_loop().add_signal_handler(signal.SIGTERM, task.cancel)
    try:
        text = await task
    except asyncio.CancelledError:
        return 1
    result = json.dumps({"text": text}, ensure_ascii=False)
    sys.stdout.buffer.write(result.encode("utf-8", errors="backslashreplace") + b"\n")
    return 0


sys.exit(asyncio.run(main()))
