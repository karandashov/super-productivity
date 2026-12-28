import ast
import asyncio
import json
import sys
import unittest
from contextlib import asynccontextmanager
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock, call, patch

from jsonschema import ValidationError, validate
from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client
from mcp.server import Server
import mcp.types as mcp_types

sys.path.insert(0, str(Path(__file__).resolve().parent / "release/mcp"))
from superproductivity_mcp import daemon, server as server_module
from superproductivity_mcp.bridge import PluginBridgeClient
from superproductivity_mcp.server import SuperProductivityMCPServer, validate_kanban_column_args


COMMANDS = {
    "get_kanban_columns": "getKanbanColumns",
    "move_task_to_kanban_column": "moveTaskToKanbanColumn",
    "create_kanban_column": "createKanbanColumn",
    "update_kanban_column": "updateKanbanColumn",
    "delete_kanban_column": "deleteKanbanColumn",
    "reorder_kanban_columns": "reorderKanbanColumns",
    "update_kanban_board": "updateKanbanBoard",
}
VERSION = "2.3.0-kanban20.4"
CAPABILITIES = {"contractVersion": 20, "projectSortVersion": 1}
CAPABILITY_REPLY = {"success": True, "result": CAPABILITIES}
REQUIRED = {"requiredContractVersion": 20, "requiredProjectSortVersion": 1}
COLUMN = {
    "id": "c", "sortKey": "project", "sortDir": "desc",
    "visibleTaskIds": ["t2", "t1"],
    "tasks": [{"id": "t2", "projectId": "p2"}, {"id": "t1", "projectId": "p1"}],
}


class KanbanContractTest(unittest.TestCase):
    def setUp(self):
        self.server = object.__new__(SuperProductivityMCPServer)

    def test_all_new_fields_validate_and_forward_without_default_overwrite(self):
        values = {
            "column_id": "c", "due_state": "thisWeek", "deadline_state": None,
            "estimate_rule": "1800000", "time_spent_rule": "none", "priority_rule": "3",
            "is_untagged": True, "sort_by": None, "sort_key": "priority", "sort_dir": "desc",
        }
        validate(values, self.server._kanban_update_column_input_schema())
        forwarded = self.server._kanban_column_filter_kwargs(values)
        self.assertNotIn("isParentTasksOnly", forwarded)
        self.assertEqual(forwarded["deadlineState"], None)
        self.assertEqual(forwarded["sortKey"], "priority")
        self.assertEqual(self.server._kanban_column_filter_kwargs({"is_parent_tasks_only": False}), {"isParentTasksOnly": False})

    def test_unknown_fields_rejected_for_every_kanban_tool(self):
        cases = [
            (self.server._kanban_columns_input_schema(), {}),
            (self.server._kanban_move_input_schema(), {"task_id": "t", "column_id": "c"}),
            (self.server._kanban_create_column_input_schema(), {"title": "New"}),
            (self.server._kanban_update_column_input_schema(), {"column_id": "c"}),
            (self.server._kanban_delete_column_input_schema(), {"column_id": "c"}),
            (self.server._kanban_reorder_columns_input_schema(), {"column_ids": ["c"]}),
            (self.server._kanban_update_board_input_schema(), {"layout": "list"}),
        ]
        for schema, args in cases:
            validate(args, schema)
            with self.assertRaises(ValidationError):
                validate({**args, "invented": True}, schema)

    def test_invalid_rules_and_types_rejected(self):
        for value in [{"due_state": "someday"}, {"priority_rule": "high"}, {"estimate_rule": "NaN"}, {"time_spent_rule": "-1"}, {"is_untagged": "true"}, {"sort_key": "created"}]:
            with self.assertRaises(ValidationError):
                validate({"column_id": "c", **value}, self.server._kanban_update_column_input_schema())

    def test_board_layout_requires_mutation_and_keeps_write_gate(self):
        with self.assertRaises(ValidationError):
            validate({}, self.server._kanban_update_board_input_schema())
        validate({"board_cols": 101}, self.server._kanban_update_board_input_schema())
        for args in [{"cols": 1001}, {"board_cols": 1001}]:
            with self.assertRaises(ValidationError):
                validate(args, self.server._kanban_update_board_input_schema())
        self.assertEqual(validate_kanban_column_args({"layout": "list", "dry_run": False, "confirm": "UPDATE_SP_KANBAN_COLUMNS", "expected_current_hash": "hash"}), [])
        self.assertIn("MISSING_CONFIRM", validate_kanban_column_args({"cols": 1, "dry_run": False}))

    def test_old_plugin_blocks_before_write(self):
        self.server._bridge = type("Bridge", (), {})()
        self.server._bridge.send_command = AsyncMock(return_value={"success": True, "result": {"ok": True}})
        result = asyncio.run(self.server.send_command("updateKanbanColumn", columnId="c", dryRun=False))
        self.assertFalse(result["success"])
        self.assertEqual(self.server._bridge.send_command.call_count, 1)
        self.assertEqual(self.server._bridge.send_command.call_args.args[0], "getKanbanCapabilities")

    def test_new_plugin_contract_allows_exact_command(self):
        self.server._bridge = type("Bridge", (), {})()
        self.server._bridge.send_command = AsyncMock(side_effect=[CAPABILITY_REPLY, {"success": True, "result": {"ok": True}}])
        result = asyncio.run(self.server.send_command("getKanbanColumns", includeTasks=True))
        self.assertTrue(result["success"])
        self.assertEqual(self.server._bridge.send_command.call_args.args[0], "getKanbanColumns")

    def test_read_and_write_paths_preserve_schema_contract(self):
        self.server.send_command = AsyncMock(return_value={"success": True})
        asyncio.run(self.server.update_kanban_column({"column_id": "c", "deadline_state": None}))
        kwargs = self.server.send_command.call_args.kwargs
        self.assertIn("deadlineState", kwargs)
        self.assertNotIn("isParentTasksOnly", kwargs)
        asyncio.run(self.server.update_kanban_board({"board_id": "b", "layout": "list", "board_cols": 101}))
        self.assertEqual(self.server.send_command.call_args.args[0], "updateKanbanBoard")
        self.assertEqual(self.server.send_command.call_args.kwargs["boardCols"], 101)

    def test_actual_registered_tools_expose_new_schema(self):
        self.server.server = Server("kanban-contract-test")
        self.server.setup_tools()
        response = asyncio.run(self.server.server.request_handlers[mcp_types.ListToolsRequest](mcp_types.ListToolsRequest(method="tools/list")))
        tools = {tool.name: tool for tool in response.root.tools}
        self.assertIn("update_kanban_board", tools)
        self.assertIn("deadline_state", tools["update_kanban_column"].inputSchema["properties"])
        self.assertNotIn("anyOf", tools["update_kanban_board"].inputSchema)
        self.assertIn("anyOf", self.server._original_tool_schemas["update_kanban_board"])

    def test_initialize_reports_matching_package_version(self):
        @asynccontextmanager
        async def stdio():
            yield None, None
        self.server._bridge = MagicMock(session_id="offline-test")
        self.server.server = MagicMock()
        self.server.server.get_capabilities.return_value = mcp_types.ServerCapabilities()
        self.server.server.run = AsyncMock()
        with patch("mcp.server.stdio.stdio_server", stdio):
            asyncio.run(self.server.run())
        options = self.server.server.run.call_args.args[2]
        self.assertEqual(options.server_version, VERSION)


class DeleteTaskTest(unittest.TestCase):
    def setUp(self):
        self.server = object.__new__(SuperProductivityMCPServer)
        self.server.send_command = AsyncMock(return_value={"success": True})

    def test_preview_arguments_and_live_gate(self):
        asyncio.run(self.server.delete_task({"task_id": "exact"}))
        self.server.send_command.assert_awaited_once_with(
            "deleteTaskSafe", taskId="exact", dryRun=True, expectedCurrentHash=None,
            confirm=None, requiredDeleteTaskContract=1,
        )
        for values in ({"dry_run": "false"}, {"dry_run": False}, {"other": 1}, {"task_id": "two ids"}):
            with self.assertRaises(ValidationError):
                asyncio.run(self.server.delete_task({"task_id": "exact", **values}))
        self.assertEqual(self.server.send_command.await_count, 1)

    def test_daemon_timeout_is_reported_as_uncertain(self):
        self.server.send_command.return_value = {"success": False, "error": "Timeout waiting for response to deleteTaskSafe"}
        result = asyncio.run(self.server.delete_task({
            "task_id": "exact", "dry_run": False, "expected_current_hash": "a" * 64,
            "confirm": "DELETE_SP_TASK",
        }))
        self.assertIn("uncertain", result["error"])
        self.assertIn("do not retry", result["error"])
        self.server.send_command.assert_awaited_once()

    def test_transport_error_does_not_replay_live_deletion(self):
        client = object.__new__(PluginBridgeClient)
        client.session_id = "session"
        client.daemon_url = "http://localhost"
        with patch("superproductivity_mcp.bridge._http_post", side_effect=TimeoutError) as post:
            result = asyncio.run(client.send_command("deleteTaskSafe", dryRun=False))
        self.assertEqual(post.call_count, 1)
        self.assertIn("do not retry", result["error"])


class ProjectSortContractTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.server = object.__new__(SuperProductivityMCPServer)
        self.server._bridge = MagicMock()
        self.send = self.server._bridge.send_command = AsyncMock()

    async def test_exact_handshake_for_each_kanban_command(self):
        for command in COMMANDS.values():
            with self.subTest(command=command):
                self.send.reset_mock()
                reply = {"success": True, "result": {"board": {"columns": [COLUMN]}}}
                self.send.side_effect = [CAPABILITY_REPLY, reply]
                result = await self.server.send_command(
                    command, boardId="b", requiredContractVersion=0, requiredProjectSortVersion=0,
                )
                self.assertIs(result, reply)
                self.assertEqual(self.send.await_args_list, [
                    call("getKanbanCapabilities"), call(command, boardId="b", **REQUIRED),
                ])

    async def test_bad_capabilities_never_reach_a_kanban_command(self):
        replies = [
            None, [], {}, {"success": False, "result": CAPABILITIES},
            {"success": 1, "result": CAPABILITIES}, {"success": "true", "result": CAPABILITIES},
            {"success": True}, {"success": True, "result": []},
            {"success": True, "result": {"contractVersion": 20, "pluginVersion": VERSION}},
            {"success": True, "result": {"projectSortVersion": 1}},
        ]
        for key, invalid in (
            ("contractVersion", (None, True, 20.0, "20", 19, 21)),
            ("projectSortVersion", (None, True, False, 1.0, "1", 0, 2, [], {})),
        ):
            replies.extend({"success": True, "result": {**CAPABILITIES, key: v}} for v in invalid)
        for command in COMMANDS.values():
            for reply in replies:
                with self.subTest(command=command, reply=reply):
                    self.send.reset_mock()
                    self.send.return_value = reply
                    result = await self.server.send_command(command, dryRun=False)
                    self.assertIs(result["success"], False)
                    self.assertIn("projectSortVersion=1", result["error"])
                    self.send.assert_awaited_once_with("getKanbanCapabilities")

    async def test_capability_is_rechecked_and_not_cached(self):
        self.send.side_effect = [CAPABILITY_REPLY, {"success": True}, {"success": True, "result": {"contractVersion": 20}}]
        self.assertTrue((await self.server.get_kanban_columns({}))["success"])
        result = await self.server.update_kanban_column({
            "column_id": "c", "dry_run": False, "sort_key": "project",
            "expected_current_hash": "fresh", "confirm": "UPDATE_SP_KANBAN_COLUMNS",
        })
        self.assertFalse(result["success"])
        self.assertEqual(self.send.await_count, 3)
        self.assertEqual(self.send.await_args, call("getKanbanCapabilities"))

    async def test_no_kanban_handshake_on_other_commands(self):
        for command, args in (
            ("getAllProjects", {}), ("getAllTasks", {}),
            ("deleteTaskSafe", {"taskId": "t", "dryRun": True, "requiredDeleteTaskContract": 1}),
        ):
            self.send.reset_mock()
            self.send.return_value = {"success": True}
            self.assertTrue((await self.server.send_command(command, **args))["success"])
            self.send.assert_awaited_once_with(command, **args)

    async def test_board_identity_and_universal_selector_are_independent_for_all_tools(self):
        examples = {
            "get_kanban_columns": {},
            "move_task_to_kanban_column": {"task_id": "t", "column_id": "c"},
            "create_kanban_column": {"title": "Новая"},
            "update_kanban_column": {"column_id": "c", "sort_key": "project"},
            "delete_kanban_column": {"column_id": "c"},
            "reorder_kanban_columns": {"column_ids": ["c"]},
            "update_kanban_board": {"layout": "board"},
        }
        self.assertEqual(examples.keys(), COMMANDS.keys())
        for name, args in examples.items():
            for selectors, expected in (
                ({}, {}),
                ({"board": "Выбор"}, {"boardSelector": "Выбор"}),
                ({"board_id": "id"}, {"boardId": "id"}),
                ({"board_title": "Доска"}, {"boardTitle": "Доска"}),
                ({"board_id": "id", "board_title": "Доска", "board": "Выбор"},
                 {"boardId": "id", "boardTitle": "Доска", "boardSelector": "Выбор"}),
            ):
                with self.subTest(name=name, selectors=selectors):
                    self.send.reset_mock()
                    self.send.side_effect = [CAPABILITY_REPLY, {"success": True}]
                    result = await getattr(self.server, name)({**args, **selectors})
                    self.assertTrue(result["success"])
                    self.assertEqual(self.send.await_args.args, (COMMANDS[name],))
                    actual = self.send.await_args.kwargs
                    fields = {"boardId", "boardTitle", "boardSelector"}
                    self.assertEqual({k: v for k, v in actual.items() if k in fields}, expected)

    async def test_exact_kanban_ids_are_never_trimmed(self):
        self.send.side_effect = [CAPABILITY_REPLY, {"success": True}]
        result = await self.server.move_task_to_kanban_column({
            "board_id": " b ", "column_id": " c ", "task_id": " t ", "before_task_id": " n ",
        })
        self.assertTrue(result["success"])
        fields = self.send.await_args.kwargs
        self.assertEqual([fields[k] for k in ("boardId", "columnId", "taskId", "beforeTaskId")],
                         [" b ", " c ", " t ", " n "])
        self.send.reset_mock()
        self.assertFalse((await self.server.move_task_to_kanban_column({
            "task_id": " ", "column_id": "c",
        }))["success"])
        self.send.assert_not_awaited()

    def test_sort_schema_directions_resets_and_conflicts(self):
        for schema, base in (
            (self.server._kanban_create_column_input_schema(), {"title": "Создать"}),
            (self.server._kanban_update_column_input_schema(), {"column_id": "c"}),
        ):
            for key in ("project", "priority", "timeSpent", "tag", "deadline", None):
                for direction in ("asc", "desc", None):
                    validate({**base, "sort_key": key, "sort_dir": direction, "sort_by": None}, schema)
            for value in ("dueDate", "created", "title", "timeEstimate", None):
                validate({**base, "sort_key": None, "sort_by": value}, schema)
            for invalid in (
                {"sort_key": "Project"}, {"sort_key": "projects"}, {"sort_key": False},
                {"sort_by": "project"}, {"sort_key": "project", "sort_by": "title"},
                {"sort_dir": "ASC"}, {"sort_dir": 1}, {"sortKey": "project"},
                {"requiredProjectSortVersion": 1}, {"requiredContractVersion": 20},
            ):
                with self.subTest(invalid=invalid), self.assertRaises(ValidationError):
                    validate({**base, **invalid}, schema)

    async def test_column_commands_preserve_absent_and_explicit_nulls(self):
        for method, command, base in (
            (self.server.create_kanban_column, "createKanbanColumn", {"title": "Новое"}),
            (self.server.update_kanban_column, "updateKanbanColumn", {"column_id": "c"}),
        ):
            for fields, expected in (
                ({"sort_key": "project"}, {"sortKey": "project"}),
                ({"sort_key": "project", "sort_dir": "asc"}, {"sortKey": "project", "sortDir": "asc"}),
                ({"sort_key": "project", "sort_dir": "desc", "sort_by": None},
                 {"sortKey": "project", "sortDir": "desc", "sortBy": None}),
                ({"sort_by": "title", "sort_key": None}, {"sortBy": "title", "sortKey": None}),
                ({"sort_key": None, "sort_dir": None}, {"sortKey": None, "sortDir": None}),
            ):
                with self.subTest(command=command, fields=fields):
                    self.send.reset_mock()
                    self.send.side_effect = [CAPABILITY_REPLY, {"success": True}]
                    await method({**base, **fields})
                    self.assertEqual(self.send.await_count, 2)
                    self.assertEqual(self.send.await_args.args, (command,))
                    kwargs = self.send.await_args.kwargs
                    self.assertTrue(kwargs["dryRun"])
                    self.assertEqual({k: v for k, v in kwargs.items() if k.startswith("sort")}, expected)

    async def test_live_requires_explicit_guards_and_preserves_readback(self):
        for method, base in (
            (self.server.create_kanban_column, {"title": "Новое", "column_id": "c"}),
            (self.server.update_kanban_column, {"column_id": "c"}),
        ):
            args = {**base, "dry_run": False, "sort_key": "project", "sort_dir": "desc"}
            self.send.reset_mock()
            for guard in ({}, {"confirm": "wrong", "expected_current_hash": "h"},
                          {"confirm": "UPDATE_SP_KANBAN_COLUMNS"}, {"expected_current_hash": "h"}):
                result = await method({**args, **guard})
                self.assertFalse(result["success"])
            self.send.assert_not_awaited()
            reply = {"success": True, "result": {"readbackColumn": COLUMN, "verified": True, "readbackHash": "next"}}
            self.send.side_effect = [CAPABILITY_REPLY, reply]
            result = await method({**args, "confirm": "UPDATE_SP_KANBAN_COLUMNS", "expected_current_hash": "h"})
            self.assertIs(result, reply)
            kwargs = self.send.await_args.kwargs
            self.assertFalse(kwargs["dryRun"])
            self.assertEqual(kwargs["expectedCurrentHash"], "h")
            self.assertEqual(kwargs["confirm"], "UPDATE_SP_KANBAN_COLUMNS")
            self.assertEqual(kwargs["sortKey"], "project")
            self.assertTrue(kwargs["returnBoard"])

    async def test_no_automatic_fallback_or_retry_on_sorted_move(self):
        refusal = {"success": False, "error": "Manual Kanban placement is unavailable"}
        self.send.side_effect = [CAPABILITY_REPLY, refusal]
        result = await self.server.move_task_to_kanban_column({"task_id": "t", "column_id": "c"})
        self.assertIs(result, refusal)
        self.assertEqual(self.send.await_count, 2)
        self.assertEqual(self.send.await_args.args, ("moveTaskToKanbanColumn",))

    async def test_transport_never_replays_commands_after_capability_check(self):
        client = object.__new__(PluginBridgeClient)
        client.session_id = "offline"
        client.daemon_url = "http://localhost"
        for action in COMMANDS.values():
            with self.subTest(action=action), patch.object(client, "_reconnect") as reconnect, \
                    patch("superproductivity_mcp.bridge._http_post", side_effect=TimeoutError) as post:
                args = {} if action == "getKanbanColumns" else {"dryRun": False}
                result = await client.send_command(action, **args, **REQUIRED)
                self.assertIs(result["success"], False)
                self.assertIn("не повторялась", result["error"])
                if args:
                    self.assertIn("Перечитайте доску", result["error"])
                post.assert_called_once()
                reconnect.assert_not_called()
        for action in ("getKanbanCapabilities", "getAllProjects"):
            with self.subTest(action=action), patch.object(client, "_reconnect") as reconnect, \
                    patch("superproductivity_mcp.bridge._http_post", side_effect=[TimeoutError, {"success": True}]) as post:
                self.assertTrue((await client.send_command(action))["success"])
                self.assertEqual(post.call_count, 2)
                reconnect.assert_called_once()

    async def test_real_daemon_timeout_before_and_after_dequeue_warns_without_retry(self):
        client = self.server._bridge = PluginBridgeClient()
        client.session_id = "offline"
        for consumed in (False, True):
            with self.subTest(consumed=consumed):
                local = daemon.BridgeDaemon()
                local._sessions["offline"] = 0
                delivered, responses = [], []

                def on_wait(timeout):
                    if consumed:
                        poll = object.__new__(daemon._DaemonHandler)
                        poll.path, poll._d = "/commands", local
                        poll._send_json = lambda status, items: delivered.extend(items)
                        poll.do_GET()
                    return False

                def post_offline(url, body, timeout):
                    if body["action"] == "getKanbanCapabilities":
                        return CAPABILITY_REPLY
                    handler = object.__new__(daemon._DaemonHandler)
                    handler.path, handler._d = "/session/offline/command", local
                    handler._read_body = lambda: json.dumps({**body, "_timeout": 0}).encode()
                    handler._send_json = lambda status, data: responses.append((status, data))
                    # Имитируем только ожидание, не заменяя обработчики очереди и таймаута.
                    with patch.object(daemon, "threading") as local_threads:
                        local_threads.Event.return_value.wait.side_effect = on_wait
                        handler.do_POST()
                    return responses[-1][1]

                with patch("superproductivity_mcp.bridge._http_post", side_effect=post_offline) as post, \
                        patch.object(client, "_reconnect") as reconnect:
                    result = await self.server.update_kanban_column({
                        "column_id": "c", "sort_key": "project", "dry_run": False,
                        "expected_current_hash": "fresh", "confirm": "UPDATE_SP_KANBAN_COLUMNS",
                    })
                self.assertEqual([x.args[1]["action"] for x in post.call_args_list],
                                 ["getKanbanCapabilities", "updateKanbanColumn"])
                reconnect.assert_not_called()
                message = "Timeout waiting for response to updateKanbanColumn"
                self.assertEqual(responses, [(200, {"success": False, "error": message})])
                self.assertEqual([item["action"] for item in delivered], ["updateKanbanColumn"] if consumed else [])
                self.assertEqual(local._plugin_queue, [])
                self.assertEqual(local._routing, {})
                self.assertIs(result["success"], False)
                self.assertIn(message, result["error"])
                self.assertIn("неизвестен", result["error"])
                self.assertIn("Перечитайте доску", result["error"])
                self.assertIn("не повторялась", result["error"])

    async def test_timeout_warning_only_for_live_kanban_writes(self):
        client = PluginBridgeClient()
        client.session_id = "offline"
        for action in COMMANDS.values():
            for args in ([{}] if action == "getKanbanColumns" else [{"dryRun": True}, {"dryRun": False}]):
                response = {"success": False, "error": f"Timeout waiting for response to {action}"}
                with self.subTest(action=action, args=args), \
                        patch("superproductivity_mcp.bridge._http_post", return_value=response) as post:
                    result = await client.send_command(action, **args, **REQUIRED)
                    post.assert_called_once()
                    if args.get("dryRun") is False:
                        self.assertIn("Перечитайте доску", result["error"])
                    else:
                        self.assertEqual(result, response)
        refusal = {"success": False, "error": "Current Kanban board hash mismatch"}
        with patch("superproductivity_mcp.bridge._http_post", return_value=refusal):
            self.assertIs(await client.send_command("updateKanbanColumn", dryRun=False, **REQUIRED), refusal)

    async def test_raw_stdio_initialize_tools_list_and_call(self):
        params = StdioServerParameters(
            command=sys.executable, args=["-B", str(Path(__file__).resolve()), "--offline-stdio"],
        )
        async with stdio_client(params) as (reader, writer):
            async with ClientSession(reader, writer) as session:
                initialization = await session.initialize()
                self.assertEqual(initialization.serverInfo.version, VERSION)
                tools = {tool.name: tool for tool in (await session.list_tools()).tools}
                self.assertEqual({name for name in tools if "kanban" in name}, set(COMMANDS) | {"create_kanban_board"})
                created = await session.call_tool("create_kanban_board", {"board_id": "new_board", "title": "Доска", "columns": [{"column_id": "new_column", "title": "Очередь"}]})
                payload = ast.literal_eval(created.content[0].text)["result"]
                self.assertEqual(payload["command"], "createKanbanBoard")
                self.assertEqual(payload["args"]["requiredCreateBoardVersion"], 1)
                self.assertTrue(payload["args"]["dryRun"])
                self.assertIn("delete_task", tools)
                for name in COMMANDS:
                    properties = tools[name].inputSchema["properties"]
                    self.assertIn("Точный ID", properties["board_id"]["description"])
                    self.assertNotIn("boardSelector", properties)
                    if name != "get_kanban_columns":
                        description = properties["expected_current_hash"]["description"]
                        self.assertIn("result.previousHash", description)
                        self.assertIn("result.boardStateHash", description)
                        self.assertNotIn("boardStateHash from", description)
                for name in ("create_kanban_column", "update_kanban_column"):
                    tool = tools[name]
                    self.assertIn("sort_key=project", tool.description)
                    self.assertFalse({"anyOf", "allOf", "oneOf"}.intersection(tool.inputSchema))
                    self.assertEqual(tool.inputSchema["properties"]["sort_key"]["enum"],
                                     [None, "deadline", "timeSpent", "priority", "tag", "project"])
                    self.assertNotIn("project", tool.inputSchema["properties"]["sort_by"]["enum"])
                    self.assertFalse(tool.inputSchema["additionalProperties"])
                print(f"stdio: {initialization.serverInfo.version}, tools/list: {len(tools)}, Kanban: {sum('kanban' in name for name in tools)}")
                for name, base in (("create_kanban_column", {"title": "Очередь"}),
                                   ("update_kanban_column", {"column_id": "c"})):
                    args = {**base, "sort_key": "project", "sort_dir": "desc"}
                    response = await session.call_tool(name, args)
                    self.assertFalse(response.isError)
                    payload = ast.literal_eval(response.content[0].text)["result"]
                    self.assertEqual(payload["command"], COMMANDS[name])
                    self.assertIs(payload["args"]["dryRun"], True)
                    for key, value in {**REQUIRED, "sortKey": "project", "sortDir": "desc"}.items():
                        self.assertEqual(payload["args"][key], value)
                    for invalid in ({"sort_by": "title"}, {"sort_key": "unknown"}, {"sort_dir": "up"},
                                    {"sort_by": "project"}, {"requiredProjectSortVersion": 1}):
                        response = await session.call_tool(name, {**args, **invalid})
                        self.assertTrue(response.isError or response.content[0].text.startswith("Error: invalid arguments"))
                response = await session.call_tool("get_kanban_columns", {"include_tasks": True, "board_id": "b"})
                payload = ast.literal_eval(response.content[0].text)["result"]
                self.assertIs(payload["args"]["includeTasks"], True)
                self.assertEqual(payload["board"]["columns"], [COLUMN])
                self.assertNotIn("boardSelector", payload["args"])
                for name, args in (
                    ("move_task_to_kanban_column", {"task_id": "a", "column_id": "manual"}),
                    ("update_kanban_column", {"column_id": "c", "sort_key": "project"}),
                ):
                    response = await session.call_tool(name, {"board": "Доска", **args})
                    preview = ast.literal_eval(response.content[0].text)["result"]
                    self.assertEqual(preview["args"]["boardSelector"], "Доска")
                    self.assertNotIn("boardId", preview["args"])
                    self.assertTrue(preview["args"]["dryRun"])
                    self.assertEqual(preview["previousHash"], payload["boardStateHash"])
                    self.assertNotEqual(preview["previousHash"], preview["board"]["boardStateHash"])
                    self.assertEqual(preview["nextHash"], preview["board"]["boardStateHash"])


class OfflineBridge:
    """Изолированный транспорт только для реального MCP stdio в дочернем процессе."""

    session_id = "offline"

    def start(self):
        pass

    def stop(self):
        pass

    async def send_command(self, command, **kwargs):
        if command == "getKanbanCapabilities":
            return {"success": True, "result": {**CAPABILITIES, "createBoardVersion": 1,
                    "capabilities": {"createBoardVersion": 1, "viewsEnabled": True}}}
        if command not in ("createKanbanColumn", "updateKanbanColumn", "getKanbanColumns", "moveTaskToKanbanColumn", "createKanbanBoard"):
            raise AssertionError(command)
        if kwargs.get("dryRun") is False:
            raise AssertionError("В stdio-тесте разрешён только предварительный просмотр")
        result = {"command": command, "args": kwargs, "board": {"columns": [COLUMN]}}
        if command == "getKanbanColumns":
            result.update(boardStateHash="current")
            result["board"]["boardStateHash"] = "current"
        else:
            result.update(previousHash="current", nextHash="preview")
            result["board"]["boardStateHash"] = "preview"
        return {"success": True, "result": result}


if __name__ == "__main__":
    if sys.argv[1:] == ["--offline-stdio"]:
        with (patch.object(server_module, "PluginBridgeClient", OfflineBridge),
              patch.object(server_module, "LocalRestAPIClient"),
              patch.object(SuperProductivityMCPServer, "setup_logging")):
            server_module.main()
    else:
        unittest.main()
