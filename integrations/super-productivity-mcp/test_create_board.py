import sys
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock, call

sys.path.insert(0, str(Path(__file__).parent / "release" / "mcp"))
from jsonschema import ValidationError, validate
from superproductivity_mcp.server import SuperProductivityMCPServer


class CreateBoardTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.server = object.__new__(SuperProductivityMCPServer)
        self.server._bridge = MagicMock()
        self.bridge = self.server._bridge.send_command = AsyncMock()
        self.base = {"board_id": "board_1", "title": " Доска ", "columns": [
            {"column_id": "col_1", "title": " Очередь ", "sort_key": "project", "is_untagged": False}]}
        self.capabilities = {"contractVersion": 20, "projectSortVersion": 1,
                             "createBoardVersion": 1,
                             "capabilities": {"createBoardVersion": 1, "viewsEnabled": True}}

    async def test_preview_and_live_exact_payload(self):
        for extra in ({}, {"cols": 2, "dry_run": False, "expected_current_hash": "a" * 64,
                           "confirm": "CREATE_SP_KANBAN_BOARD", "return_board": False}):
            self.bridge.reset_mock()
            self.bridge.side_effect = [{"success": True, "result": self.capabilities}, {"success": True}]
            self.assertTrue((await self.server.create_kanban_board({**self.base, **extra}))["success"])
            payload = {"boardId": "board_1", "title": "Доска", "columns": [{"columnId": "col_1",
                       "title": "Очередь", "sortKey": "project", "isUntagged": False}],
                       "dryRun": extra.get("dry_run", True), "returnBoard": extra.get("return_board", True),
                       "requiredContractVersion": 20, "requiredProjectSortVersion": 1, "requiredCreateBoardVersion": 1}
            for key, target in (("cols", "cols"), ("confirm", "confirm"), ("expected_current_hash", "expectedCurrentHash")):
                if key in extra:
                    payload[target] = extra[key]
            self.assertEqual(self.bridge.await_args_list, [call("getKanbanCapabilities"), call("createKanbanBoard", **payload)])

    async def test_bad_input_never_reaches_bridge(self):
        bad = [
            {"board": "other"}, {"board_id": "constructor"}, {"board_id": "col_1"},
            {"board_id": "a\n"}, {"title": "   "}, {"title": "x\x00"}, {"cols": True}, {"cols": 2.0},
            {"dry_run": False}, {"dry_run": False, "confirm": "CREATE_SP_KANBAN_BOARD", "expected_current_hash": "A" * 64},
            {"columns": []}, {"columns": [self.base["columns"][0]] * 2},
            {"columns": [{"column_id": "c", "title": "x", "task_ids": []}]},
            {"columns": [{"column_id": "c", "title": "x", "due_state": None}]},
            {"columns": [{"column_id": "c", "title": "x", "sort_by": "title", "sort_key": "project"}]},
            {"columns": [{"column_id": "c", "title": "x", "task_done_state": 1.0}]},
        ]
        for change in bad:
            with self.subTest(change=change):
                self.assertFalse((await self.server.create_kanban_board({**self.base, **change}))["success"])
        self.bridge.assert_not_awaited()

    async def test_capability_refusal_is_strict(self):
        for key, value in (("createBoardVersion", True), ("createBoardVersion", 1.0),
                           ("capabilities", {}), ("capabilities", {"createBoardVersion": 1, "viewsEnabled": 1}),
                           ("capabilities", {"createBoardVersion": True, "viewsEnabled": True})):
            self.bridge.reset_mock()
            self.bridge.side_effect = None
            self.bridge.return_value = {"success": True, "result": {**self.capabilities, key: value}}
            self.assertFalse((await self.server.create_kanban_board(self.base))["success"])
            self.bridge.assert_awaited_once_with("getKanbanCapabilities")

    async def test_disabled_views_give_an_action_instead_of_a_version_error(self):
        self.capabilities["capabilities"]["viewsEnabled"] = False
        self.bridge.return_value = {"success": True, "result": self.capabilities}
        reply = await self.server.create_kanban_board(self.base)
        self.assertIn("Включите", reply["error"])
        self.bridge.assert_awaited_once_with("getKanbanCapabilities")

    def test_schema_rejects_unknown_nested_fields_and_null(self):
        schema = self.server._kanban_create_board_input_schema()
        validate(self.base, schema)
        for column in ({"column_id": "c", "title": "x", "task_ids": []},
                       {"column_id": "c", "title": "x", "sort_dir": None}):
            with self.assertRaises(ValidationError):
                validate({**self.base, "columns": [column]}, schema)


if __name__ == "__main__":
    unittest.main()
