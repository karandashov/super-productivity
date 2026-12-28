"""Автономная проверка четырёх сочетаний MCP и Bridge на время смены версии."""
import ast
import asyncio
import json
import os
from pathlib import Path
import shutil
import sys
import tempfile

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client
from package import ROOT, SERVER

OLD = Path(os.environ["SP_PREVIOUS_RELEASE"]).resolve() if os.environ.get("SP_PREVIOUS_RELEASE") else None
NEW = ROOT / "release"
SOURCES = {"2.3.0-kanban20.4": NEW}
if OLD:
    SOURCES["2.3.0-kanban20.3"] = OLD
if os.environ.get("SP_INCOMPATIBLE_RELEASE"):
    SOURCES["2.3.0-kanban20.2"] = Path(os.environ["SP_INCOMPATIBLE_RELEASE"]).resolve()


async def check(mcp_version, plugin_version, synthetic_legacy=None):
    with tempfile.TemporaryDirectory(prefix="sp-version-") as tmp:
        folder = Path(tmp).resolve()
        for name in SERVER:
            if name in ("LICENSE.txt", "LICENSE-SP.txt", "pyproject.toml"):
                continue
            target = folder / "mcp" / name
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(SOURCES[mcp_version] / "mcp" / name, target)
        (folder / "plugin").mkdir()
        shutil.copyfile(SOURCES[plugin_version] / "plugin/plugin.js", folder / "plugin/plugin.js")
        # test_pair подменяет транспорт на локальные каналы; ни одного сетевого вызова.
        params = StdioServerParameters(
            command=sys.executable,
            args=["-B", str(ROOT / "test_pair.py"), "--server", str(folder)],
            env={"SP_TEST_LEGACY_CAPABILITIES": synthetic_legacy or "none"},
        )
        async with stdio_client(params) as (reader, writer), ClientSession(reader, writer) as session:
            hello = await session.initialize()
            assert hello.serverInfo.version == mcp_version

            async def tool(name, **args):
                reply = await session.call_tool(name, {"board_id": "b", **args})
                assert not reply.isError
                data = ast.literal_eval(reply.content[0].text)
                assert data.get("fixtureWrites", 0) == 0
                return data

            read = await tool("get_kanban_columns")
            if mcp_version != plugin_version and "2.3.0-kanban20.2" in (mcp_version, plugin_version):
                change = await tool("update_kanban_column", column_id="c", sort_key="tag",
                                    dry_run=False, confirm="UPDATE_SP_KANBAN_COLUMNS",
                                    expected_current_hash="not-used-before-version-check")
                for data in (read, change):
                    assert data["success"] is False, data
                    assert any(s in data["error"] for s in ("projectSortVersion", "project sorting support")), data
                return {"mcp": mcp_version, "plugin": plugin_version,
                        "outcome": "incompatible_read_and_write_blocked"}
            assert read["success"] and read["result"]["pluginVersion"] == plugin_version
            assert read["result"]["boardCount"] == 1
            tools = {item.name for item in (await session.list_tools()).tools}
            if not mcp_version.endswith("20.4"):
                assert "create_kanban_board" not in tools
                outcome = "legacy_read_ok_create_unavailable"
            elif plugin_version.endswith("20.3") or synthetic_legacy:
                reply = await session.call_tool("create_kanban_board", {
                    "board_id": "owner", "title": "Мой ход", "columns": [
                        {"column_id": "left", "title": "Делаю"},
                        {"column_id": "right", "title": "Жду"},
                    ],
                })
                assert not reply.isError, reply
                data = ast.literal_eval(reply.content[0].text)
                assert data["success"] is False and data.get("fixtureWrites", 0) == 0, data
                assert "с поддержкой создания досок" in data["error"], data
                outcome = "legacy_read_ok_create_blocked"
            else:
                assert "create_kanban_board" in tools
                outcome = "read_ok"
            return {"mcp": mcp_version, "plugin": plugin_version, "outcome": outcome,
                    "syntheticLegacyCapabilities": synthetic_legacy}


async def main():
    rows = [await asyncio.wait_for(check(a, b), timeout=40) for a in SOURCES for b in SOURCES]
    for legacy in ("host", "plugin"):
        rows.append(await asyncio.wait_for(check("2.3.0-kanban20.4", "2.3.0-kanban20.4", legacy), timeout=40))
    print(json.dumps({"test": "PASS", "cases": rows, "realPreviousRelease": bool(OLD),
                      "syntheticLegacyCapabilities": True, "liveCalls": 0}, indent=2))


if __name__ == "__main__":
    if not __debug__:
        raise SystemExit("Тесты требуют включённых проверок Python")
    asyncio.run(main())
