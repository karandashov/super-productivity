from __future__ import annotations

import ipaddress
import json
import math
import os
import stat
import sys
from pathlib import Path
from typing import Any, Dict, Optional
from urllib.error import HTTPError, URLError
from urllib.parse import urlparse
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener


DEFAULT_BASE_URL = "http://127.0.0.1:3876"
DEFAULT_TIMEOUT_SECONDS = 5.0
MAX_RESPONSE_BYTES = 256 * 1024


class LocalRestAPIError(RuntimeError):
    """A sanitized local REST API failure safe to return through MCP."""


class _RejectRedirects(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def default_token_file() -> Path:
    override = os.environ.get("SP_LOCAL_REST_API_TOKEN_FILE")
    if override:
        return Path(override).expanduser()
    if sys.platform == "darwin":
        return Path.home() / "Library/Application Support/superProductivity/local-rest-api-token"
    if os.name == "nt":
        app_data = os.environ.get("APPDATA")
        if app_data:
            return Path(app_data) / "superProductivity/local-rest-api-token"
        return Path.home() / "AppData/Roaming/superProductivity/local-rest-api-token"
    config_home = Path(os.environ.get("XDG_CONFIG_HOME", Path.home() / ".config"))
    return config_home / "superProductivity/local-rest-api-token"


def _validated_base_url(value: str) -> str:
    parsed = urlparse(value)
    if parsed.scheme != "http" or not parsed.hostname or parsed.username or parsed.password:
        raise LocalRestAPIError("Super Productivity local REST URL must be plain HTTP on loopback")
    if parsed.query or parsed.fragment or parsed.path not in ("", "/"):
        raise LocalRestAPIError("Super Productivity local REST URL must point to the server root")

    hostname = parsed.hostname.casefold()
    is_loopback = hostname == "localhost"
    if not is_loopback:
        try:
            is_loopback = ipaddress.ip_address(hostname).is_loopback
        except ValueError:
            is_loopback = False
    if not is_loopback:
        raise LocalRestAPIError("Super Productivity local REST URL must use a loopback host")
    return value.rstrip("/")


def _read_token(path: Path) -> str:
    try:
        if path.is_symlink():
            raise LocalRestAPIError("Super Productivity local REST token file must not be a symlink")
        file_stat = path.stat()
    except FileNotFoundError as exc:
        raise LocalRestAPIError(
            "Super Productivity local REST token is missing; enable the local REST API in Settings -> Misc"
        ) from exc
    except OSError as exc:
        raise LocalRestAPIError("Super Productivity local REST token file cannot be inspected") from exc

    if not stat.S_ISREG(file_stat.st_mode):
        raise LocalRestAPIError("Super Productivity local REST token path is not a regular file")
    if os.name != "nt" and stat.S_IMODE(file_stat.st_mode) & 0o077:
        raise LocalRestAPIError("Super Productivity local REST token file permissions must be private (0600)")

    try:
        token = path.read_text(encoding="utf-8").strip()
    except OSError as exc:
        raise LocalRestAPIError("Super Productivity local REST token file cannot be read") from exc
    if not token or len(token) > 4096:
        raise LocalRestAPIError("Super Productivity local REST token file is empty or invalid")
    return token


def _require_number(value: Any, field: str) -> float | int:
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        raise LocalRestAPIError(f"Super Productivity /focus returned invalid {field}")
    if value < 0:
        raise LocalRestAPIError(f"Super Productivity /focus returned negative {field}")
    return value


def validate_focus_state(payload: Any) -> Dict[str, Any]:
    if not isinstance(payload, dict) or payload.get("ok") is not True:
        raise LocalRestAPIError("Super Productivity /focus returned an invalid response envelope")
    data = payload.get("data")
    if not isinstance(data, dict):
        raise LocalRestAPIError("Super Productivity /focus returned invalid data")

    mode = data.get("mode")
    if mode not in {"Flowtime", "Pomodoro", "Countdown"}:
        raise LocalRestAPIError("Super Productivity /focus returned an unknown mode")
    cycle = data.get("cycle")
    if isinstance(cycle, bool) or not isinstance(cycle, int) or cycle < 0:
        raise LocalRestAPIError("Super Productivity /focus returned invalid cycle")
    is_session_done = data.get("isSessionDone")
    if not isinstance(is_session_done, bool):
        raise LocalRestAPIError("Super Productivity /focus returned invalid isSessionDone")

    timer = data.get("timer")
    normalized_timer: Optional[Dict[str, Any]] = None
    if timer is not None:
        if not isinstance(timer, dict):
            raise LocalRestAPIError("Super Productivity /focus returned invalid timer")
        purpose = timer.get("purpose")
        status_value = timer.get("status")
        if purpose not in {"work", "break"}:
            raise LocalRestAPIError("Super Productivity /focus returned invalid timer.purpose")
        if status_value not in {"running", "paused", "done"}:
            raise LocalRestAPIError("Super Productivity /focus returned invalid timer.status")
        for field in ("isOvertime", "isLongBreak"):
            if not isinstance(timer.get(field), bool):
                raise LocalRestAPIError(f"Super Productivity /focus returned invalid timer.{field}")
        normalized_timer = {
            "purpose": purpose,
            "status": status_value,
            "isOvertime": timer["isOvertime"],
            "isLongBreak": timer["isLongBreak"],
            "elapsedMs": _require_number(timer.get("elapsedMs"), "timer.elapsedMs"),
            "remainingMs": _require_number(timer.get("remainingMs"), "timer.remainingMs"),
            "durationMs": _require_number(timer.get("durationMs"), "timer.durationMs"),
        }

    return {
        "mode": mode,
        "cycle": cycle,
        "isSessionDone": is_session_done,
        "timer": normalized_timer,
    }


class LocalRestAPIClient:
    def __init__(
        self,
        base_url: Optional[str] = None,
        token_file: Optional[Path] = None,
        timeout_seconds: float = DEFAULT_TIMEOUT_SECONDS,
    ) -> None:
        configured_url = base_url or os.environ.get("SP_LOCAL_REST_API_URL", DEFAULT_BASE_URL)
        self.base_url = _validated_base_url(configured_url)
        self.token_file = token_file or default_token_file()
        self.timeout_seconds = timeout_seconds
        self._opener = build_opener(ProxyHandler({}), _RejectRedirects())

    def get_focus_state(self) -> Dict[str, Any]:
        token = _read_token(self.token_file)
        request = Request(
            f"{self.base_url}/focus",
            headers={
                "Accept": "application/json",
                "Authorization": f"Bearer {token}",
            },
            method="GET",
        )
        try:
            with self._opener.open(request, timeout=self.timeout_seconds) as response:
                body = response.read(MAX_RESPONSE_BYTES + 1)
        except HTTPError as exc:
            if 300 <= exc.code < 400:
                raise LocalRestAPIError("Super Productivity local REST redirect was rejected") from exc
            if exc.code in {401, 403}:
                raise LocalRestAPIError(
                    "Super Productivity local REST authentication failed; regenerate or re-enable its API token"
                ) from exc
            raise LocalRestAPIError(f"Super Productivity local REST returned HTTP {exc.code}") from exc
        except (URLError, TimeoutError, OSError) as exc:
            raise LocalRestAPIError(
                "Super Productivity local REST API is unreachable; start SP and enable it in Settings -> Misc"
            ) from exc

        if len(body) > MAX_RESPONSE_BYTES:
            raise LocalRestAPIError("Super Productivity /focus response is unexpectedly large")
        try:
            payload = json.loads(body.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise LocalRestAPIError("Super Productivity /focus returned malformed JSON") from exc
        return validate_focus_state(payload)
