#!/usr/bin/env python3
# MCP Server for Super Productivity Integration

import asyncio
from copy import deepcopy
from jsonschema import ValidationError, validate
import logging
import os
import re
import sys
import time as _time
from datetime import date, datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional

import mcp.server.stdio
import mcp.types as types
from mcp.server import NotificationOptions, Server
from mcp.server.models import InitializationOptions

from superproductivity_mcp.bridge import PluginBridgeClient
from superproductivity_mcp.local_rest import LocalRestAPIClient
from superproductivity_mcp import __version__


KANBAN_CONTRACT_VERSION = 20
KANBAN_PROJECT_SORT_VERSION = 1
KANBAN_CURRENT_HASH_DESCRIPTION = (
    "Хеш текущей доски: result.previousHash из успешного dry-run или result.boardStateHash "
    "из свежего get_kanban_columns для одной доски. В dry-run поля result.nextHash и "
    "result.board.boardStateHash описывают будущее состояние и не подходят для записи."
)
KANBAN_COMMANDS = frozenset({
    "getKanbanColumns", "moveTaskToKanbanColumn", "createKanbanColumn",
    "updateKanbanColumn", "deleteKanbanColumn", "reorderKanbanColumns", "updateKanbanBoard", "createKanbanBoard",
})


EXPLAIN_TOPICS = {
    "tools": """
Tool hierarchy:

Primary: get_tasks, update_task, create_task
Convenience: get_subtasks (by partial name), get_tasks_by_tag (by partial tag name), get_completed_tasks
Discovery: get_projects, get_tags (rarely needed — use tag names directly)
Actions: complete_task, convert_to_subtask, show_notification
Batch: create_tasks (multiple tasks, one round trip)
Setup: create_project, create_tag
Project backlog: enable_project_backlog, move_task_to_backlog, move_task_from_backlog
Project support-index: update_project_or_equivalent, readback_project_and_task_state
Project support-index cleanup: prune_support_index_records, delete_support_index_key
Project safe update: readback_project_state, update_project, rename_project
Project archive: readback_project_archive_state, archive_project, unarchive_project
Tag cleanup: delete_tag
Kanban: get_kanban_columns, move_task_to_kanban_column
Kanban columns: create_kanban_column, update_kanban_column, delete_kanban_column, reorder_kanban_columns
Kanban SP 20.4.0: update_kanban_board; сортировка по проектам: sort_key=project, sort_dir=asc или desc
Новая доска: create_kanban_board с board_id, title и columns. По умолчанию предпросмотр.
Для записи нужны dry_run=false, expected_current_hash из result.previousHash и confirm=CREATE_SP_KANBAN_BOARD.
Focus: get_focus_state (read-only local REST API)
Sync: trigger_sync (manual side effect)
Debug: debug_directories
""".strip(),

    "filters": """
get_tasks params. Default: open, top-level tasks only.

project_id     string  —      Project ID (from get_projects)
task_id        string  —      Single task lookup by ID
search         string  —      Case-insensitive title substring
include_done   bool    false  Include completed tasks
include_subtasks bool  false  Include subtasks
due_before     string  —      YYYY-MM-DD — due on or before
due_after      string  —      YYYY-MM-DD — due on or after
is_today       bool    false  Due today OR tagged TODAY

Tag labels are resolved inline in every response — tagIds not returned.
""".strip(),

    "scheduling": """
Scheduling fields (on create_task and update_task):

  due_day       YYYY-MM-DD string — date-only due date
  due_datetime  ISO 8601 string or ms timestamp — due date + time

Time estimate / time spent (on create_task and update_task):

  time_estimate  "2h" | "30m" | "2h30m" | "1.5h" | integer ms
  time_spent     same format

Special values (use as project or tag name):
  TODAY   — built-in Today tag; adds task to Today view
  INBOX   — default inbox project

Examples:
  due_day: "2026-04-25"
  due_datetime: "2026-04-25T14:00:00"
  time_estimate: "2h30m"
""".strip(),

    "discovery": """
Common patterns:

Scope by project:
  get_projects() → note name/ID → get_tasks(project_id=...)

Today's work:
  get_tasks(is_today=true)

Weekly review:
  get_completed_tasks(since_days=7)

Drill into a task:
  get_tasks(search="partial name") → get_tasks(task_id=...)

Subtasks (no IDs needed):
  get_subtasks(task_name="partial") → resolves parent automatically

Tag-based:
  get_tasks_by_tag(tag_name="urgent") → partial name match

Batch capture:
  create_tasks(tasks=[{title: ..., due_day: ..., tags: [...]}, ...])

Tags by name (no get_tags needed):
  create_task(title="Fix login", tags=["urgent", "backend"])
  update_task(task_id="...", add_tags=["in-progress"], remove_tags=["backlog"])
""".strip(),
}


def today_str() -> str:
    """Return today's date as YYYY-MM-DD."""
    return date.today().isoformat()


def parse_duration(value) -> Optional[int]:
    """Parse duration to milliseconds.

    Accepts:
      int/float  — treated as ms already
      "2h"       → 7200000
      "30m"      → 1800000
      "2h30m"    → 9000000
      "1.5h"     → 5400000
    Returns None for None input.
    """
    if value is None:
        return None
    if isinstance(value, (int, float)):
        return int(value)
    s = str(value).strip().lower()
    # compound: 2h30m
    m = re.fullmatch(r'(\d+(?:\.\d+)?)h(\d+)m', s)
    if m:
        return int((float(m.group(1)) * 60 + int(m.group(2))) * 60 * 1000)
    # hours: 2h or 1.5h
    m = re.fullmatch(r'(\d+(?:\.\d+)?)h', s)
    if m:
        return int(float(m.group(1)) * 3600 * 1000)
    # minutes: 30m
    m = re.fullmatch(r'(\d+(?:\.\d+)?)m', s)
    if m:
        return int(float(m.group(1)) * 60 * 1000)
    # plain number string
    try:
        return int(float(s))
    except (ValueError, TypeError):
        return None


def parse_due_day(value) -> Optional[str]:
    """Accept YYYY-MM-DD string or None. Returns None for invalid format."""
    if not value:
        return None
    if re.fullmatch(r'\d{4}-\d{2}-\d{2}', str(value)):
        return str(value)
    return None


def parse_due_datetime(value) -> Optional[int]:
    """Accept ms timestamp (int) or ISO 8601 string. Returns ms timestamp."""
    if value is None:
        return None
    if isinstance(value, (int, float)):
        return int(value)
    try:
        dt = datetime.fromisoformat(str(value))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return int(dt.timestamp() * 1000)
    except (ValueError, TypeError):
        return None


def merge_tag_ids(current: list, add: list, remove: list) -> list:
    """Additive tag merge. Order: existing (minus removed) + new."""
    result = [t for t in current if t not in remove]
    for t in add:
        if t not in result:
            result.append(t)
    return result


def apply_task_filters(tasks: list, args: dict) -> list:
    """Apply get_tasks filter args to a list. Pure — no I/O."""
    task_id = args.get("task_id")
    if task_id:
        return [t for t in tasks if t.get("id") == task_id]

    if args.get("project_id"):
        tasks = [t for t in tasks if t.get("projectId") == args["project_id"]]

    if not args.get("include_done", False):
        tasks = [t for t in tasks if not t.get("isDone")]

    if not args.get("include_subtasks", False):
        # Detect subtasks via parent's subTaskIds rather than child's parentId.
        # SP does not set parentId on a child when we update the parent's subTaskIds,
        # so parentId is not a reliable subtask indicator.
        subtask_ids = {sid for t in tasks for sid in t.get("subTaskIds", [])}
        tasks = [t for t in tasks if t["id"] not in subtask_ids]

    if args.get("search"):
        needle = args["search"].lower()
        tasks = [t for t in tasks if needle in t.get("title", "").lower()]

    if args.get("is_today"):
        today = today_str()
        tasks = [
            t for t in tasks
            if t.get("dueDay") == today or "TODAY" in t.get("tagIds", [])
        ]

    if args.get("due_before"):
        tasks = [t for t in tasks if t.get("dueDay") and t["dueDay"] <= args["due_before"]]

    if args.get("due_after"):
        tasks = [t for t in tasks if t.get("dueDay") and t["dueDay"] >= args["due_after"]]

    return tasks


def filter_completed_since(tasks: list, since_days: int, now_ms: int = None) -> list:
    """Filter to tasks completed within the last since_days days."""
    if now_ms is None:
        now_ms = int(_time.time() * 1000)
    cutoff = now_ms - (since_days * 86400 * 1000)
    return [t for t in tasks if t.get("doneOn") and t["doneOn"] >= cutoff]


def validate_archive_project_args(
    args: Dict[str, Any],
    confirm_token: str = "ARCHIVE_SP_PROJECT"
) -> List[str]:
    """Validate archive/unarchive write gates without touching Super Productivity."""
    problems: List[str] = []
    dry_run = args.get("dry_run", True)
    if not isinstance(dry_run, bool):
        problems.append("INVALID_DRY_RUN")
        return problems
    if dry_run:
        return problems
    confirm = args.get("confirm")
    if not confirm:
        problems.append("MISSING_CONFIRM")
    elif confirm != confirm_token:
        problems.append("BAD_CONFIRM")
    if not (args.get("expected_state_hash") or args.get("expected_current_hash")):
        problems.append("MISSING_EXPECTED_STATE_HASH")
    return problems


def validate_project_update_args(
    args: Dict[str, Any],
    confirm_token: str = "UPDATE_SP_PROJECT"
) -> List[str]:
    """Validate project update/rename write gates without touching Super Productivity."""
    problems: List[str] = []
    dry_run = args.get("dry_run", True)
    if not isinstance(dry_run, bool):
        problems.append("INVALID_DRY_RUN")
        return problems
    if dry_run:
        return problems
    confirm = args.get("confirm")
    if not confirm:
        problems.append("MISSING_CONFIRM")
    elif confirm != confirm_token:
        problems.append("BAD_CONFIRM")
    if not (args.get("expected_state_hash") or args.get("expected_current_hash")):
        problems.append("MISSING_EXPECTED_STATE_HASH")
    if not (args.get("updates") or args.get("title") or args.get("new_title")):
        problems.append("MISSING_PROJECT_UPDATE")
    return problems


def validate_support_index_prune_args(
    args: Dict[str, Any],
    confirm_token: str = "PRUNE_SP_SUPPORT_INDEX_RECORDS"
) -> List[str]:
    """Validate support-index record prune gates without touching Super Productivity."""
    problems: List[str] = []
    dry_run = args.get("dry_run", True)
    if not isinstance(dry_run, bool):
        problems.append("INVALID_DRY_RUN")
        return problems
    if dry_run:
        return problems
    confirm = args.get("confirm")
    if not confirm:
        problems.append("MISSING_CONFIRM")
    elif confirm != confirm_token:
        problems.append("BAD_CONFIRM")
    if not args.get("expected_current_hash"):
        problems.append("MISSING_EXPECTED_CURRENT_HASH")
    record_ids = args.get("record_ids", [])
    if not isinstance(record_ids, list) or not [str(item).strip() for item in record_ids if str(item).strip()]:
        problems.append("MISSING_RECORD_IDS")
    return problems


def validate_support_index_delete_key_args(
    args: Dict[str, Any],
    confirm_token: str = "DELETE_SP_SUPPORT_INDEX_KEY"
) -> List[str]:
    """Validate support-index key clearing gates without touching Super Productivity."""
    problems: List[str] = []
    dry_run = args.get("dry_run", True)
    if not isinstance(dry_run, bool):
        problems.append("INVALID_DRY_RUN")
        return problems
    if dry_run:
        return problems
    confirm = args.get("confirm")
    if not confirm:
        problems.append("MISSING_CONFIRM")
    elif confirm != confirm_token:
        problems.append("BAD_CONFIRM")
    if not args.get("expected_current_hash"):
        problems.append("MISSING_EXPECTED_CURRENT_HASH")
    return problems


def validate_delete_tag_args(
    args: Dict[str, Any],
    confirm_token: str = "DELETE_SP_TAG"
) -> List[str]:
    """Validate guarded tag deletion gates without touching Super Productivity."""
    problems: List[str] = []
    dry_run = args.get("dry_run", True)
    if not isinstance(dry_run, bool):
        problems.append("INVALID_DRY_RUN")
        return problems
    if dry_run:
        return problems
    confirm = args.get("confirm")
    if not confirm:
        problems.append("MISSING_CONFIRM")
    elif confirm != confirm_token:
        problems.append("BAD_CONFIRM")
    if not args.get("expected_current_hash"):
        problems.append("MISSING_EXPECTED_CURRENT_HASH")
    return problems


def validate_kanban_move_args(
    args: Dict[str, Any],
    confirm_token: str = "MOVE_SP_TASK_TO_KANBAN_COLUMN"
) -> List[str]:
    """Validate guarded Kanban column move gates without touching Super Productivity."""
    problems: List[str] = []
    dry_run = args.get("dry_run", True)
    if not isinstance(dry_run, bool):
        problems.append("INVALID_DRY_RUN")
        return problems
    if dry_run:
        return problems
    confirm = args.get("confirm")
    if not confirm:
        problems.append("MISSING_CONFIRM")
    elif confirm != confirm_token:
        problems.append("BAD_CONFIRM")
    if not args.get("expected_current_hash"):
        problems.append("MISSING_EXPECTED_CURRENT_HASH")
    return problems


def validate_kanban_column_args(
    args: Dict[str, Any],
    confirm_token: str = "UPDATE_SP_KANBAN_COLUMNS"
) -> List[str]:
    """Validate guarded Kanban column config gates without touching Super Productivity."""
    problems: List[str] = []
    dry_run = args.get("dry_run", True)
    if not isinstance(dry_run, bool):
        problems.append("INVALID_DRY_RUN")
        return problems
    if dry_run:
        return problems
    confirm = args.get("confirm")
    if not confirm:
        problems.append("MISSING_CONFIRM")
    elif confirm != confirm_token:
        problems.append("BAD_CONFIRM")
    if not args.get("expected_current_hash"):
        problems.append("MISSING_EXPECTED_CURRENT_HASH")
    if not (
        args.get("column_id")
        or args.get("column_title")
        or args.get("column_ids")
        or args.get("layout")
        or "cols" in args
        or "board_cols" in args
    ):
        problems.append("MISSING_COLUMN_MUTATION")
    return problems


class SuperProductivityMCPServer:
    def __init__(self):
        self.server = Server("super-productivity")
        self._tag_cache: Dict[str, str] = {}
        self._bridge = PluginBridgeClient()
        self._local_rest = LocalRestAPIClient()
        self.setup_logging()
        self.setup_tools()

    def _bool_arg(self, args: Dict[str, Any], name: str, default: bool) -> bool:
        if name not in args or args.get(name) is None:
            return default
        value = args.get(name)
        if isinstance(value, bool):
            return value
        raise ValueError(f"{name} must be a boolean")

    def _require_expected_hash_for_apply(self, args: Dict[str, Any], dry_run: bool) -> Optional[Dict[str, Any]]:
        if not dry_run and not args.get("expected_current_hash"):
            return {
                "success": False,
                "error": "expected_current_hash is required when dry_run=false"
            }
        return None

    def _project_archive_input_schema(self, operation: str) -> Dict[str, Any]:
        live_token = "ARCHIVE_SP_PROJECT" if operation == "archive" else "UNARCHIVE_SP_PROJECT"
        properties: Dict[str, Any] = {
            "project": {"type": "string", "description": "Project title or ID"},
            "project_id": {"type": "string", "description": "Project ID, if already known"},
            "project_title": {"type": "string", "description": "Optional expected project title; checked by the companion plugin when project_id is used"},
            "dry_run": {"type": "boolean", "default": True},
            "expected_state_hash": {"type": "string"},
            "expected_current_hash": {"type": "string", "description": "Alias for expected_state_hash"},
            "confirm": {"type": "string", "description": f"Live apply token: {live_token}"},
            "include_tasks": {"type": "boolean", "default": False},
            "return_project": {"type": "boolean", "default": True},
        }
        if operation == "archive":
            properties.update({
                "require_no_open_tasks": {"type": "boolean", "default": True},
                "require_marker": {"type": "string"},
                "keep_project_ids": {"type": "array", "items": {"type": "string"}},
            })
        return {
            "type": "object",
            "properties": properties,
            "anyOf": [
                {"required": ["project"]},
                {"required": ["project_id"]}
            ]
        }

    def _project_update_input_schema(self, operation: str) -> Dict[str, Any]:
        live_token = "RENAME_SP_PROJECT" if operation == "rename" else "UPDATE_SP_PROJECT"
        properties: Dict[str, Any] = {
            "project": {"type": "string", "description": "Project title or ID"},
            "project_id": {"type": "string", "description": "Project ID, if already known"},
            "project_title": {
                "type": "string",
                "description": "Optional expected current project title; checked by the companion plugin when project_id is used"
            },
            "dry_run": {"type": "boolean", "default": True},
            "expected_state_hash": {"type": "string"},
            "expected_current_hash": {"type": "string", "description": "Alias for expected_state_hash"},
            "confirm": {"type": "string", "description": f"Live apply token: {live_token}"},
            "include_tasks": {"type": "boolean", "default": False},
            "return_project": {"type": "boolean", "default": True},
        }
        if operation == "rename":
            properties["new_title"] = {"type": "string", "description": "New project title"}
        else:
            properties["title"] = {"type": "string", "description": "Optional title shortcut"}
            properties["updates"] = {
                "type": "object",
                "description": "Allowed project updates: title, description/notes/note, isEnableBacklog/is_enable_backlog",
                "properties": {
                    "title": {"type": "string"},
                    "description": {"type": "string"},
                    "notes": {"type": "string"},
                    "note": {"type": "string"},
                    "isEnableBacklog": {"type": "boolean"},
                    "is_enable_backlog": {"type": "boolean"},
                },
                "additionalProperties": False,
            }
        identity_gate = {
            "anyOf": [
                {"required": ["project"]},
                {"required": ["project_id"]}
            ]
        }
        update_gate = {"required": ["new_title"]} if operation == "rename" else {
            "anyOf": [
                {"required": ["updates"]},
                {"required": ["title"]}
            ]
        }
        return {
            "type": "object",
            "properties": properties,
            "allOf": [identity_gate, update_gate]
        }

    def _support_index_prune_input_schema(self) -> Dict[str, Any]:
        return {
            "type": "object",
            "properties": {
                "project": {"type": "string", "description": "Project title or ID"},
                "project_id": {"type": "string", "description": "Project ID, if already known"},
                "record_ids": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "Support-index record IDs to remove from the selected key"
                },
                "support_index_key": {
                    "type": "string",
                    "description": "Optional exact plugin synced-data key; defaults to codex_sp_v5_support_index:<projectId>"
                },
                "dry_run": {"type": "boolean", "default": True},
                "expected_current_hash": {"type": "string"},
                "confirm": {"type": "string", "description": "Live apply token: PRUNE_SP_SUPPORT_INDEX_RECORDS"},
                "return_index": {"type": "boolean", "default": False},
            },
            "required": ["record_ids"],
            "anyOf": [
                {"required": ["project"]},
                {"required": ["project_id"]}
            ]
        }

    def _support_index_delete_key_input_schema(self) -> Dict[str, Any]:
        return {
            "type": "object",
            "properties": {
                "project": {"type": "string", "description": "Project title or ID"},
                "project_id": {"type": "string", "description": "Project ID, if already known"},
                "support_index_key": {
                    "type": "string",
                    "description": "Optional exact plugin synced-data key; defaults to codex_sp_v5_support_index:<projectId>"
                },
                "dry_run": {"type": "boolean", "default": True},
                "expected_current_hash": {"type": "string"},
                "confirm": {"type": "string", "description": "Live apply token: DELETE_SP_SUPPORT_INDEX_KEY"},
                "return_index": {"type": "boolean", "default": False},
            },
            "anyOf": [
                {"required": ["project"]},
                {"required": ["project_id"]}
            ]
        }

    @staticmethod
    def _delete_task_input_schema() -> Dict[str, Any]:
        return {
            "type": "object",
            "properties": {
                "task_id": {"type": "string", "pattern": "^[A-Za-z0-9_-]{1,128}$"},
                "dry_run": {"type": "boolean", "default": True},
                "expected_current_hash": {"type": "string", "pattern": "^[a-f0-9]{64}$"},
                "confirm": {"const": "DELETE_SP_TASK"},
            },
            "required": ["task_id"],
            "additionalProperties": False,
            "if": {"properties": {"dry_run": {"const": False}}, "required": ["dry_run"]},
            "then": {"required": ["expected_current_hash", "confirm"]},
        }

    def _delete_tag_input_schema(self) -> Dict[str, Any]:
        return {
            "type": "object",
            "properties": {
                "tag": {"type": "string", "description": "Tag title or ID"},
                "tag_id": {"type": "string", "description": "Tag ID, if already known"},
                "tag_title": {"type": "string", "description": "Optional expected current tag title; checked by the companion plugin when tag_id is used"},
                "dry_run": {"type": "boolean", "default": True},
                "expected_current_hash": {"type": "string", "description": "Fresh tagTree hash from a delete_tag dry-run or get_menu_tree(tree=tag)"},
                "confirm": {"type": "string", "description": "Live apply token: DELETE_SP_TAG"},
                "require_no_tasks": {"type": "boolean", "default": True},
                "return_tree": {"type": "boolean", "default": False},
            },
            "anyOf": [
                {"required": ["tag"]},
                {"required": ["tag_id"]}
            ]
        }

    def _kanban_board_selector_properties(self) -> Dict[str, Any]:
        return {
            "board": {"type": "string", "description": "ID либо название доски. Все переданные условия должны указывать на одну доску."},
            "board_id": {"type": "string", "description": "Точный ID доски. Не используется как название."},
            "board_title": {"type": "string", "description": "Название доски. Если передан board_id, название также должно совпасть."},
        }

    def _kanban_columns_input_schema(self) -> Dict[str, Any]:
        return {
            "type": "object",
            "properties": {
                **self._kanban_board_selector_properties(),
                "include_tasks": {"type": "boolean", "default": False},
            },
            "additionalProperties": False,
        }

    def _kanban_move_input_schema(self) -> Dict[str, Any]:
        return {
            "type": "object",
            "properties": {
                "task_id": {"type": "string"},
                **self._kanban_board_selector_properties(),
                "column_id": {"type": "string", "description": "Kanban panel/column ID"},
                "column_title": {"type": "string", "description": "Kanban panel/column title"},
                "position": {
                    "type": "string",
                    "enum": ["top", "bottom"],
                    "default": "top",
                    "description": "Fallback edge placement when index/before_task_id/after_task_id is not provided",
                },
                "index": {
                    "type": "integer",
                    "minimum": 0,
                    "description": "Insert at this zero-based manual column index",
                },
                "before_task_id": {
                    "type": "string",
                    "description": "Insert immediately before this task in the target column",
                },
                "after_task_id": {
                    "type": "string",
                    "description": "Insert immediately after this task in the target column",
                },
                "dry_run": {"type": "boolean", "default": True},
                "expected_current_hash": {
                    "type": "string",
                    "description": KANBAN_CURRENT_HASH_DESCRIPTION,
                },
                "confirm": {"type": "string", "description": "Live apply token: MOVE_SP_TASK_TO_KANBAN_COLUMN"},
                "return_board": {"type": "boolean", "default": True},
            },
            "required": ["task_id"],
            "additionalProperties": False,
            "anyOf": [
                {"required": ["column_id"]},
                {"required": ["column_title"]},
            ],
        }

    def _kanban_column_filter_properties(self) -> Dict[str, Any]:
        return {
            "included_tag_ids": {"type": "array", "items": {"type": "string"}},
            "excluded_tag_ids": {"type": "array", "items": {"type": "string"}},
            "included_tags_match": {"type": "string", "enum": ["all", "any"]},
            "excluded_tags_match": {"type": "string", "enum": ["all", "any"]},
            "task_done_state": {"type": "integer", "enum": [1, 2, 3]},
            "scheduled_state": {"type": "integer", "enum": [1, 2, 3]},
            "backlog_state": {"type": "integer", "enum": [1, 2, 3]},
            "is_parent_tasks_only": {"type": "boolean"},
            "project_ids": {"type": "array", "items": {"type": "string"}},
            "due_state": {"type": ["string", "null"], "enum": [None, "overdue", "todayOrOverdue", "today", "tomorrow", "next7Days", "thisWeek", "nextWeek", "thisMonth", "nextMonth", "none"]},
            "deadline_state": {"type": ["string", "null"], "enum": [None, "overdue", "todayOrOverdue", "today", "tomorrow", "next7Days", "thisWeek", "nextWeek", "thisMonth", "nextMonth", "none"]},
            "estimate_rule": {"type": ["string", "null"], "pattern": r"^(none|[1-9][0-9]*)$"},
            "time_spent_rule": {"type": ["string", "null"], "pattern": r"^(none|[1-9][0-9]*)$"},
            "priority_rule": {"type": ["string", "null"], "enum": [None, "none", "1", "2", "3"]},
            "is_untagged": {"type": "boolean"},
            "sort_by": {
                "type": ["string", "null"], "enum": [None, "dueDate", "created", "title", "timeEstimate"],
                "description": "Сортировка по полям задачи. Ненулевое значение заменяет sort_key. Для проектов используйте sort_key=project.",
            },
            "sort_key": {
                "type": ["string", "null"], "enum": [None, "deadline", "timeSpent", "priority", "tag", "project"],
                "description": "project сортирует задачи по порядку проектов в SP 20.4.0. Ненулевое значение заменяет sort_by. Чтобы снять сортировку, передайте null в обоих полях.",
            },
            "sort_dir": {
                "type": ["string", "null"], "enum": [None, "asc", "desc"],
                "description": "Направление для sort_key или sort_by. При изменении колонки пропуск сохраняет направление, null сбрасывает его на asc.",
            },
        }

    def _kanban_sort_constraint(self) -> Dict[str, Any]:
        # В запросе разрешено очистить один режим и одновременно задать другой.
        return {"not": {
            "required": ["sort_by", "sort_key"],
            "properties": {"sort_by": {"type": "string"}, "sort_key": {"type": "string"}},
        }}

    def _kanban_create_board_input_schema(self) -> Dict[str, Any]:
        filters = deepcopy(self._kanban_column_filter_properties())
        for field in filters.values():
            if isinstance(field.get("type"), list):
                field["type"] = "string"
            if "enum" in field:
                field["enum"] = [value for value in field["enum"] if value is not None]
        identifier = {"type": "string", "pattern": r"^(?!(?:__proto__|constructor|prototype)$)[A-Za-z0-9_-]{1,100}$"}
        title = {"type": "string", "minLength": 1, "pattern": r"^[^\x00-\x1f\x7f]*$"}
        return {
            "type": "object", "additionalProperties": False,
            "required": ["board_id", "title", "columns"],
            "properties": {
                "board_id": identifier, "title": title,
                "columns": {"type": "array", "minItems": 1, "maxItems": 12, "items": {
                    "type": "object", "additionalProperties": False,
                    "required": ["column_id", "title"],
                    "properties": {"column_id": identifier, "title": title, **filters},
                    "allOf": [self._kanban_sort_constraint()],
                }},
                "cols": {"type": "integer", "minimum": 2, "maximum": 12},
                "dry_run": {"type": "boolean", "default": True},
                "expected_current_hash": {"type": "string", "pattern": "^[0-9a-f]{64}$", "minLength": 64, "maxLength": 64},
                "confirm": {"type": "string", "const": "CREATE_SP_KANBAN_BOARD"},
                "return_board": {"type": "boolean", "default": True},
            },
            "allOf": [{"if": {"properties": {"dry_run": {"const": False}}, "required": ["dry_run"]},
                       "then": {"required": ["confirm", "expected_current_hash"]}}],
        }

    def _kanban_update_board_input_schema(self) -> Dict[str, Any]:
        return {
            "type": "object",
            "properties": {
                **self._kanban_column_gate_properties(),
                "layout": {"type": "string", "enum": ["list", "board"]},
                "cols": {"type": "integer", "minimum": 1, "maximum": 1000, "description": "Adapter write safety limit; not an upstream storage limit"},
                "board_cols": {"type": "integer", "minimum": 2, "maximum": 1000, "description": "Adapter write safety limit; larger existing values remain readable"},
            },
            "anyOf": [{"required": [field]} for field in ["layout", "cols", "board_cols"]],
            "additionalProperties": False,
        }

    def _kanban_column_gate_properties(self) -> Dict[str, Any]:
        return {
            **self._kanban_board_selector_properties(),
            "dry_run": {"type": "boolean", "default": True},
            "expected_current_hash": {
                "type": "string",
                "description": KANBAN_CURRENT_HASH_DESCRIPTION,
            },
            "confirm": {"type": "string", "description": "Live apply token: UPDATE_SP_KANBAN_COLUMNS"},
            "return_board": {"type": "boolean", "default": True},
        }

    def _kanban_create_column_input_schema(self) -> Dict[str, Any]:
        properties = {
            **self._kanban_column_gate_properties(),
            "title": {"type": "string"},
            "column_id": {
                "type": "string",
                "description": "Stable new column ID; required for live apply to avoid generated-ID surprises",
            },
            **self._kanban_column_filter_properties(),
            "position": {"type": "string", "enum": ["end", "start"], "default": "end"},
        }
        return {
            "type": "object",
            "properties": properties,
            "required": ["title"],
            "allOf": [self._kanban_sort_constraint()],
            "additionalProperties": False,
        }

    def _kanban_update_column_input_schema(self) -> Dict[str, Any]:
        properties = {
            **self._kanban_column_gate_properties(),
            "column_id": {"type": "string", "description": "Kanban panel/column ID"},
            "column_title": {"type": "string", "description": "Kanban panel/column title"},
            "title": {"type": "string", "description": "New column title"},
            **self._kanban_column_filter_properties(),
        }
        return {
            "type": "object",
            "properties": properties,
            "allOf": [self._kanban_sort_constraint()],
            "anyOf": [
                {"required": ["column_id"]},
                {"required": ["column_title"]},
            ],
            "additionalProperties": False,
        }

    def _kanban_delete_column_input_schema(self) -> Dict[str, Any]:
        properties = {
            **self._kanban_column_gate_properties(),
            "column_id": {"type": "string", "description": "Kanban panel/column ID"},
            "column_title": {"type": "string", "description": "Kanban panel/column title"},
            "require_no_visible_tasks": {"type": "boolean", "default": True},
        }
        return {
            "type": "object",
            "properties": properties,
            "anyOf": [
                {"required": ["column_id"]},
                {"required": ["column_title"]},
            ],
            "additionalProperties": False,
        }

    def _kanban_reorder_columns_input_schema(self) -> Dict[str, Any]:
        properties = {
            **self._kanban_column_gate_properties(),
            "column_ids": {"type": "array", "items": {"type": "string"}},
        }
        return {
            "type": "object",
            "properties": properties,
            "required": ["column_ids"],
            "additionalProperties": False,
        }

    def _set_tree_input_schema(self, item_kind: str) -> Dict[str, Any]:
        item_label = "project" if item_kind == "p" else "tag"
        return {
            "type": "object",
            "properties": {
                "tree": {
                    "type": "array",
                    "items": {"$ref": "#/$defs/menuTreeNode"}
                },
                "dry_run": {"type": "boolean", "default": True},
                "expected_current_hash": {"type": "string"},
                "return_tree": {"type": "boolean", "default": True}
            },
            "required": ["tree"],
            "$defs": {
                "menuTreeNode": {
                    "oneOf": [
                        {
                            "type": "object",
                            "properties": {
                                "id": {"type": "string"},
                                "k": {"const": item_kind}
                            },
                            "required": ["id", "k"],
                            "additionalProperties": False
                        },
                        {
                            "type": "object",
                            "properties": {
                                "id": {"type": "string"},
                                "k": {"const": "f"},
                                "name": {"type": "string"},
                                "children": {
                                    "type": "array",
                                    "items": {"$ref": "#/$defs/menuTreeNode"}
                                },
                                "isExpanded": {"type": "boolean"}
                            },
                            "required": ["id", "k", "name", "children"],
                            "additionalProperties": False
                        }
                    ]
                }
            },
            "description": (
                f"{item_label} menuTree node array. Live apply requires "
                "dry_run=false and expected_current_hash from get_menu_tree."
            )
        }

    def setup_logging(self):
        if os.name == 'nt':
            data_dir = os.environ.get('APPDATA', os.path.expanduser('~/AppData/Roaming'))
        else:
            data_dir = os.environ.get('XDG_DATA_HOME', os.path.expanduser('~/.local/share'))
        log_dir = Path(data_dir) / 'super-productivity-mcp'
        log_dir.mkdir(parents=True, exist_ok=True)
        log_file = log_dir / 'mcp_server.log'
        logging.basicConfig(
            level=logging.INFO,
            format='%(asctime)s - %(levelname)s - %(message)s',
            handlers=[
                logging.FileHandler(log_file),
                logging.StreamHandler(sys.stderr)
            ]
        )

    def setup_tools(self):
        """Set up MCP tools"""

        @self.server.list_tools()
        async def handle_list_tools() -> List[types.Tool]:
            tools = [
                types.Tool(
                    name="explain",
                    description="Reference docs on demand. Topics: tools, filters, scheduling, discovery.",
                    inputSchema={
                        "type": "object",
                        "properties": {
                            "topic": {
                                "type": "string",
                                "enum": ["tools", "filters", "scheduling", "discovery"]
                            }
                        },
                        "required": ["topic"]
                    }
                ),
                types.Tool(
                    name="get_tasks",
                    description="Fetch tasks. Defaults: open, top-level. Unfamiliar with params? Call explain('filters').",
                    inputSchema={
                        "type": "object",
                        "properties": {
                            "project_id": {"type": "string"},
                            "task_id": {"type": "string"},
                            "search": {"type": "string"},
                            "include_done": {"type": "boolean", "default": False},
                            "include_subtasks": {"type": "boolean", "default": False},
                            "due_before": {"type": "string", "description": "YYYY-MM-DD"},
                            "due_after": {"type": "string", "description": "YYYY-MM-DD"},
                            "is_today": {"type": "boolean", "default": False}
                        }
                    }
                ),
                types.Tool(
                    name="get_completed_tasks",
                    description="Archived/completed tasks. since_days defaults to 7.",
                    inputSchema={
                        "type": "object",
                        "properties": {
                            "since_days": {"type": "integer", "default": 7}
                        }
                    }
                ),
                types.Tool(
                    name="get_subtasks",
                    description="Subtasks of a parent task, matched by partial name.",
                    inputSchema={
                        "type": "object",
                        "properties": {
                            "task_name": {"type": "string"},
                            "project_name": {"type": "string"}
                        },
                        "required": ["task_name"]
                    }
                ),
                types.Tool(
                    name="get_tasks_by_tag",
                    description="Tasks with a given tag, matched by partial name.",
                    inputSchema={
                        "type": "object",
                        "properties": {
                            "tag_name": {"type": "string"},
                            "include_done": {"type": "boolean", "default": False}
                        },
                        "required": ["tag_name"]
                    }
                ),
                types.Tool(
                    name="create_task",
                    description="Create a task. For scheduling and time syntax call explain('scheduling').",
                    inputSchema={
                        "type": "object",
                        "properties": {
                            "title": {"type": "string"},
                            "notes": {"type": "string"},
                            "project": {"type": "string", "description": "Project name or ID"},
                            "parent_id": {"type": "string"},
                            "tags": {
                                "type": "array",
                                "items": {"type": "string"},
                                "description": "Tag names (resolved server-side)"
                            },
                            "time_estimate": {"description": "e.g. '2h', '30m', or ms integer"},
                            "due_day": {"type": "string", "description": "YYYY-MM-DD"},
                            "due_datetime": {"description": "ISO string or ms timestamp"}
                        },
                        "required": ["title"]
                    }
                ),
                types.Tool(
                    name="create_tasks",
                    description="Batch create multiple tasks in one round trip.",
                    inputSchema={
                        "type": "object",
                        "properties": {
                            "tasks": {
                                "type": "array",
                                "items": {
                                    "type": "object",
                                    "properties": {
                                        "title": {"type": "string"},
                                        "notes": {"type": "string"},
                                        "project": {"type": "string"},
                                        "parent_id": {"type": "string"},
                                        "tags": {"type": "array", "items": {"type": "string"}},
                                        "time_estimate": {},
                                        "due_day": {"type": "string"},
                                        "due_datetime": {}
                                    },
                                    "required": ["title"]
                                }
                            }
                        },
                        "required": ["tasks"]
                    }
                ),
                types.Tool(
                    name="delete_task",
                    description="Preview deletion of one exact active task ID. A write needs dry_run=false, confirm=DELETE_SP_TASK, and the exact fresh previousHash from a preview. Protected tasks are refused. Do not retry uncertain writes.",
                    inputSchema=self._delete_task_input_schema(),
                ),
                types.Tool(
                    name="update_task",
                    description="Update a task. add/remove_tags are additive; tags replaces all. Call explain('scheduling') for time/date syntax.",
                    inputSchema={
                        "type": "object",
                        "properties": {
                            "task_id": {"type": "string"},
                            "title": {"type": "string"},
                            "notes": {"type": "string"},
                            "project": {"type": "string", "description": "Project name or ID"},
                            "is_done": {"type": "boolean"},
                            "time_estimate": {"description": "'2h', '30m', or ms integer"},
                            "time_spent": {"description": "'2h', '30m', or ms integer"},
                            "due_day": {"type": "string", "description": "YYYY-MM-DD"},
                            "due_datetime": {"description": "ISO string or ms timestamp"},
                            "tags": {
                                "type": "array",
                                "items": {"type": "string"},
                                "description": "Replace all tags (names)"
                            },
                            "add_tags": {
                                "type": "array",
                                "items": {"type": "string"},
                                "description": "Add tags without replacing existing"
                            },
                            "remove_tags": {
                                "type": "array",
                                "items": {"type": "string"},
                                "description": "Remove specific tags by name"
                            }
                        },
                        "required": ["task_id"]
                    }
                ),
                types.Tool(
                    name="complete_task",
                    description="Mark a task done and archive it.",
                    inputSchema={
                        "type": "object",
                        "properties": {"task_id": {"type": "string"}},
                        "required": ["task_id"]
                    }
                ),
                types.Tool(
                    name="convert_to_subtask",
                    description="Move a task under a parent. Copies and re-creates — SP has no native reparent.",
                    inputSchema={
                        "type": "object",
                        "properties": {
                            "task_id": {"type": "string", "description": "Task to move"},
                            "parent_task_id": {"type": "string", "description": "New parent task ID"}
                        },
                        "required": ["task_id", "parent_task_id"]
                    }
                ),
                types.Tool(
                    name="get_projects",
                    description="All projects with IDs and names.",
                    inputSchema={"type": "object", "properties": {}}
                ),
                types.Tool(
                    name="create_project",
                    description="Create a project.",
                    inputSchema={
                        "type": "object",
                        "properties": {
                            "title": {"type": "string"},
                            "description": {"type": "string"},
                            "color": {"type": "string", "description": "Hex color"}
                        },
                        "required": ["title"]
                    }
                ),
                types.Tool(
                    name="enable_project_backlog",
                    description="Enable a project's native backlog. Dry-run defaults to true; live apply requires expected_current_hash from a dry-run/readback.",
                    inputSchema={
                        "type": "object",
                        "properties": {
                            "project": {"type": "string", "description": "Project title or ID"},
                            "project_id": {"type": "string", "description": "Project ID, if already known"},
                            "dry_run": {"type": "boolean", "default": True},
                            "expected_current_hash": {"type": "string"},
                            "return_project": {"type": "boolean", "default": True}
                        },
                        "anyOf": [
                            {"required": ["project"]},
                            {"required": ["project_id"]}
                        ]
                    }
                ),
                types.Tool(
                    name="move_task_to_backlog",
                    description="Move a top-level task from a project's active list into native project backlog. Dry-run defaults to true; live apply requires expected_current_hash.",
                    inputSchema={
                        "type": "object",
                        "properties": {
                            "task_id": {"type": "string"},
                            "project": {"type": "string", "description": "Optional project title or ID; defaults to the task project"},
                            "project_id": {"type": "string", "description": "Optional project ID; defaults to the task project"},
                            "position": {
                                "type": "string",
                                "enum": ["top", "bottom"],
                                "default": "top"
                            },
                            "enable_backlog_if_needed": {"type": "boolean", "default": False},
                            "dry_run": {"type": "boolean", "default": True},
                            "expected_current_hash": {"type": "string"},
                            "return_project": {"type": "boolean", "default": True}
                        },
                        "required": ["task_id"]
                    }
                ),
                types.Tool(
                    name="move_task_from_backlog",
                    description="Move a top-level task from native project backlog back to the active project list. Dry-run defaults to true; live apply requires expected_current_hash.",
                    inputSchema={
                        "type": "object",
                        "properties": {
                            "task_id": {"type": "string"},
                            "project": {"type": "string", "description": "Optional project title or ID; defaults to the task project"},
                            "project_id": {"type": "string", "description": "Optional project ID; defaults to the task project"},
                            "position": {
                                "type": "string",
                                "enum": ["top", "bottom"],
                                "default": "top"
                            },
                            "dry_run": {"type": "boolean", "default": True},
                            "expected_current_hash": {"type": "string"},
                            "return_project": {"type": "boolean", "default": True}
                        },
                        "required": ["task_id"]
                    }
                ),
                types.Tool(
                    name="update_project_or_equivalent",
                    description=(
                        "Merge one idempotent Codex v5 support-index record into plugin synced data for a target project. "
                        "This is the safe project-support equivalent when the SP Project model has no description field. "
                        "Dry-run defaults to true; live apply requires expected_current_hash from a readback/dry-run."
                    ),
                    inputSchema={
                        "type": "object",
                        "properties": {
                            "project": {"type": "string", "description": "Exact project title or ID"},
                            "project_id": {"type": "string", "description": "Project ID, if already known"},
                            "record": {
                                "type": "object",
                                "description": "Support-index record payload. Must include supportIndexRecordId or support_index_record_id.",
                                "properties": {
                                    "supportIndexRecordId": {"type": "string"},
                                    "support_index_record_id": {"type": "string"}
                                },
                                "anyOf": [
                                    {"required": ["supportIndexRecordId"]},
                                    {"required": ["support_index_record_id"]}
                                ],
                                "additionalProperties": True
                            },
                            "support_index_record_id": {"type": "string"},
                            "logical_project_id": {"type": "string"},
                            "source_keys": {"type": "array", "items": {"type": "string"}},
                            "target_layer": {"type": "string"},
                            "promotion_decision": {"type": "string"},
                            "source_ledger_sha256": {"type": "string"},
                            "generated_at": {"type": "string"},
                            "record_type": {"type": "string", "default": "project-support"},
                            "support_index_key": {"type": "string"},
                            "support_index_block": {"type": "string", "default": "codex_sp_v5_support_index"},
                            "dry_run": {"type": "boolean", "default": True},
                            "expected_current_hash": {"type": "string"},
                            "return_index": {"type": "boolean", "default": False}
                        },
                        "allOf": [
                            {
                                "anyOf": [
                                    {"required": ["project"]},
                                    {"required": ["project_id"]}
                                ]
                            },
                            {
                                "anyOf": [
                                    {"required": ["record"]},
                                    {"required": ["support_index_record_id"]}
                                ]
                            }
                        ]
                    }
                ),
                types.Tool(
                    name="readback_project_and_task_state",
                    description=(
                        "Read back a target project, its open task/backlog counts, and its Codex v5 support-index records. "
                        "Use before/after support-index smoke and before live v5 apply."
                    ),
                    inputSchema={
                        "type": "object",
                        "properties": {
                            "project": {"type": "string", "description": "Exact project title or ID"},
                            "project_id": {"type": "string", "description": "Project ID, if already known"},
                            "record_ids": {"type": "array", "items": {"type": "string"}},
                            "support_index_key": {"type": "string"},
                            "include_tasks": {"type": "boolean", "default": False},
                            "return_index": {"type": "boolean", "default": False}
                        },
                        "anyOf": [
                            {"required": ["project"]},
                            {"required": ["project_id"]}
                        ]
                    }
                ),
                types.Tool(
                    name="prune_support_index_records",
                    description=(
                        "Dry-run-first removal of selected records from a Codex v5 support-index key. "
                        "Live apply requires confirm=PRUNE_SP_SUPPORT_INDEX_RECORDS and expected_current_hash."
                    ),
                    inputSchema=self._support_index_prune_input_schema()
                ),
                types.Tool(
                    name="delete_support_index_key",
                    description=(
                        "Dry-run-first clearing of one support-index synced-data key by persisting an empty string. "
                        "This clears the key value via PluginAPI but does not expose a physical IDB row delete."
                    ),
                    inputSchema=self._support_index_delete_key_input_schema()
                ),
                types.Tool(
                    name="readback_project_state",
                    description=(
                        "Read back one project state, task counts, menuTree visibility, and deterministic stateHash. "
                        "Use before update_project or rename_project."
                    ),
                    inputSchema={
                        "type": "object",
                        "properties": {
                            "project": {"type": "string", "description": "Project title or ID"},
                            "project_id": {"type": "string", "description": "Project ID, if already known"},
                            "project_title": {
                                "type": "string",
                                "description": "Optional expected project title; checked by the companion plugin when project_id is used"
                            },
                            "include_tasks": {"type": "boolean", "default": False},
                        },
                        "anyOf": [
                            {"required": ["project"]},
                            {"required": ["project_id"]}
                        ]
                    }
                ),
                types.Tool(
                    name="update_project",
                    description=(
                        "Dry-run-first safe project update through PluginAPI.updateProject. "
                        "Allowed fields are title and isEnableBacklog. Live apply requires confirm=UPDATE_SP_PROJECT and expected_state_hash."
                    ),
                    inputSchema=self._project_update_input_schema("update")
                ),
                types.Tool(
                    name="rename_project",
                    description=(
                        "Dry-run-first project rename through PluginAPI.updateProject({title}). "
                        "Live apply requires confirm=RENAME_SP_PROJECT and expected_state_hash."
                    ),
                    inputSchema=self._project_update_input_schema("rename")
                ),
                types.Tool(
                    name="readback_project_archive_state",
                    description=(
                        "Read back one project archive state, task counts, menuTree visibility, and deterministic stateHash. "
                        "Use before archive_project or unarchive_project."
                    ),
                    inputSchema={
                        "type": "object",
                        "properties": {
                            "project": {"type": "string", "description": "Project title or ID"},
                            "project_id": {"type": "string", "description": "Project ID, if already known"},
                            "project_title": {"type": "string", "description": "Optional expected project title; checked by the companion plugin when project_id is used"},
                            "include_tasks": {"type": "boolean", "default": False},
                            "require_marker": {"type": "string"}
                        },
                        "anyOf": [
                            {"required": ["project"]},
                            {"required": ["project_id"]}
                        ]
                    }
                ),
                types.Tool(
                    name="archive_project",
                    description=(
                        "Dry-run-first project archive through PluginAPI.updateProject({isArchived:true}). "
                        "Live apply requires confirm=ARCHIVE_SP_PROJECT and expected_state_hash."
                    ),
                    inputSchema=self._project_archive_input_schema("archive")
                ),
                types.Tool(
                    name="unarchive_project",
                    description=(
                        "Dry-run-first project unarchive through PluginAPI.updateProject({isArchived:false,isDone:false,doneOn:null}). "
                        "Live apply requires confirm=UNARCHIVE_SP_PROJECT and expected_state_hash."
                    ),
                    inputSchema=self._project_archive_input_schema("unarchive")
                ),
                types.Tool(
                    name="get_menu_tree",
                    description="Read Super Productivity native folders/menuTree. Requires a menuTree-capable companion plugin/app build.",
                    inputSchema={
                        "type": "object",
                        "properties": {
                            "tree": {
                                "type": "string",
                                "enum": ["project", "tag", "both"],
                                "default": "both"
                            },
                            "include_entities": {"type": "boolean", "default": False}
                        }
                    }
                ),
                types.Tool(
                    name="create_project_folder",
                    description="Dry-run creation of a native folder in the project menu tree. Live apply requires dry_run=false and expected_current_hash from get_menu_tree.",
                    inputSchema={
                        "type": "object",
                        "properties": {
                            "name": {"type": "string"},
                            "parent_folder_id": {"type": ["string", "null"]},
                            "position": {
                                "type": "string",
                                "enum": ["end", "start"],
                                "default": "end"
                            },
                            "dry_run": {"type": "boolean", "default": True},
                            "expected_current_hash": {"type": "string"},
                            "return_tree": {"type": "boolean", "default": True}
                        },
                        "required": ["name"]
                    }
                ),
                types.Tool(
                    name="create_tag_folder",
                    description="Dry-run creation of a native folder in the tag menu tree. Live apply requires dry_run=false and expected_current_hash from get_menu_tree.",
                    inputSchema={
                        "type": "object",
                        "properties": {
                            "name": {"type": "string"},
                            "parent_folder_id": {"type": ["string", "null"]},
                            "position": {
                                "type": "string",
                                "enum": ["end", "start"],
                                "default": "end"
                            },
                            "dry_run": {"type": "boolean", "default": True},
                            "expected_current_hash": {"type": "string"},
                            "return_tree": {"type": "boolean", "default": True}
                        },
                        "required": ["name"]
                    }
                ),
                types.Tool(
                    name="move_project_to_folder",
                    description="Move a project node into a native project-tree folder or root.",
                    inputSchema={
                        "type": "object",
                        "properties": {
                            "project": {"type": "string", "description": "Project title or ID"},
                            "project_id": {"type": "string", "description": "Project ID, if already known"},
                            "target_folder_id": {"type": ["string", "null"]},
                            "position": {
                                "type": "string",
                                "enum": ["end", "start"],
                                "default": "end"
                            },
                            "create_missing_project_node": {"type": "boolean", "default": True},
                            "dry_run": {"type": "boolean", "default": True},
                            "expected_current_hash": {"type": "string"},
                            "return_tree": {"type": "boolean", "default": True}
                        },
                        "anyOf": [
                            {"required": ["project"]},
                            {"required": ["project_id"]}
                        ]
                    }
                ),
                types.Tool(
                    name="move_tag_to_folder",
                    description="Move a tag node into a native tag-tree folder or root.",
                    inputSchema={
                        "type": "object",
                        "properties": {
                            "tag": {"type": "string", "description": "Tag title or ID"},
                            "tag_id": {"type": "string", "description": "Tag ID, if already known"},
                            "target_folder_id": {"type": ["string", "null"]},
                            "position": {
                                "type": "string",
                                "enum": ["end", "start"],
                                "default": "end"
                            },
                            "create_missing_tag_node": {"type": "boolean", "default": True},
                            "dry_run": {"type": "boolean", "default": True},
                            "expected_current_hash": {"type": "string"},
                            "return_tree": {"type": "boolean", "default": True}
                        },
                        "anyOf": [
                            {"required": ["tag"]},
                            {"required": ["tag_id"]}
                        ]
                    }
                ),
                types.Tool(
                    name="set_project_tree",
                    description="Replace the native project menu tree. Dry-run defaults to true; use only with readback discipline.",
                    inputSchema=self._set_tree_input_schema("p")
                ),
                types.Tool(
                    name="set_tag_tree",
                    description="Replace the native tag menu tree. Dry-run defaults to true; use only with readback discipline.",
                    inputSchema=self._set_tree_input_schema("t")
                ),
                types.Tool(
                    name="get_tags",
                    description="All tags. Rarely needed — use tag names directly in create/update.",
                    inputSchema={"type": "object", "properties": {}}
                ),
                types.Tool(
                    name="create_tag",
                    description="Create a tag.",
                    inputSchema={
                        "type": "object",
                        "properties": {
                            "title": {"type": "string"},
                            "color": {"type": "string", "description": "Hex color"}
                        },
                        "required": ["title"]
                    }
                ),
                types.Tool(
                    name="delete_tag",
                    description=(
                        "Dry-run-first tag deletion through the companion plugin. "
                        "Live apply requires confirm=DELETE_SP_TAG and expected_current_hash."
                    ),
                    inputSchema=self._delete_tag_input_schema()
                ),
                types.Tool(
                    name="get_kanban_columns",
                    description=(
                        "Читает колонки Kanban в SP 20.4.0. visibleTaskIds показывает порядок на доске, "
                        "включая сортировку по проектам (sortKey=project). include_tasks=true добавляет задачи с projectId."
                    ),
                    inputSchema=self._kanban_columns_input_schema()
                ),
                types.Tool(
                    name="move_task_to_kanban_column",
                    description=(
                        "Проверяет перенос задачи в колонку Kanban. Ручная перестановка в отсортированной "
                        "колонке недоступна, в том числе при sort_key=project. Поддерживает метки, завершение, "
                        "снятие планирования и ручной порядок. Смену проекта, планирование и перенос в бэклог "
                        "возвращает в requiredSideEffects без записи. По умолчанию dry_run=true. "
                        "Для записи нужны confirm=MOVE_SP_TASK_TO_KANBAN_COLUMN и expected_current_hash."
                    ),
                    inputSchema=self._kanban_move_input_schema()
                ),
                types.Tool(
                    name="create_kanban_column",
                    description=(
                        "Создаёт колонку Kanban. Для сортировки по проектам задайте sort_key=project "
                        "и sort_dir=asc или desc, без одновременного выбора sort_by. По умолчанию dry_run=true. "
                        "Для записи нужны confirm=UPDATE_SP_KANBAN_COLUMNS, expected_current_hash и явный column_id."
                    ),
                    inputSchema=self._kanban_create_column_input_schema()
                ),
                types.Tool(
                    name="update_kanban_column",
                    description=(
                        "Меняет название, фильтры и сортировку колонки Kanban. Для сортировки по проектам "
                        "задайте sort_key=project и sort_dir=asc или desc, без одновременного выбора sort_by. "
                        "По умолчанию dry_run=true. Для записи нужны confirm=UPDATE_SP_KANBAN_COLUMNS и expected_current_hash."
                    ),
                    inputSchema=self._kanban_update_column_input_schema()
                ),
                types.Tool(
                    name="delete_kanban_column",
                    description=(
                        "Dry-run-first guarded deletion of a Super Productivity Kanban column. "
                        "Defaults to blocking deletion when the column has visible tasks."
                    ),
                    inputSchema=self._kanban_delete_column_input_schema()
                ),
                types.Tool(
                    name="reorder_kanban_columns",
                    description=(
                        "Dry-run-first guarded reorder of all columns on one Super Productivity Kanban board. "
                        "Pass the complete desired column_ids sequence."
                    ),
                    inputSchema=self._kanban_reorder_columns_input_schema()
                ),
                types.Tool(
                    name="update_kanban_board",
                    description="Меняет раскладку и число колонок представления SP 20. По умолчанию dry-run; для записи нужны свежий hash доски и UPDATE_SP_KANBAN_COLUMNS.",
                    inputSchema=self._kanban_update_board_input_schema(),
                ),
                types.Tool(
                    name="create_kanban_board",
                    description="Создаёт доску с колонками без изменения задач. Используйте стабильные board_id и column_id. Для записи: dry_run=false, expected_current_hash из result.previousHash предпросмотра и confirm=CREATE_SP_KANBAN_BOARD.",
                    inputSchema=self._kanban_create_board_input_schema(),
                ),
                types.Tool(
                    name="show_notification",
                    description="Push a notification into Super Productivity.",
                    inputSchema={
                        "type": "object",
                        "properties": {
                            "message": {"type": "string"},
                            "type": {
                                "type": "string",
                                "enum": ["success", "info", "warning", "error"],
                                "default": "info"
                            }
                        },
                        "required": ["message"]
                    }
                ),
                types.Tool(
                    name="get_focus_state",
                    description=(
                        "Read the current Super Productivity focus mode and timer state through its "
                        "authenticated loopback REST API. This tool is read-only and accepts no arguments."
                    ),
                    inputSchema={
                        "type": "object",
                        "properties": {},
                        "additionalProperties": False
                    }
                ),
                types.Tool(
                    name="trigger_sync",
                    description=(
                        "Trigger Super Productivity's configured sync through the companion plugin. "
                        "Side effect tool; call only on explicit user request."
                    ),
                    inputSchema={
                        "type": "object",
                        "properties": {},
                        "additionalProperties": False
                    }
                ),
                types.Tool(
                    name="debug_directories",
                    description="Daemon bridge status — URL, session ID, tag cache size. Use if commands are timing out.",
                    inputSchema={"type": "object", "properties": {}}
                ),
            ]
            # Anthropic rejects root combinators; enforce the original schemas at dispatch.
            self._original_tool_schemas = {tool.name: deepcopy(tool.inputSchema) for tool in tools}
            for tool in tools:
                if tool.inputSchema.get("type") == "object":
                    tool.inputSchema = {key: value for key, value in tool.inputSchema.items()
                                        if key not in {"anyOf", "oneOf", "allOf"}}
            return tools

        @self.server.call_tool()
        async def handle_call_tool(
            name: str, arguments: Dict[str, Any]
        ) -> List[types.TextContent]:
            try:
                if not getattr(self, "_original_tool_schemas", None):
                    await handle_list_tools()
                schema = self._original_tool_schemas.get(name)
                if schema is not None:
                    validate(arguments, schema)
                if name == "explain":
                    topic = arguments.get("topic", "")
                    content = EXPLAIN_TOPICS.get(topic)
                    if content:
                        result = {"success": True, "result": content}
                    else:
                        result = {
                            "success": False,
                            "error": f"Unknown topic '{topic}'. Valid: {list(EXPLAIN_TOPICS.keys())}"
                        }
                elif name == "get_tasks":
                    result = await self.get_tasks(arguments)
                elif name == "get_completed_tasks":
                    result = await self.get_completed_tasks(arguments)
                elif name == "get_subtasks":
                    result = await self.get_subtasks(arguments)
                elif name == "get_tasks_by_tag":
                    result = await self.get_tasks_by_tag(arguments)
                elif name == "create_task":
                    result = await self.create_task(arguments)
                elif name == "create_tasks":
                    result = await self.create_tasks(arguments)
                elif name == "delete_task":
                    result = await self.delete_task(arguments)
                elif name == "update_task":
                    result = await self.update_task(arguments)
                elif name == "complete_task":
                    result = await self.complete_task(arguments)
                elif name == "convert_to_subtask":
                    result = await self.convert_to_subtask(arguments)
                elif name == "get_projects":
                    result = await self.get_projects(arguments)
                elif name == "create_project":
                    result = await self.create_project(arguments)
                elif name == "enable_project_backlog":
                    result = await self.enable_project_backlog(arguments)
                elif name == "move_task_to_backlog":
                    result = await self.move_task_to_backlog(arguments)
                elif name == "move_task_from_backlog":
                    result = await self.move_task_from_backlog(arguments)
                elif name == "update_project_or_equivalent":
                    result = await self.update_project_or_equivalent(arguments)
                elif name == "readback_project_and_task_state":
                    result = await self.readback_project_and_task_state(arguments)
                elif name == "prune_support_index_records":
                    result = await self.prune_support_index_records(arguments)
                elif name == "delete_support_index_key":
                    result = await self.delete_support_index_key(arguments)
                elif name == "readback_project_state":
                    result = await self.readback_project_state(arguments)
                elif name == "update_project":
                    result = await self.update_project(arguments)
                elif name == "rename_project":
                    result = await self.rename_project(arguments)
                elif name == "readback_project_archive_state":
                    result = await self.readback_project_archive_state(arguments)
                elif name == "archive_project":
                    result = await self.archive_project(arguments)
                elif name == "unarchive_project":
                    result = await self.unarchive_project(arguments)
                elif name == "get_menu_tree":
                    result = await self.get_menu_tree(arguments)
                elif name == "create_project_folder":
                    result = await self.create_project_folder(arguments)
                elif name == "create_tag_folder":
                    result = await self.create_tag_folder(arguments)
                elif name == "move_project_to_folder":
                    result = await self.move_project_to_folder(arguments)
                elif name == "move_tag_to_folder":
                    result = await self.move_tag_to_folder(arguments)
                elif name == "set_project_tree":
                    result = await self.set_project_tree(arguments)
                elif name == "set_tag_tree":
                    result = await self.set_tag_tree(arguments)
                elif name == "get_tags":
                    result = await self.get_tags(arguments)
                elif name == "create_tag":
                    result = await self.create_tag(arguments)
                elif name == "delete_tag":
                    result = await self.delete_tag(arguments)
                elif name == "get_kanban_columns":
                    result = await self.get_kanban_columns(arguments)
                elif name == "move_task_to_kanban_column":
                    result = await self.move_task_to_kanban_column(arguments)
                elif name == "create_kanban_column":
                    result = await self.create_kanban_column(arguments)
                elif name == "update_kanban_column":
                    result = await self.update_kanban_column(arguments)
                elif name == "delete_kanban_column":
                    result = await self.delete_kanban_column(arguments)
                elif name == "reorder_kanban_columns":
                    result = await self.reorder_kanban_columns(arguments)
                elif name == "update_kanban_board":
                    result = await self.update_kanban_board(arguments)
                elif name == "create_kanban_board":
                    result = await self.create_kanban_board(arguments)
                elif name == "show_notification":
                    result = await self.show_notification(arguments)
                elif name == "get_focus_state":
                    result = await self.get_focus_state(arguments)
                elif name == "trigger_sync":
                    result = await self.trigger_sync(arguments)
                elif name == "debug_directories":
                    result = await self.debug_directories(arguments)
                else:
                    raise ValueError(f"Unknown tool: {name}")

                return [types.TextContent(type="text", text=str(result))]

            except ValidationError as error:
                return [types.TextContent(type="text", text=f"Error: invalid arguments for {name} ({error.validator})")]
            except Exception as e:
                logging.error(f"Error in tool {name}: {str(e)}")
                return [types.TextContent(type="text", text=f"Error: {str(e)}")]

    async def send_command(self, action: str, **kwargs) -> Dict[str, Any]:
        if action in KANBAN_COMMANDS:
            capability = await self._bridge.send_command("getKanbanCapabilities")
            value = capability.get("result") if isinstance(capability, dict) and capability.get("success") is True else None
            # В Python True == 1 и 20.0 == 20. Протокол допускает только целые версии.
            if (not isinstance(value, dict)
                    or type(value.get("contractVersion")) is not int
                    or value["contractVersion"] != KANBAN_CONTRACT_VERSION
                    or type(value.get("projectSortVersion")) is not int
                    or value["projectSortVersion"] != KANBAN_PROJECT_SORT_VERSION):
                return {
                    "success": False,
                    "error": "Нужны SP 20.4.0 и совместимый Bridge (contractVersion=20, projectSortVersion=1). Команда Kanban не отправлена.",
                    "capability": value,
                }
            kwargs["requiredContractVersion"] = KANBAN_CONTRACT_VERSION
            kwargs["requiredProjectSortVersion"] = KANBAN_PROJECT_SORT_VERSION
            if action == "createKanbanBoard":
                host = value.get("capabilities")
                if (type(value.get("createBoardVersion")) is not int or value["createBoardVersion"] != 1
                        or not isinstance(host, dict) or type(host.get("createBoardVersion")) is not int
                        or host["createBoardVersion"] != 1):
                    return {"success": False, "error": "Установите версии Bridge и SP с поддержкой создания досок.", "capability": value}
                if host.get("viewsEnabled") is not True:
                    return {"success": False, "error": "Включите «Представления» в SP и повторите предпросмотр.", "capability": value}
                kwargs["requiredCreateBoardVersion"] = 1
        logging.info("Sending command: %s", action)
        return await self._bridge.send_command(action, **kwargs)

    async def _ensure_tag_cache(self):
        """Populate tag cache if empty."""
        if not self._tag_cache:
            response = await self.send_command("getAllTags")
            if response.get("success"):
                self._tag_cache = {
                    t["id"]: t["title"]
                    for t in response.get("result", [])
                }

    def _resolve_tags(self, task: Dict[str, Any]) -> Dict[str, Any]:
        """Inject a 'tags' list of label strings alongside raw tagIds."""
        tag_ids = task.get("tagIds", [])
        task["tags"] = [self._tag_cache.get(tid, tid) for tid in tag_ids]
        return task

    async def _resolve_tag_names(self, names: list) -> list:
        """Convert tag names (or IDs) to tag IDs. Resolves from cache.

        Accepts exact names, partial names, or raw IDs.
        Raises ValueError on ambiguous or unknown names.
        """
        if not names:
            return []
        await self._ensure_tag_cache()
        ids = []
        for name in names:
            # Direct ID passthrough
            if name in self._tag_cache:
                ids.append(name)
                continue
            # Exact label match (case-insensitive)
            exact = [tid for tid, label in self._tag_cache.items()
                     if label.lower() == name.lower()]
            if len(exact) == 1:
                ids.append(exact[0])
                continue
            # Partial label match
            partial = [tid for tid, label in self._tag_cache.items()
                       if name.lower() in label.lower()]
            if len(partial) == 1:
                ids.append(partial[0])
            elif len(partial) > 1:
                options = [self._tag_cache[t] for t in partial]
                raise ValueError(f"Ambiguous tag '{name}' — matches: {options}. Be more specific.")
            else:
                available = list(self._tag_cache.values())
                raise ValueError(f"Unknown tag '{name}'. Available tags: {available}")
        return ids

    async def _resolve_project(self, project: str) -> str:
        """Accept project name or ID. Returns the project ID.

        Resolution order:
          1. Exact ID match
          2. Exact title match (case-insensitive)
          3. Partial title match (if unambiguous)
        Raises ValueError on ambiguous or not found.
        """
        resp = await self.send_command("getAllProjects")
        if not resp.get("success"):
            raise ValueError("Could not fetch projects for name resolution")
        projects = resp.get("result", [])

        # Exact ID
        for p in projects:
            if p["id"] == project:
                return project

        # Exact title
        exact = [p for p in projects if p["title"].lower() == project.lower()]
        if len(exact) == 1:
            return exact[0]["id"]

        # Partial title
        partial = [p for p in projects if project.lower() in p["title"].lower()]
        if len(partial) == 1:
            return partial[0]["id"]
        elif len(partial) > 1:
            options = [p["title"] for p in partial]
            raise ValueError(f"Ambiguous project '{project}' — matches: {options}. Be more specific.")

        available = [p["title"] for p in projects]
        raise ValueError(f"Unknown project '{project}'. Available: {available}")

    async def _resolve_project_arg(self, args: Dict[str, Any]) -> Optional[str]:
        if args.get("project_id"):
            return args["project_id"]
        if args.get("project"):
            return await self._resolve_project(args["project"])
        return None

    async def get_tasks(self, args: Dict[str, Any]) -> Dict[str, Any]:
        tasks_resp, _ = await asyncio.gather(
            self.send_command("getTasks"),
            self._ensure_tag_cache()
        )
        if not tasks_resp.get("success"):
            return tasks_resp
        tasks = apply_task_filters(tasks_resp.get("result", []), args)
        tasks = [self._resolve_tags(t) for t in tasks]
        return {**tasks_resp, "result": tasks}

    async def get_completed_tasks(self, args: Dict[str, Any]) -> Dict[str, Any]:
        since_days = args.get("since_days", 7)
        resp, _ = await asyncio.gather(
            self.send_command("getArchivedTasks"),
            self._ensure_tag_cache()
        )
        if not resp.get("success"):
            return resp
        tasks = filter_completed_since(resp.get("result", []), since_days)
        tasks = [self._resolve_tags(t) for t in tasks]
        return {**resp, "result": tasks, "since_days": since_days}

    async def get_subtasks(self, args: Dict[str, Any]) -> Dict[str, Any]:
        """Find a parent task by partial name, optionally scoped to a partial project name, return its subtasks."""
        task_name = args.get("task_name", "").lower()
        project_name = args.get("project_name", "").lower()

        if project_name:
            tasks_resp, _, projects_resp = await asyncio.gather(
                self.send_command("getTasks"),
                self._ensure_tag_cache(),
                self.send_command("getAllProjects")
            )
        else:
            tasks_resp, _ = await asyncio.gather(
                self.send_command("getTasks"),
                self._ensure_tag_cache()
            )
            projects_resp = None

        if not tasks_resp.get("success"):
            return tasks_resp

        all_tasks = tasks_resp.get("result", [])
        task_index = {t["id"]: t for t in all_tasks}

        project_ids = None
        if project_name and projects_resp and projects_resp.get("success"):
            matching_projects = [
                p for p in projects_resp.get("result", [])
                if project_name in p.get("title", "").lower()
            ]
            if not matching_projects:
                return {"success": False, "error": f"No project matching '{args.get('project_name')}'"}
            project_ids = {p["id"] for p in matching_projects}

        parents = [
            t for t in all_tasks
            if task_name in t.get("title", "").lower()
            and (project_ids is None or t.get("projectId") in project_ids)
            and t.get("subTaskIds")  # must have subtasks
        ]

        if not parents:
            return {"success": False, "error": f"No parent task matching '{args.get('task_name')}' with subtasks"}

        if len(parents) > 1:
            return {
                "success": False,
                "error": f"Multiple tasks match '{args.get('task_name')}' — narrow your search.",
                "matches": [{"id": p["id"], "title": p["title"], "projectId": p.get("projectId")} for p in parents]
            }

        parent = parents[0]
        subtasks = [
            self._resolve_tags(task_index[sid])
            for sid in parent.get("subTaskIds", [])
            if sid in task_index
        ]

        return {
            "success": True,
            "parent": self._resolve_tags(parent),
            "subtasks": subtasks,
            "count": len(subtasks)
        }

    async def get_tasks_by_tag(self, args: Dict[str, Any]) -> Dict[str, Any]:
        """Return all tasks matching a partial tag name, with inline tag resolution."""
        tag_name = args.get("tag_name", "").lower()

        tasks_resp, _ = await asyncio.gather(
            self.send_command("getTasks"),
            self._ensure_tag_cache()
        )

        if not tasks_resp.get("success"):
            return tasks_resp

        matching_tag_ids = {
            tid for tid, label in self._tag_cache.items()
            if tag_name in label.lower()
        }

        if not matching_tag_ids:
            return {"success": False, "error": f"No tag matching '{args.get('tag_name')}'"}

        include_done = args.get("include_done", False)
        tasks = [
            self._resolve_tags(t)
            for t in tasks_resp.get("result", [])
            if any(tid in matching_tag_ids for tid in t.get("tagIds", []))
            and (include_done or not t.get("isDone"))
        ]

        return {
            "success": True,
            "matched_tags": [self._tag_cache[tid] for tid in matching_tag_ids],
            "result": tasks,
            "count": len(tasks)
        }

    async def create_task(self, args: Dict[str, Any]) -> Dict[str, Any]:
        try:
            tag_ids = await self._resolve_tag_names(args.get("tags", []))
            project_id = None
            if args.get("project"):
                project_id = await self._resolve_project(args["project"])
        except ValueError as e:
            return {"success": False, "error": str(e)}

        task_data: Dict[str, Any] = {
            "title": args.get("title", ""),
            "notes": args.get("notes", ""),
            "timeEstimate": parse_duration(args.get("time_estimate")) or 0,
            "projectId": project_id,
            "parentId": args.get("parent_id"),
            "tagIds": tag_ids,
        }
        if args.get("due_day"):
            task_data["dueDay"] = parse_due_day(args["due_day"])
        if args.get("due_datetime") is not None:
            task_data["dueWithTime"] = parse_due_datetime(args["due_datetime"])

        return await self.send_command("addTask", data=task_data)

    async def create_tasks(self, args: Dict[str, Any]) -> Dict[str, Any]:
        tasks = args.get("tasks", [])
        if not tasks:
            return {"success": False, "error": "tasks array must not be empty"}

        async def build_and_send(t: dict):
            try:
                tag_ids = await self._resolve_tag_names(t.get("tags", []))
                project_id = None
                if t.get("project"):
                    project_id = await self._resolve_project(t["project"])
            except ValueError as e:
                return {"success": False, "error": str(e), "title": t.get("title")}

            data: Dict[str, Any] = {
                "title": t.get("title", ""),
                "notes": t.get("notes", ""),
                "timeEstimate": parse_duration(t.get("time_estimate")) or 0,
                "projectId": project_id,
                "parentId": t.get("parent_id"),
                "tagIds": tag_ids,
            }
            if t.get("due_day"):
                data["dueDay"] = parse_due_day(t["due_day"])
            if t.get("due_datetime") is not None:
                data["dueWithTime"] = parse_due_datetime(t["due_datetime"])
            return await self.send_command("addTask", data=data)

        results = await asyncio.gather(*[build_and_send(t) for t in tasks])
        successes = sum(1 for r in results if r.get("success"))
        return {
            "success": all(r.get("success") for r in results),
            "created": successes,
            "failed": len(results) - successes,
            "results": list(results),
        }

    async def update_task(self, args: Dict[str, Any]) -> Dict[str, Any]:
        task_id = args.get("task_id")
        if not task_id:
            return {"success": False, "error": "task_id is required"}

        updates: Dict[str, Any] = {}

        if "title" in args:
            updates["title"] = args["title"]
        if "notes" in args:
            updates["notes"] = args["notes"]
        if "is_done" in args:
            updates["isDone"] = args["is_done"]
            updates["doneOn"] = int(_time.time() * 1000) if args["is_done"] else None
        if "time_estimate" in args:
            updates["timeEstimate"] = parse_duration(args["time_estimate"]) or 0
        if "time_spent" in args:
            updates["timeSpent"] = parse_duration(args["time_spent"]) or 0
        if "due_day" in args:
            updates["dueDay"] = parse_due_day(args["due_day"])
        if "due_datetime" in args:
            updates["dueWithTime"] = parse_due_datetime(args["due_datetime"])

        # Project: resolve name → ID
        if "project" in args:
            try:
                updates["projectId"] = await self._resolve_project(args["project"])
            except ValueError as e:
                return {"success": False, "error": str(e)}

        # Tags: three modes — replace, add, remove
        if "tags" in args:
            try:
                updates["tagIds"] = await self._resolve_tag_names(args["tags"])
            except ValueError as e:
                return {"success": False, "error": str(e)}
        elif args.get("add_tags") or args.get("remove_tags"):
            # Fetch current task to merge
            tasks_resp = await self.send_command("getTasks")
            if not tasks_resp.get("success"):
                return tasks_resp
            task = next((t for t in tasks_resp.get("result", []) if t["id"] == task_id), None)
            if not task:
                return {"success": False, "error": f"Task {task_id} not found"}
            try:
                add_ids = await self._resolve_tag_names(args.get("add_tags", []))
                remove_ids = await self._resolve_tag_names(args.get("remove_tags", []))
            except ValueError as e:
                return {"success": False, "error": str(e)}
            updates["tagIds"] = merge_tag_ids(task.get("tagIds", []), add=add_ids, remove=remove_ids)

        return await self.send_command("updateTask", taskId=task_id, data=updates)

    async def complete_task(self, args: Dict[str, Any]) -> Dict[str, Any]:
        task_id = args.get("task_id")
        if not task_id:
            return {"success": False, "error": "task_id is required"}
        return await self.send_command("setTaskDone", taskId=task_id)

    async def convert_to_subtask(self, args: Dict[str, Any]) -> Dict[str, Any]:
        """Copy a top-level task as a subtask of parent_task_id, then archive the original.

        SP has no native reparent: we copy fields → create subtask → archive original.
        Subtasks do not carry projectId (SP derives it from the parent).
        """
        task_id = args.get("task_id")
        parent_task_id = args.get("parent_task_id")
        if not task_id or not parent_task_id:
            return {"success": False, "error": "task_id and parent_task_id are required"}

        # Fetch all tasks to find both source and parent
        tasks_resp, _ = await asyncio.gather(
            self.send_command("getTasks"),
            self._ensure_tag_cache()
        )
        if not tasks_resp.get("success"):
            return tasks_resp

        all_tasks = tasks_resp.get("result", [])
        source = next((t for t in all_tasks if t["id"] == task_id), None)
        parent = next((t for t in all_tasks if t["id"] == parent_task_id), None)

        if not source:
            return {"success": False, "error": f"Source task {task_id} not found"}
        if not parent:
            return {"success": False, "error": f"Parent task {parent_task_id} not found"}
        all_subtask_ids = {sid for t in all_tasks for sid in t.get("subTaskIds", [])}
        if task_id in all_subtask_ids:
            return {"success": False, "error": "Source task is already a subtask."}

        # Build subtask data — copy relevant fields, drop projectId (parent owns it)
        subtask_data: Dict[str, Any] = {
            "title": source.get("title", ""),
            "notes": source.get("notes", ""),
            "timeEstimate": source.get("timeEstimate", 0),
            "tagIds": source.get("tagIds", []),
            "parentId": parent_task_id,
        }
        if source.get("dueDay"):
            subtask_data["dueDay"] = source["dueDay"]
        if source.get("dueWithTime"):
            subtask_data["dueWithTime"] = source["dueWithTime"]

        # Create the subtask
        create_resp = await self.send_command("addTask", data=subtask_data)
        if not create_resp.get("success"):
            return {"success": False, "error": f"Failed to create subtask: {create_resp.get('error')}"}

        # Mark original as done (SP has no deletion; setTaskDone is the closest to archive)
        archive_resp = await self.send_command("setTaskDone", taskId=task_id)

        return {
            "success": True,
            "new_subtask_id": create_resp.get("result"),
            "original_archived": archive_resp.get("success", False),
            "note": "Original task archived (not deleted — SP limitation)."
        }

    async def get_projects(self, args: Dict[str, Any]) -> Dict[str, Any]:
        return await self.send_command("getAllProjects")

    async def create_project(self, args: Dict[str, Any]) -> Dict[str, Any]:
        project_data = {
            "title": args.get("title", ""),
            "description": args.get("description", ""),
            "color": args.get("color", "#2196F3")
        }
        return await self.send_command("addProject", data=project_data)

    async def enable_project_backlog(self, args: Dict[str, Any]) -> Dict[str, Any]:
        try:
            project_id = await self._resolve_project_arg(args)
        except ValueError as e:
            return {"success": False, "error": str(e)}
        if not project_id:
            return {"success": False, "error": "project or project_id is required"}

        dry_run = self._bool_arg(args, "dry_run", True)
        hash_error = self._require_expected_hash_for_apply(args, dry_run)
        if hash_error:
            return hash_error
        return await self.send_command(
            "enableProjectBacklog",
            projectId=project_id,
            dryRun=dry_run,
            expectedCurrentHash=args.get("expected_current_hash"),
            returnProject=self._bool_arg(args, "return_project", True),
        )

    async def move_task_to_backlog(self, args: Dict[str, Any]) -> Dict[str, Any]:
        task_id = args.get("task_id")
        if not task_id:
            return {"success": False, "error": "task_id is required"}
        try:
            project_id = await self._resolve_project_arg(args)
        except ValueError as e:
            return {"success": False, "error": str(e)}
        position = args.get("position", "top")
        if position not in {"top", "bottom"}:
            return {"success": False, "error": "position must be top or bottom"}
        dry_run = self._bool_arg(args, "dry_run", True)
        hash_error = self._require_expected_hash_for_apply(args, dry_run)
        if hash_error:
            return hash_error
        return await self.send_command(
            "moveTaskToBacklog",
            taskId=task_id,
            projectId=project_id,
            position=position,
            enableBacklogIfNeeded=self._bool_arg(args, "enable_backlog_if_needed", False),
            dryRun=dry_run,
            expectedCurrentHash=args.get("expected_current_hash"),
            returnProject=self._bool_arg(args, "return_project", True),
        )

    async def move_task_from_backlog(self, args: Dict[str, Any]) -> Dict[str, Any]:
        task_id = args.get("task_id")
        if not task_id:
            return {"success": False, "error": "task_id is required"}
        try:
            project_id = await self._resolve_project_arg(args)
        except ValueError as e:
            return {"success": False, "error": str(e)}
        position = args.get("position", "top")
        if position not in {"top", "bottom"}:
            return {"success": False, "error": "position must be top or bottom"}
        dry_run = self._bool_arg(args, "dry_run", True)
        hash_error = self._require_expected_hash_for_apply(args, dry_run)
        if hash_error:
            return hash_error
        return await self.send_command(
            "moveTaskFromBacklog",
            taskId=task_id,
            projectId=project_id,
            position=position,
            dryRun=dry_run,
            expectedCurrentHash=args.get("expected_current_hash"),
            returnProject=self._bool_arg(args, "return_project", True),
        )

    def _build_support_index_record(self, args: Dict[str, Any]) -> Dict[str, Any]:
        record = args.get("record")
        if record is not None:
            if not isinstance(record, dict):
                raise ValueError("record must be an object")
            payload = dict(record)
            record_id = str(
                payload.get("supportIndexRecordId") or payload.get("support_index_record_id") or ""
            ).strip()
            if not record_id:
                raise ValueError("record.supportIndexRecordId or record.support_index_record_id is required")
            source_keys = payload.get("sourceKeys", payload.get("source_keys", None))
            if source_keys is None:
                source_key = payload.get("source_key")
                source_keys = [source_key] if source_key else []
            if not isinstance(source_keys, list):
                raise ValueError("record.sourceKeys or record.source_keys must be an array")

            def _pair(snake_key: str, camel_key: str, default: Any = "") -> Any:
                value = payload.get(camel_key, payload.get(snake_key, default))
                payload[snake_key] = value
                payload[camel_key] = value
                return value

            record_type = payload.get("recordType", payload.get("record_type", "project-support"))
            payload["record_type"] = record_type
            payload["recordType"] = record_type
            payload["support_index_record_id"] = record_id
            payload["supportIndexRecordId"] = record_id
            _pair("logical_project_id", "logicalProjectId")
            payload["source_keys"] = [str(item) for item in source_keys]
            payload["sourceKeys"] = [str(item) for item in source_keys]
            _pair("target_layer", "targetLayer")
            _pair("promotion_decision", "promotionDecision")
            _pair("source_ledger_sha256", "sourceLedgerSha256")
            _pair("generated_at", "generatedAt")
            return payload

        record_id = str(args.get("support_index_record_id", "")).strip()
        if not record_id:
            raise ValueError("record or support_index_record_id is required")
        return {
            "record_type": args.get("record_type", "project-support"),
            "recordType": args.get("record_type", "project-support"),
            "support_index_record_id": record_id,
            "supportIndexRecordId": record_id,
            "logical_project_id": args.get("logical_project_id", ""),
            "logicalProjectId": args.get("logical_project_id", ""),
            "source_keys": args.get("source_keys", []),
            "sourceKeys": args.get("source_keys", []),
            "target_layer": args.get("target_layer", ""),
            "targetLayer": args.get("target_layer", ""),
            "promotion_decision": args.get("promotion_decision", ""),
            "promotionDecision": args.get("promotion_decision", ""),
            "source_ledger_sha256": args.get("source_ledger_sha256", ""),
            "sourceLedgerSha256": args.get("source_ledger_sha256", ""),
            "generated_at": args.get("generated_at", ""),
            "generatedAt": args.get("generated_at", ""),
        }

    async def update_project_or_equivalent(self, args: Dict[str, Any]) -> Dict[str, Any]:
        try:
            project_id = await self._resolve_project_arg(args)
            record = self._build_support_index_record(args)
        except ValueError as e:
            return {"success": False, "error": str(e)}
        if not project_id:
            return {"success": False, "error": "project or project_id is required"}

        dry_run = self._bool_arg(args, "dry_run", True)
        hash_error = self._require_expected_hash_for_apply(args, dry_run)
        if hash_error:
            return hash_error
        return await self.send_command(
            "updateProjectSupportIndex",
            projectId=project_id,
            record=record,
            supportIndexKey=args.get("support_index_key"),
            supportIndexBlock=args.get("support_index_block", "codex_sp_v5_support_index"),
            dryRun=dry_run,
            expectedCurrentHash=args.get("expected_current_hash"),
            returnIndex=self._bool_arg(args, "return_index", False),
        )

    async def readback_project_and_task_state(self, args: Dict[str, Any]) -> Dict[str, Any]:
        try:
            project_id = await self._resolve_project_arg(args)
        except ValueError as e:
            return {"success": False, "error": str(e)}
        if not project_id:
            return {"success": False, "error": "project or project_id is required"}

        record_ids = args.get("record_ids", [])
        if not isinstance(record_ids, list):
            return {"success": False, "error": "record_ids must be an array"}
        return await self.send_command(
            "readbackProjectAndTaskState",
            projectId=project_id,
            recordIds=record_ids,
            supportIndexKey=args.get("support_index_key"),
            includeTasks=self._bool_arg(args, "include_tasks", False),
            returnIndex=self._bool_arg(args, "return_index", False),
        )

    async def prune_support_index_records(self, args: Dict[str, Any]) -> Dict[str, Any]:
        try:
            project_id = await self._resolve_project_arg(args)
            dry_run = self._bool_arg(args, "dry_run", True)
            return_index = self._bool_arg(args, "return_index", False)
        except ValueError as e:
            return {"success": False, "error": str(e)}
        if not project_id:
            return {"success": False, "error": "project or project_id is required"}

        record_ids = args.get("record_ids", [])
        if not isinstance(record_ids, list):
            return {"success": False, "error": "record_ids must be an array"}
        normalized_record_ids = [str(item).strip() for item in record_ids if str(item).strip()]

        validation_args = dict(args)
        validation_args["dry_run"] = dry_run
        validation_args["record_ids"] = normalized_record_ids
        problems = validate_support_index_prune_args(validation_args)
        if problems:
            return {
                "success": False,
                "error": "; ".join(problems),
                "problems": problems,
            }
        if not normalized_record_ids:
            return {"success": False, "error": "record_ids must contain at least one non-empty string"}

        return await self.send_command(
            "pruneSupportIndexRecords",
            projectId=project_id,
            recordIds=normalized_record_ids,
            supportIndexKey=args.get("support_index_key"),
            dryRun=dry_run,
            expectedCurrentHash=args.get("expected_current_hash"),
            confirm=args.get("confirm", ""),
            returnIndex=return_index,
        )

    async def delete_support_index_key(self, args: Dict[str, Any]) -> Dict[str, Any]:
        try:
            project_id = await self._resolve_project_arg(args)
            dry_run = self._bool_arg(args, "dry_run", True)
            return_index = self._bool_arg(args, "return_index", False)
        except ValueError as e:
            return {"success": False, "error": str(e)}
        if not project_id:
            return {"success": False, "error": "project or project_id is required"}

        validation_args = dict(args)
        validation_args["dry_run"] = dry_run
        problems = validate_support_index_delete_key_args(validation_args)
        if problems:
            return {
                "success": False,
                "error": "; ".join(problems),
                "problems": problems,
            }

        return await self.send_command(
            "deleteSupportIndexKey",
            projectId=project_id,
            supportIndexKey=args.get("support_index_key"),
            dryRun=dry_run,
            expectedCurrentHash=args.get("expected_current_hash"),
            confirm=args.get("confirm", ""),
            returnIndex=return_index,
        )

    async def readback_project_archive_state(self, args: Dict[str, Any]) -> Dict[str, Any]:
        try:
            project_id = await self._resolve_project_arg(args)
        except ValueError as e:
            return {"success": False, "error": str(e)}
        if not project_id:
            return {"success": False, "error": "project or project_id is required"}
        try:
            include_tasks = self._bool_arg(args, "include_tasks", False)
        except ValueError as e:
            return {"success": False, "error": str(e)}
        return await self.send_command(
            "readbackProjectArchiveState",
            projectId=project_id,
            projectTitle=args.get("project_title"),
            includeTasks=include_tasks,
            requireMarker=args.get("require_marker"),
        )

    async def readback_project_state(self, args: Dict[str, Any]) -> Dict[str, Any]:
        try:
            project_id = await self._resolve_project_arg(args)
        except ValueError as e:
            return {"success": False, "error": str(e)}
        if not project_id:
            return {"success": False, "error": "project or project_id is required"}
        try:
            include_tasks = self._bool_arg(args, "include_tasks", False)
        except ValueError as e:
            return {"success": False, "error": str(e)}
        return await self.send_command(
            "readbackProjectState",
            projectId=project_id,
            projectTitle=args.get("project_title"),
            includeTasks=include_tasks,
        )

    def _build_project_updates(self, args: Dict[str, Any], operation: str) -> Dict[str, Any]:
        raw_updates = args.get("updates") or {}
        if raw_updates and not isinstance(raw_updates, dict):
            raise ValueError("updates must be an object")
        updates: Dict[str, Any] = dict(raw_updates)
        if operation == "rename":
            new_title = str(args.get("new_title") or "").strip()
            if not new_title:
                raise ValueError("new_title is required")
            updates = {"title": new_title}
        elif args.get("title") is not None:
            updates["title"] = args.get("title")

        normalized: Dict[str, Any] = {}
        for key, value in updates.items():
            if key == "title":
                title = str(value).strip()
                if not title:
                    raise ValueError("title must be a non-empty string")
                normalized["title"] = title
            elif key in {"description", "notes", "note"}:
                description = str(value or "")
                if len(description) > 20000:
                    raise ValueError("description is too long")
                normalized["description"] = description
            elif key in {"isEnableBacklog", "is_enable_backlog"}:
                if not isinstance(value, bool):
                    raise ValueError(f"{key} must be a boolean")
                normalized["isEnableBacklog"] = value
            else:
                raise ValueError(f"Unsupported project update field: {key}")
        if not normalized:
            raise ValueError("updates, title, or new_title is required")
        return normalized

    async def _set_project_update_state(
        self,
        args: Dict[str, Any],
        operation: str,
        command_action: str,
        confirm_token: str,
    ) -> Dict[str, Any]:
        try:
            project_id = await self._resolve_project_arg(args)
            dry_run = self._bool_arg(args, "dry_run", True)
            include_tasks = self._bool_arg(args, "include_tasks", False)
            return_project = self._bool_arg(args, "return_project", True)
            updates = self._build_project_updates(args, operation)
        except ValueError as e:
            return {"success": False, "error": str(e)}
        if not project_id:
            return {"success": False, "error": "project or project_id is required"}

        validation_args = dict(args)
        validation_args["dry_run"] = dry_run
        validation_args["updates"] = updates
        problems = validate_project_update_args(validation_args, confirm_token)
        if problems:
            return {
                "success": False,
                "error": "; ".join(problems),
                "problems": problems,
            }

        return await self.send_command(
            command_action,
            projectId=project_id,
            projectTitle=args.get("project_title"),
            updates=updates,
            newTitle=updates.get("title"),
            dryRun=dry_run,
            expectedStateHash=args.get("expected_state_hash"),
            expectedCurrentHash=args.get("expected_current_hash"),
            confirm=args.get("confirm", ""),
            includeTasks=include_tasks,
            returnProject=return_project,
            operation=operation,
        )

    async def update_project(self, args: Dict[str, Any]) -> Dict[str, Any]:
        return await self._set_project_update_state(
            args,
            operation="update",
            command_action="updateProjectSafe",
            confirm_token="UPDATE_SP_PROJECT",
        )

    async def rename_project(self, args: Dict[str, Any]) -> Dict[str, Any]:
        return await self._set_project_update_state(
            args,
            operation="rename",
            command_action="renameProject",
            confirm_token="RENAME_SP_PROJECT",
        )

    async def _set_project_archive_state(
        self,
        args: Dict[str, Any],
        operation: str,
        command_action: str,
        confirm_token: str,
    ) -> Dict[str, Any]:
        try:
            project_id = await self._resolve_project_arg(args)
        except ValueError as e:
            return {"success": False, "error": str(e)}
        if not project_id:
            return {"success": False, "error": "project or project_id is required"}
        try:
            dry_run = self._bool_arg(args, "dry_run", True)
            include_tasks = self._bool_arg(args, "include_tasks", False)
            return_project = self._bool_arg(args, "return_project", True)
            require_no_open_tasks = False
            if operation == "archive":
                require_no_open_tasks = self._bool_arg(args, "require_no_open_tasks", True)
        except ValueError as e:
            return {"success": False, "error": str(e)}

        validation_args = dict(args)
        validation_args["dry_run"] = dry_run
        problems = validate_archive_project_args(validation_args, confirm_token)
        if problems:
            return {
                "success": False,
                "error": "; ".join(problems),
                "problems": problems,
            }

        keep_project_ids = args.get("keep_project_ids", [])
        if not isinstance(keep_project_ids, list):
            return {"success": False, "error": "keep_project_ids must be an array"}

        return await self.send_command(
            command_action,
            projectId=project_id,
            projectTitle=args.get("project_title"),
            dryRun=dry_run,
            expectedStateHash=args.get("expected_state_hash"),
            expectedCurrentHash=args.get("expected_current_hash"),
            confirm=args.get("confirm", ""),
            requireNoOpenTasks=require_no_open_tasks,
            requireMarker=args.get("require_marker"),
            keepProjectIds=[str(item) for item in keep_project_ids],
            includeTasks=include_tasks,
            returnProject=return_project,
            operation=operation,
        )

    async def archive_project(self, args: Dict[str, Any]) -> Dict[str, Any]:
        return await self._set_project_archive_state(
            args,
            operation="archive",
            command_action="archiveProject",
            confirm_token="ARCHIVE_SP_PROJECT",
        )

    async def unarchive_project(self, args: Dict[str, Any]) -> Dict[str, Any]:
        return await self._set_project_archive_state(
            args,
            operation="unarchive",
            command_action="unarchiveProject",
            confirm_token="UNARCHIVE_SP_PROJECT",
        )

    async def get_menu_tree(self, args: Dict[str, Any]) -> Dict[str, Any]:
        tree = args.get("tree", "both")
        if tree not in {"project", "tag", "both"}:
            return {"success": False, "error": "tree must be one of: project, tag, both"}
        return await self.send_command(
            "getMenuTree",
            tree=tree,
            includeEntities=self._bool_arg(args, "include_entities", False),
        )

    async def create_project_folder(self, args: Dict[str, Any]) -> Dict[str, Any]:
        name = str(args.get("name", "")).strip()
        if not name:
            return {"success": False, "error": "name is required"}
        position = args.get("position", "end")
        if position not in {"end", "start"}:
            return {"success": False, "error": "position must be start or end"}
        dry_run = self._bool_arg(args, "dry_run", True)
        hash_error = self._require_expected_hash_for_apply(args, dry_run)
        if hash_error:
            return hash_error
        return await self.send_command(
            "createMenuFolder",
            tree="project",
            name=name,
            parentFolderId=args.get("parent_folder_id"),
            position=position,
            dryRun=dry_run,
            expectedCurrentHash=args.get("expected_current_hash"),
            returnTree=self._bool_arg(args, "return_tree", True),
        )

    async def create_tag_folder(self, args: Dict[str, Any]) -> Dict[str, Any]:
        name = str(args.get("name", "")).strip()
        if not name:
            return {"success": False, "error": "name is required"}
        position = args.get("position", "end")
        if position not in {"end", "start"}:
            return {"success": False, "error": "position must be start or end"}
        dry_run = self._bool_arg(args, "dry_run", True)
        hash_error = self._require_expected_hash_for_apply(args, dry_run)
        if hash_error:
            return hash_error
        return await self.send_command(
            "createMenuFolder",
            tree="tag",
            name=name,
            parentFolderId=args.get("parent_folder_id"),
            position=position,
            dryRun=dry_run,
            expectedCurrentHash=args.get("expected_current_hash"),
            returnTree=self._bool_arg(args, "return_tree", True),
        )

    async def move_project_to_folder(self, args: Dict[str, Any]) -> Dict[str, Any]:
        project_id = args.get("project_id")
        if not project_id and args.get("project"):
            try:
                project_id = await self._resolve_project(args["project"])
            except ValueError as e:
                return {"success": False, "error": str(e)}
        if not project_id:
            return {"success": False, "error": "project or project_id is required"}
        position = args.get("position", "end")
        if position not in {"end", "start"}:
            return {"success": False, "error": "position must be start or end"}
        dry_run = self._bool_arg(args, "dry_run", True)
        hash_error = self._require_expected_hash_for_apply(args, dry_run)
        if hash_error:
            return hash_error
        return await self.send_command(
            "moveMenuTreeItem",
            tree="project",
            itemId=project_id,
            targetFolderId=args.get("target_folder_id"),
            position=position,
            createMissingNode=self._bool_arg(args, "create_missing_project_node", True),
            dryRun=dry_run,
            expectedCurrentHash=args.get("expected_current_hash"),
            returnTree=self._bool_arg(args, "return_tree", True),
        )

    async def move_tag_to_folder(self, args: Dict[str, Any]) -> Dict[str, Any]:
        tag_id = args.get("tag_id")
        if not tag_id and args.get("tag"):
            try:
                resolved = await self._resolve_tag_names([args["tag"]])
                tag_id = resolved[0]
            except ValueError as e:
                return {"success": False, "error": str(e)}
        if not tag_id:
            return {"success": False, "error": "tag or tag_id is required"}
        position = args.get("position", "end")
        if position not in {"end", "start"}:
            return {"success": False, "error": "position must be start or end"}
        dry_run = self._bool_arg(args, "dry_run", True)
        hash_error = self._require_expected_hash_for_apply(args, dry_run)
        if hash_error:
            return hash_error
        return await self.send_command(
            "moveMenuTreeItem",
            tree="tag",
            itemId=tag_id,
            targetFolderId=args.get("target_folder_id"),
            position=position,
            createMissingNode=self._bool_arg(args, "create_missing_tag_node", True),
            dryRun=dry_run,
            expectedCurrentHash=args.get("expected_current_hash"),
            returnTree=self._bool_arg(args, "return_tree", True),
        )

    async def set_project_tree(self, args: Dict[str, Any]) -> Dict[str, Any]:
        tree = args.get("tree")
        if not isinstance(tree, list):
            return {"success": False, "error": "tree must be an array"}
        dry_run = self._bool_arg(args, "dry_run", True)
        hash_error = self._require_expected_hash_for_apply(args, dry_run)
        if hash_error:
            return hash_error
        return await self.send_command(
            "setProjectTree",
            tree=tree,
            dryRun=dry_run,
            expectedCurrentHash=args.get("expected_current_hash"),
            returnTree=self._bool_arg(args, "return_tree", True),
        )

    async def set_tag_tree(self, args: Dict[str, Any]) -> Dict[str, Any]:
        tree = args.get("tree")
        if not isinstance(tree, list):
            return {"success": False, "error": "tree must be an array"}
        dry_run = self._bool_arg(args, "dry_run", True)
        hash_error = self._require_expected_hash_for_apply(args, dry_run)
        if hash_error:
            return hash_error
        return await self.send_command(
            "setTagTree",
            tree=tree,
            dryRun=dry_run,
            expectedCurrentHash=args.get("expected_current_hash"),
            returnTree=self._bool_arg(args, "return_tree", True),
        )

    async def get_tags(self, args: Dict[str, Any]) -> Dict[str, Any]:
        response = await self.send_command("getAllTags")
        if response.get("success"):
            self._tag_cache = {
                t["id"]: t["title"]
                for t in response.get("result", [])
            }
        return response

    async def create_tag(self, args: Dict[str, Any]) -> Dict[str, Any]:
        tag_data = {
            "title": args.get("title", ""),
            "color": args.get("color", "#FF9800")
        }
        result = await self.send_command("addTag", data=tag_data)
        # Invalidate cache so new tag is picked up on next get_tasks
        self._tag_cache = {}
        return result

    async def delete_task(self, args: Dict[str, Any]) -> Dict[str, Any]:
        validate(args, self._delete_task_input_schema())
        result = await self.send_command(
            "deleteTaskSafe",
            taskId=args["task_id"],
            dryRun=args.get("dry_run", True),
            expectedCurrentHash=args.get("expected_current_hash"),
            confirm=args.get("confirm"),
            requiredDeleteTaskContract=1,
        )
        if args.get("dry_run") is False and result.get("error") == "Timeout waiting for response to deleteTaskSafe":
            return {"success": False, "error": "Task deletion outcome uncertain: read back exact ID; do not retry"}
        return result

    async def delete_tag(self, args: Dict[str, Any]) -> Dict[str, Any]:
        validation_args = {
            **args,
            "dry_run": self._bool_arg(args, "dry_run", True),
        }
        problems = validate_delete_tag_args(validation_args)
        if problems:
            return {
                "success": False,
                "error": "Tag deletion validation failed",
                "problems": problems
            }

        tag_id = args.get("tag_id")
        if not tag_id and args.get("tag"):
            try:
                resolved = await self._resolve_tag_names([args["tag"]])
                tag_id = resolved[0]
            except ValueError as e:
                return {"success": False, "error": str(e)}
        if not tag_id:
            return {"success": False, "error": "tag or tag_id is required"}

        result = await self.send_command(
            "deleteTag",
            tagId=tag_id,
            tagTitle=args.get("tag_title"),
            dryRun=validation_args["dry_run"],
            expectedCurrentHash=args.get("expected_current_hash"),
            confirm=args.get("confirm"),
            requireNoTasks=self._bool_arg(args, "require_no_tasks", True),
            returnTree=self._bool_arg(args, "return_tree", False),
        )
        if result.get("success") and validation_args["dry_run"] is False:
            self._tag_cache = {}
        return result

    def _kanban_board_selectors(self, args: Dict[str, Any]) -> Dict[str, Any]:
        fields = {"board_id": "boardId", "board_title": "boardTitle", "board": "boardSelector"}
        return {target: args[source] for source, target in fields.items() if source in args}

    async def get_kanban_columns(self, args: Dict[str, Any]) -> Dict[str, Any]:
        return await self.send_command(
            "getKanbanColumns",
            **self._kanban_board_selectors(args),
            includeTasks=self._bool_arg(args, "include_tasks", False),
        )

    async def move_task_to_kanban_column(self, args: Dict[str, Any]) -> Dict[str, Any]:
        validation_args = {
            **args,
            "dry_run": self._bool_arg(args, "dry_run", True),
        }
        problems = validate_kanban_move_args(validation_args)
        if problems:
            return {
                "success": False,
                "error": "Kanban column move validation failed",
                "problems": problems
            }

        task_id = str(args.get("task_id") or "")
        if not task_id.strip():
            return {"success": False, "error": "task_id is required"}
        if not (args.get("column_id") or args.get("column_title")):
            return {"success": False, "error": "column_id or column_title is required"}

        position = str(args.get("position") or "top").strip().lower()
        if position not in {"top", "bottom"}:
            return {"success": False, "error": "position must be top or bottom"}
        placement_args = [
            value for value in (
                args.get("index"),
                args.get("before_task_id"),
                args.get("after_task_id"),
            )
            if value is not None and value != ""
        ]
        if len(placement_args) > 1:
            return {
                "success": False,
                "error": "Use only one of index, before_task_id, or after_task_id",
            }

        return await self.send_command(
            "moveTaskToKanbanColumn",
            taskId=task_id,
            **self._kanban_board_selectors(args),
            columnId=args.get("column_id"),
            columnTitle=args.get("column_title"),
            position=position,
            index=args.get("index"),
            beforeTaskId=args.get("before_task_id"),
            afterTaskId=args.get("after_task_id"),
            dryRun=validation_args["dry_run"],
            expectedCurrentHash=args.get("expected_current_hash"),
            confirm=args.get("confirm"),
            returnBoard=self._bool_arg(args, "return_board", True),
        )

    def _kanban_column_command_base(self, args: Dict[str, Any]) -> Dict[str, Any]:
        validation_args = {
            **args,
            "dry_run": self._bool_arg(args, "dry_run", True),
        }
        problems = validate_kanban_column_args(validation_args)
        if problems:
            return {
                "success": False,
                "error": "Kanban column config validation failed",
                "problems": problems,
            }
        return {
            **self._kanban_board_selectors(args),
            "dryRun": validation_args["dry_run"],
            "expectedCurrentHash": args.get("expected_current_hash"),
            "confirm": args.get("confirm"),
            "returnBoard": self._bool_arg(args, "return_board", True),
        }

    def _kanban_column_filter_kwargs(self, args: Dict[str, Any]) -> Dict[str, Any]:
        names = {
            "included_tag_ids": "includedTagIds", "excluded_tag_ids": "excludedTagIds",
            "included_tags_match": "includedTagsMatch", "excluded_tags_match": "excludedTagsMatch",
            "task_done_state": "taskDoneState", "scheduled_state": "scheduledState",
            "backlog_state": "backlogState", "is_parent_tasks_only": "isParentTasksOnly",
            "project_ids": "projectIds", "due_state": "dueState", "deadline_state": "deadlineState",
            "estimate_rule": "estimateRule", "time_spent_rule": "timeSpentRule", "priority_rule": "priorityRule",
            "is_untagged": "isUntagged", "sort_by": "sortBy", "sort_key": "sortKey", "sort_dir": "sortDir",
        }
        return {target: args[source] for source, target in names.items() if source in args}

    async def create_kanban_board(self, args: Dict[str, Any]) -> Dict[str, Any]:
        try:
            validate(args, self._kanban_create_board_input_schema())
            ids = [args["board_id"]] + [column["column_id"] for column in args["columns"]]
            if len(set(ids)) != len(ids) or any(
                re.fullmatch(r"[A-Za-z0-9_-]{1,100}", item) is None
                or item in {"__proto__", "constructor", "prototype"} for item in ids
            ):
                raise ValueError("Некорректные или повторяющиеся ID")
            titles = [args["title"]] + [column["title"] for column in args["columns"]]
            if any(not title.strip() or len(title.strip()) > 200 or re.search(r"[\x00-\x1f\x7f]", title) for title in titles):
                raise ValueError("Некорректное название")
            if "cols" in args and type(args["cols"]) is not int:
                raise ValueError("cols должен быть целым числом")
            for column in args["columns"]:
                for field in ("task_done_state", "scheduled_state", "backlog_state"):
                    if field in column and type(column[field]) is not int:
                        raise ValueError("Состояние должно быть целым числом")
        except (ValidationError, ValueError, TypeError) as error:
            return {"success": False, "error": f"Некорректные параметры создания доски: {error}"}
        payload = {
            "boardId": args["board_id"], "title": args["title"].strip(),
            "columns": [{"columnId": column["column_id"], "title": column["title"].strip(),
                         **self._kanban_column_filter_kwargs(column)} for column in args["columns"]],
            "dryRun": args.get("dry_run", True), "returnBoard": args.get("return_board", True),
        }
        for source, target in (("cols", "cols"), ("confirm", "confirm"), ("expected_current_hash", "expectedCurrentHash")):
            if source in args:
                payload[target] = args[source]
        return await self.send_command("createKanbanBoard", **payload)

    async def update_kanban_board(self, args: Dict[str, Any]) -> Dict[str, Any]:
        base = self._kanban_column_command_base(args)
        if base.get("success") is False:
            return base
        fields = {"layout": "layout", "cols": "cols", "board_cols": "boardCols"}
        return await self.send_command("updateKanbanBoard", **base,
                                       **{target: args[source] for source, target in fields.items() if source in args})

    async def create_kanban_column(self, args: Dict[str, Any]) -> Dict[str, Any]:
        title = str(args.get("title") or "").strip()
        if not title:
            return {"success": False, "error": "title is required"}
        base = self._kanban_column_command_base(args)
        if base.get("success") is False:
            return base
        return await self.send_command(
            "createKanbanColumn",
            **base,
            columnId=args.get("column_id"),
            title=title,
            **self._kanban_column_filter_kwargs(args),
            position=args.get("position") or "end",
        )

    async def update_kanban_column(self, args: Dict[str, Any]) -> Dict[str, Any]:
        if not (args.get("column_id") or args.get("column_title")):
            return {"success": False, "error": "column_id or column_title is required"}
        base = self._kanban_column_command_base(args)
        if base.get("success") is False:
            return base
        return await self.send_command(
            "updateKanbanColumn",
            **base,
            columnId=args.get("column_id"),
            columnTitle=args.get("column_title"),
            title=args.get("title"),
            **self._kanban_column_filter_kwargs(args),
        )

    async def delete_kanban_column(self, args: Dict[str, Any]) -> Dict[str, Any]:
        if not (args.get("column_id") or args.get("column_title")):
            return {"success": False, "error": "column_id or column_title is required"}
        base = self._kanban_column_command_base(args)
        if base.get("success") is False:
            return base
        return await self.send_command(
            "deleteKanbanColumn",
            **base,
            columnId=args.get("column_id"),
            columnTitle=args.get("column_title"),
            requireNoVisibleTasks=self._bool_arg(args, "require_no_visible_tasks", True),
        )

    async def reorder_kanban_columns(self, args: Dict[str, Any]) -> Dict[str, Any]:
        column_ids = args.get("column_ids")
        if not isinstance(column_ids, list) or not all(isinstance(item, str) for item in column_ids):
            return {"success": False, "error": "column_ids must be an array of strings"}
        if not column_ids:
            return {"success": False, "error": "column_ids must not be empty"}
        base = self._kanban_column_command_base(args)
        if base.get("success") is False:
            return base
        return await self.send_command(
            "reorderKanbanColumns",
            **base,
            columnIds=column_ids,
        )

    async def show_notification(self, args: Dict[str, Any]) -> Dict[str, Any]:
        return await self.send_command(
            "showSnack",
            message=args.get("message", ""),
            snackType=args.get("type", "info").upper()
        )

    async def get_focus_state(self, args: Dict[str, Any]) -> Dict[str, Any]:
        if args:
            return {"success": False, "error": "get_focus_state accepts no arguments"}
        focus_state = await asyncio.to_thread(self._local_rest.get_focus_state)
        return {"success": True, "result": focus_state}

    async def trigger_sync(self, args: Dict[str, Any]) -> Dict[str, Any]:
        if args:
            return {"success": False, "error": "trigger_sync accepts no arguments"}
        return await self.send_command("triggerSync")

    async def debug_directories(self, args: Dict[str, Any]) -> Dict[str, Any]:
        return {
            "success": True,
            "transport": "http-daemon",
            "daemon_url": self._bridge.daemon_url,
            "session_id": self._bridge.session_id,
            "tag_cache_size": len(self._tag_cache),
        }

    async def run(self):
        logging.info("Starting Super Productivity MCP Server...")
        self._bridge.start()
        logging.info("PluginBridgeClient registered with daemon, session=%s", self._bridge.session_id)
        try:
            async with mcp.server.stdio.stdio_server() as (read_stream, write_stream):
                await self.server.run(
                    read_stream,
                    write_stream,
                    InitializationOptions(
                        server_name="super-productivity",
                        server_version=__version__,
                        capabilities=self.server.get_capabilities(
                            notification_options=NotificationOptions(),
                            experimental_capabilities={},
                        ),
                    ),
                )
        finally:
            self._bridge.stop()


async def _main():
    server = SuperProductivityMCPServer()
    await server.run()


def main():
    asyncio.run(_main())


if __name__ == "__main__":
    main()
