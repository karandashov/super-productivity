"""Реальные пакеты и MCP stdio. Вместо HTTP и данных SP используются каналы дочернего процесса."""
import ast
import asyncio
import hashlib
import json
import os
from pathlib import Path
import select
import subprocess
import sys
import tarfile
import tempfile
from unittest.mock import patch
from uuid import uuid4
import zipfile

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client
from package import ROOT, TAR, ZIP, VERSION, PLUGIN, SERVER


def serve(folder):
    sys.path.insert(0, str(folder / "mcp"))
    from superproductivity_mcp import bridge, server
    for module in (server, bridge):
        assert Path(module.__file__).resolve() == folder / "mcp/superproductivity_mcp" / Path(module.__file__).name

    def offline(client):
        client.session_id = "fixture"
        client.daemon_url = "test://disabled"

    def post(url, body, timeout):
        assert url == "test://disabled/session/fixture/command"
        command = {**body, "id": uuid4().hex}
        command.pop("_timeout")
        node.stdin.write(json.dumps(command) + "\n")
        node.stdin.flush()
        if not select.select([node.stdout], [], [], 5)[0]:
            raise TimeoutError("Не получен ответ тестовой доски")
        payload = json.loads(node.stdout.readline())
        assert payload["nativeUpdate"] is True
        return {**payload["response"], "fixtureWrites": payload["writes"]}

    with subprocess.Popen(["node", str(ROOT / "test-host.cjs"), str(folder / "plugin/plugin.js")],
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True) as node:
        try:
            with (patch.object(bridge.PluginBridgeClient, "start", offline),
                  patch.object(bridge.PluginBridgeClient, "stop"),
                  patch.object(bridge.PluginBridgeClient, "_reconnect", side_effect=AssertionError),
                  patch.object(bridge, "_http_post", post), patch.object(server, "LocalRestAPIClient"),
                  patch.object(server.SuperProductivityMCPServer, "setup_logging")):
                server.main()
        finally:
            node.stdin.close()
            node.wait(timeout=10)


async def exercise(folder):
    params = StdioServerParameters(command=sys.executable,
                                   args=["-B", str(Path(__file__).resolve()), "--server", str(folder)])
    async with stdio_client(params) as (reader, writer), ClientSession(reader, writer) as session:
        negotiated = await session.initialize()
        assert negotiated.serverInfo.version == VERSION
        tools = {t.name: t for t in (await session.list_tools()).tools}
        assert len(tools) == 48 and "delete_task" in tools and "create_kanban_board" in tools
        for name in ("update_kanban_column", "create_kanban_column"):
            assert "project" in tools[name].inputSchema["properties"]["sort_key"]["enum"]
        calls = []

        async def call(name, args, writes, error=None):
            query = args if {"board_id", "board", "board_title"} & args.keys() else {"board_id": "b", **args}
            res = await session.call_tool(name, query)
            assert not res.isError, res
            data = ast.literal_eval(res.content[0].text)
            assert data["fixtureWrites"] == writes, data
            calls.append(name)
            if error:
                assert data["success"] is False and error in data["error"], data
                return
            assert data["success"] is True, data
            return data["result"]

        read, change = "get_kanban_columns", "update_kanban_column"
        req = {"column_id": "c", "sort_key": "project", "sort_dir": "asc"}
        start = await call(read, {}, 0)
        assert start["pluginVersion"] == VERSION and start["projectSortVersion"] == 1
        for selector in ({"board": "Тест"}, {"board": "b"}, {"board_title": "Тест"}):
            assert (await call(read, selector, 0))["boardStateHash"] == start["boardStateHash"]
        await call(read, {"board_id": "Тест"}, 0, "not found")
        await call(read, {"board_id": " b "}, 0, "not found")
        await call(change, {**req, "column_id": "bad", "column_title": "Задачи"}, 0, "not found")
        await call(change, {**req, "column_id": " c "}, 0, "not found")
        await call("create_kanban_column", {**req, "column_id": " c ", "title": "Новая"}, 0, "whitespace")
        await call("create_kanban_column", {**req, "column_id": "reserved", "title": "Новая"}, 0, "already exists")
        preview = await call(change, req, 0)
        assert preview["previousHash"] == start["boardStateHash"]
        assert preview["dryRun"] is True and preview["updated"] is False
        forward = ["t2", "t1", "t3", "t0"]
        reverse = ["t3", "t0", "t1", "t2"]
        assert preview["board"]["columns"][0]["visibleTaskIds"] == forward
        assert preview["board"]["boardStateHash"] == preview["nextHash"] != preview["previousHash"]
        assert (await call(read, {}, 0))["boardStateHash"] == start["boardStateHash"]

        def guarded(args, previous):
            return {**args, "dry_run": False, "confirm": "UPDATE_SP_KANBAN_COLUMNS",
                    "expected_current_hash": previous["previousHash"]}

        enabled = await call(change, guarded(req, preview), 1)
        assert enabled["verified"] and enabled["readbackHash"] == preview["nextHash"]
        verified = await call(read, {"include_tasks": True}, 1)
        column = verified["board"]["columns"][0]
        assert [row["id"] for row in column["tasks"]] == forward
        assert column["sortKey"] == "project" and column["taskIds"] == ["t3", "t0"]
        await call(change, guarded(req, preview), 1, "hash mismatch")
        await call("move_task_to_kanban_column", {"column_id": "c", "task_id": "t0"}, 1, "sorted")
        for num, (args, order) in enumerate([
            ({"column_id": "c", "sort_dir": "desc"}, reverse),
            ({"column_id": "c", "sort_key": None, "sort_dir": None}, ["t3", "t0", "t1", "t2"]),
        ], start=1):
            dry = await call(change, args, num)
            applied = await call(change, guarded(args, dry), num + 1)
            assert applied["verified"] and applied["readbackColumn"]["visibleTaskIds"] == order
        assert "sortKey" not in applied["readbackColumn"]
        create = {"title": "Проекты", "column_id": "created", "sort_key": "project", "sort_dir": "desc"}
        new = await call("create_kanban_column", create, 3)
        created = await call("create_kanban_column", guarded(create, new), 4)
        assert created["verified"] and created["readbackColumn"]["visibleTaskIds"] == ["t0", "t3", "t1", "t2"]
        make = "create_kanban_board"
        board = {"board_id": "personal-pilot", "title": "Личная доска", "columns": [
            {"column_id": "mine", "title": "Мой ход", "project_ids": ["p"], "sort_key": "project"},
            {"column_id": "running", "title": "Делаю", "project_ids": ["q"]},
            {"column_id": "waiting", "title": "Жду", "project_ids": ["INBOX_PROJECT"]},
        ]}
        preview = await call(make, board, 4)
        assert not preview["created"] and preview["dryRun"]
        assert [c["visibleTaskIds"] for c in preview["board"]["columns"]] == [["t0", "t3"], ["t1"], ["t2"]]
        live = {**board, "dry_run": False, "confirm": "CREATE_SP_KANBAN_BOARD",
                "expected_current_hash": preview["previousHash"]}
        await call(make, {**live, "title": "Другой вариант"}, 4, "preview changed")
        await call(make, {**board, "board_id": "c"}, 4, "already in use")
        added = await call(make, live, 5)
        assert added["verified"] and added["created"] and not added["alreadyExists"]
        assert added["board"] == preview["board"]
        repeat = await call(make, live, 5)
        assert repeat["alreadyExists"] and not repeat["created"] and repeat["verified"]
        assert (await call(read, {"board_id": "personal-pilot"}, 5))["board"] == added["board"]
        assert (await call(read, {"board_id": "b"}, 5))["boardStateHash"] == created["readbackHash"]
        return {"version": VERSION, "tools": len(tools), "calls": len(calls),
                "simulatedBoardUpdates": 4, "simulatedCreates": 1, "nativeBoardReducer": True,
                "nativeBoardWriter": True, "liveCalls": 0, "test": "PASS"}


def verify():
    assert VERSION == "2.3.0-kanban20.4"
    subprocess.run([sys.executable, "-B", str(ROOT / "package.py"), "check"], check=True, stdout=subprocess.PIPE)
    with tempfile.TemporaryDirectory(prefix="sp-kanban-project-") as directory:
        folder = Path(directory).resolve(strict=True)
        with zipfile.ZipFile(ZIP) as z, tarfile.open(TAR) as t:
            for name in ("LICENSE.txt", "LICENSE-SP.txt"):
                assert z.read(name) and t.extractfile(name).read()
            for name in PLUGIN:
                target = folder / "plugin" / name
                target.parent.mkdir(exist_ok=True)
                target.write_bytes(z.read(name))
            for name in SERVER:
                target = folder / "mcp" / name
                target.parent.mkdir(exist_ok=True, parents=True)
                target.write_bytes(t.extractfile(name).read())
        data = asyncio.run(asyncio.wait_for(exercise(folder), timeout=80))
        data["archives"] = {p.name: hashlib.sha256(p.read_bytes()).hexdigest() for p in (ZIP, TAR)}
        opts = {"cwd": ROOT, "check": True, "timeout": 90, "capture_output": True, "text": True}
        js = str(folder / "plugin/plugin.js")
        data["zipCheck"] = json.loads(subprocess.run(["node", "test-zip.cjs", str(ZIP)], **opts).stdout)
        assert data["zipCheck"]["version"] == VERSION
        data["zones"] = {}
        for zone in ("Europe/Moscow", "America/New_York", "UTC"):
            out = subprocess.run(["node", "--test", "--test-reporter=tap", "test-plugin.cjs", "test-delete-task.cjs",
                                  "test-create-board.cjs"],
                                 env={**os.environ, "TZ": zone, "SP_PLUGIN_JS": js}, **opts)
            data["zones"][zone] = [row for row in out.stdout.splitlines()
                                    if row.startswith(("# tests ", "# pass ", "# fail ", "# skipped "))]
            counts = {row.split()[1]: int(row.split()[2]) for row in data["zones"][zone]}
            assert counts["tests"] == counts["pass"] >= 67 and counts["fail"] == counts["skipped"] == 0
        parity = json.loads(subprocess.run(["node", "test-parity.cjs", js], **opts).stdout)
        assert parity["status"] == "PASS"
        data["native"] = parity["counts"]
        data["pluginSha256"] = parity["pluginSha256"]
        data["source"] = {"kind": parity["commit"], "nativeSources": parity["nativeSources"]}
        assert data["pluginSha256"] == hashlib.sha256(Path(js).read_bytes()).hexdigest()
    text = json.dumps(data, ensure_ascii=False, indent=2)
    (ROOT / "pair-check.json").write_text(text + "\n")
    print(text)


if __name__ == "__main__":
    if not __debug__:
        raise SystemExit("Тесты требуют включённых проверок Python")
    if sys.argv[1:2] == ["--server"]:
        serve(Path(sys.argv[2]))
    else:
        verify()
