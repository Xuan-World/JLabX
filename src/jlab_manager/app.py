from __future__ import annotations

import argparse
import asyncio
from collections import deque
import json
import os
import secrets
import sqlite3
import time
from pathlib import Path
from typing import Any, Literal
from urllib.parse import parse_qsl, quote, urlencode, urlsplit, urlunsplit

import httpx
from fastapi import BackgroundTasks, FastAPI, HTTPException, Query, Request, WebSocket, WebSocketDisconnect, status
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse, RedirectResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, ConfigDict, Field, model_validator
from starlette.middleware.gzip import GZipMiddleware
from starlette.types import ASGIApp, Message, Receive, Scope, Send
from starlette.websockets import WebSocketState
from websockets.exceptions import WebSocketException

from . import proxy
from .configure_sync import ConfigureSyncService
from .db import Database, decode_capabilities, make_generation, make_id, now
from .gpu_idle_proxy import GpuIdleProxyService
from .jupyter import (
    JupyterClient,
    MAX_UPLOAD_CHUNK_BYTES,
    ProbeResult,
    is_local_jupyter_url,
    probe,
    reap_local_orphaned_jupyter_ptys,
)
from .registration import RegisterInput, register_url, reprobe_lab, run_registration_probe
from .security import ManagerAccess, SecretBox, load_or_create_key, loopback
from .urls import InvalidJupyterURL, contents_path, normalize_jupyter_url, registered_base, safe_segment, validate_jupyter_token


PACKAGE_DIR = Path(__file__).resolve().parent
STATIC_DIR = PACKAGE_DIR / "static"
DATA_PATH = Path(os.getenv("JLAB_MANAGER_DATA", "~/.local/share/jlab-manager/manager.sqlite3")).expanduser()
SECRET_PATH = Path(os.getenv("JLAB_MANAGER_SECRET_FILE", "~/.local/share/jlab-manager/secret.key")).expanduser()


class LabInput(BaseModel):
    model_config = ConfigDict(extra="forbid")

    display_name: str = Field(min_length=1, max_length=80)
    jupyter_url: str = Field(min_length=1, max_length=2048)
    token: str | None = Field(default=None, max_length=512)

    @model_validator(mode="after")
    def validate_token(self) -> "LabInput":
        try:
            validate_jupyter_token(self.token)
        except InvalidJupyterURL as exc:
            raise ValueError(str(exc)) from exc
        return self


class MachineCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    display_name: str = Field(min_length=1, max_length=80)
    host: str = Field(default="", max_length=255)
    note: str = Field(default="", max_length=500)
    lab: LabInput | None = None

    @model_validator(mode="after")
    def require_lab(self) -> "MachineCreate":
        if self.lab is None:
            raise ValueError("至少登记一个 JupyterLab 实例")
        return self


class MachinePatch(BaseModel):
    model_config = ConfigDict(extra="forbid")

    display_name: str | None = Field(default=None, min_length=1, max_length=80)
    host: str | None = Field(default=None, max_length=255)
    note: str | None = Field(default=None, max_length=500)


class LabPatch(BaseModel):
    model_config = ConfigDict(extra="forbid")

    display_name: str | None = Field(default=None, min_length=1, max_length=80)
    jupyter_url: str | None = Field(default=None, max_length=2048)
    token: str | None = Field(default=None, max_length=512)

    @model_validator(mode="after")
    def validate_token(self) -> "LabPatch":
        try:
            validate_jupyter_token(self.token)
        except InvalidJupyterURL as exc:
            raise ValueError(str(exc)) from exc
        return self


class PreferenceUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    machine_id: str | None = Field(default=None, min_length=1, max_length=128)
    lab_id: str | None = Field(default=None, min_length=1, max_length=128)
    term_scrollback: int | None = Field(default=None, ge=500, le=50000)


class FileSave(BaseModel):
    model_config = ConfigDict(extra="forbid")
    path: str = Field(min_length=1, max_length=4096)
    content: str = Field(max_length=8 * 1024 * 1024)


def _validate_terminal_frame(frame: list[Any]) -> None:
    if not (2 <= len(frame) <= 5):
        raise ValueError("Invalid terminal frame")
    kind = frame[0]
    if kind == "stdin":
        if len(frame) != 2 or not isinstance(frame[1], str) or len(frame[1]) > 65536:
            raise ValueError("Invalid stdin frame")
    elif kind == "set_size":
        if len(frame) != 5 or not all(isinstance(v, int) and not isinstance(v, bool) and 0 <= v <= 10000 for v in frame[1:]):
            raise ValueError("Invalid set_size frame")
    else:
        raise ValueError("Unsupported terminal frame")


class HttpTerminalInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    frame: list[Any] | None = None
    frames: list[list[Any]] | None = Field(default=None, min_length=1, max_length=64)

    @model_validator(mode="after")
    def validate_frame(self) -> "HttpTerminalInput":
        if (self.frame is None) == (self.frames is None):
            raise ValueError("Provide either frame or frames")
        for item in self.all_frames:
            _validate_terminal_frame(item)
        return self

    @property
    def all_frames(self) -> list[list[Any]]:
        return [self.frame] if self.frame is not None else (self.frames or [])


class TerminalBatchDelete(BaseModel):
    model_config = ConfigDict(extra="forbid")
    names: list[str] = Field(min_length=1, max_length=500)

    @model_validator(mode="after")
    def validate_names(self) -> "TerminalBatchDelete":
        cleaned: list[str] = []
        seen: set[str] = set()
        for name in self.names:
            if not safe_segment(name):
                raise ValueError("Invalid terminal name")
            if name not in seen:
                seen.add(name)
                cleaned.append(name)
        self.names = cleaned
        return self


class TerminalOrderUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    names: list[str] = Field(max_length=500)

    @model_validator(mode="after")
    def validate_names(self) -> "TerminalOrderUpdate":
        cleaned: list[str] = []
        seen: set[str] = set()
        for name in self.names:
            if not safe_segment(name):
                raise ValueError("Invalid terminal name")
            if name not in seen:
                seen.add(name)
                cleaned.append(name)
        self.names = cleaned
        return self


VALID_SNAP_LAYOUTS = frozenset({
    "single", "cols-2", "rows-2", "left-1-right-2", "left-2-right-1",
    "cols-3", "quad", "left-1-right-3", "top-1-bottom-3", "grid-6",
    # legacy aliases
    "columns", "rows",
})


class PresetTab(BaseModel):
    model_config = ConfigDict(extra="forbid")
    lab_id: str = Field(min_length=1, max_length=128)
    kind: Literal["terminal", "file", "workspace"]
    target: str = Field(default="", max_length=4096)

    @model_validator(mode="after")
    def validate_target(self) -> "PresetTab":
        if not safe_segment(self.lab_id):
            raise ValueError("Invalid lab identifier")
        if self.kind == "terminal" and not safe_segment(self.target):
            raise ValueError("Invalid terminal name")
        if self.kind == "file":
            if not self.target:
                raise ValueError("File path required")
            contents_path(self.target)
        if self.kind == "workspace" and self.target:
            raise ValueError("Workspace takes no target")
        return self


class PresetWindow(BaseModel):
    model_config = ConfigDict(extra="forbid")
    slot: int | None = Field(default=None, ge=0, le=5)
    active: int = Field(default=0, ge=0, le=11)
    pinned: bool = False
    tabs: list[PresetTab] | None = Field(default=None, min_length=1, max_length=12)
    lab_id: str | None = Field(default=None, min_length=1, max_length=128)
    kind: Literal["terminal", "file", "workspace"] | None = None
    target: str = Field(default="", max_length=4096)

    @model_validator(mode="after")
    def normalize_window(self) -> "PresetWindow":
        if self.tabs is not None:
            if self.lab_id is not None or self.kind is not None:
                raise ValueError("Specify either tabs or single tab fields")
            if self.active >= len(self.tabs):
                self.active = 0
            lead = self.tabs[self.active]
            self.lab_id = lead.lab_id
            self.kind = lead.kind
            self.target = lead.target
            return self
        if not self.lab_id or not self.kind:
            raise ValueError("Window requires tabs or lab_id and kind")
        single = PresetTab(lab_id=self.lab_id, kind=self.kind, target=self.target)
        self.tabs = [single]
        self.active = 0
        return self


class PresetCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: str = Field(min_length=1, max_length=80)
    layout: str = Field(min_length=1, max_length=32)
    splits: dict[str, float] = Field(default_factory=dict)
    windows: list[PresetWindow] = Field(min_length=1, max_length=6)

    @model_validator(mode="after")
    def validate_preset(self) -> "PresetCreate":
        clean_name = self.name.strip()
        if not clean_name:
            raise ValueError("Preset name required")
        self.name = clean_name
        if self.layout not in VALID_SNAP_LAYOUTS:
            raise ValueError("Unknown layout")
        if len(self.splits) > 8 or any(
            not k.isalnum() or len(k) > 12 or not (10.0 <= float(v) <= 90.0)
            for k, v in self.splits.items()
        ):
            raise ValueError("Invalid split ratios")
        return self


class PresetPatch(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: str | None = Field(default=None, min_length=1, max_length=80)
    layout: str | None = Field(default=None, min_length=1, max_length=32)
    splits: dict[str, float] | None = None
    windows: list[PresetWindow] | None = Field(default=None, min_length=1, max_length=6)

    @model_validator(mode="after")
    def validate_patch(self) -> "PresetPatch":
        if self.name is not None:
            self.name = self.name.strip()
            if not self.name:
                raise ValueError("Preset name required")
        if self.layout is not None and self.layout not in VALID_SNAP_LAYOUTS:
            raise ValueError("Unknown layout")
        if self.splits is not None and (
            len(self.splits) > 8 or any(
                not k.isalnum() or len(k) > 12 or not (10.0 <= float(v) <= 90.0)
                for k, v in self.splits.items()
            )
        ):
            raise ValueError("Invalid split ratios")
        return self


class TerminalAliasUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    alias: str = Field(default="", max_length=80)


class MachineOrderUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    machine_ids: list[str] = Field(min_length=1, max_length=256)

    @model_validator(mode="after")
    def validate_ids(self) -> "MachineOrderUpdate":
        cleaned: list[str] = []
        seen: set[str] = set()
        for mid in self.machine_ids:
            if not isinstance(mid, str) or not safe_segment(mid):
                raise ValueError("Invalid machine id")
            if mid not in seen:
                seen.add(mid)
                cleaned.append(mid)
        self.machine_ids = cleaned
        return self


class DesktopStateItem(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: str = Field(min_length=1, max_length=64)
    name: str = Field(min_length=1, max_length=80)
    layout: str = Field(default="single", min_length=1, max_length=32)
    active_pane: int = Field(default=0, ge=0, le=5)
    splits: dict[str, float] = Field(default_factory=dict)
    windows: list[PresetWindow] = Field(default_factory=list, max_length=6)

    @model_validator(mode="after")
    def validate_desktop(self) -> "DesktopStateItem":
        self.name = self.name.strip()
        if not self.name or not safe_segment(self.id):
            raise ValueError("Invalid desktop metadata")
        if self.layout not in VALID_SNAP_LAYOUTS:
            raise ValueError("Unknown layout")
        if len(self.splits) > 8 or any(
            not k.isalnum() or len(k) > 12 or not (10.0 <= float(v) <= 90.0)
            for k, v in self.splits.items()
        ):
            raise ValueError("Invalid split ratios")
        return self


class WorkspaceStateUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    layout: str = Field(default="single", min_length=1, max_length=32)
    active_pane: int = Field(default=0, ge=0, le=5)
    active_preset_id: str | None = Field(default=None, max_length=128)
    active_desktop_id: str | None = Field(default=None, max_length=64)
    splits: dict[str, float] = Field(default_factory=dict)
    windows: list[PresetWindow] = Field(default_factory=list, max_length=6)
    desktops: list[DesktopStateItem] = Field(default_factory=list, max_length=24)

    @model_validator(mode="after")
    def validate_ws(self) -> "WorkspaceStateUpdate":
        if self.layout not in VALID_SNAP_LAYOUTS:
            raise ValueError("Unknown layout")
        if len(self.splits) > 8 or any(
            not k.isalnum() or len(k) > 12 or not (10.0 <= float(v) <= 90.0)
            for k, v in self.splits.items()
        ):
            raise ValueError("Invalid split ratios")
        if self.active_preset_id is not None and (not self.active_preset_id or not safe_segment(self.active_preset_id)):
            self.active_preset_id = None
        if self.active_desktop_id is not None and (not self.active_desktop_id or not safe_segment(self.active_desktop_id)):
            self.active_desktop_id = None
        return self


class ConfigureSyncRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    source_machine_id: str = Field(min_length=1, max_length=128)
    target_machine_ids: list[str] = Field(default_factory=list, max_length=256)
    mode: Literal["p2p", "broadcast"] = "p2p"
    conflict_policy: Literal["ask", "skip", "backup_overwrite"] = "ask"

    @model_validator(mode="after")
    def validate_sync_ids(self) -> "ConfigureSyncRequest":
        if not safe_segment(self.source_machine_id):
            raise ValueError("Invalid source machine id")
        cleaned: list[str] = []
        seen: set[str] = set()
        for tid in self.target_machine_ids:
            if not isinstance(tid, str) or not safe_segment(tid):
                raise ValueError("Invalid target machine id")
            if tid != self.source_machine_id and tid not in seen:
                seen.add(tid)
                cleaned.append(tid)
        if not cleaned and self.mode != "broadcast":
            raise ValueError("At least one distinct target machine required")
        self.target_machine_ids = cleaned
        return self


class FileCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    path: str = Field(max_length=4096)
    type: Literal["file", "notebook", "directory"]
    ext: Literal[".py", ".txt"] | None = None

    @model_validator(mode="after")
    def file_extension(self) -> "FileCreate":
        if self.ext is not None and self.type != "file":
            raise ValueError("Only files take an extension")
        return self


class Manager:
    def __init__(self, database: Database | None = None, secrets: SecretBox | None = None,
                 transport: httpx.AsyncBaseTransport | None = None) -> None:
        self.db = database or Database(DATA_PATH)
        self.secrets = secrets or SecretBox(load_or_create_key(SECRET_PATH))
        self.transport = transport
        raw_trusted = os.getenv("JLAB_MANAGER_TRUSTED_LAB_BASES", "").strip()
        if not raw_trusted or raw_trusted == "*":
            # Default workbench mode: every Lab explicitly registered in JLX is trusted for same-origin embedding.
            self.trusted_bases: frozenset[str] | None = None
        elif raw_trusted.lower() == "none":
            self.trusted_bases = frozenset()
        else:
            self.trusted_bases = frozenset(registered_base(url) for url in raw_trusted.split())

    def is_trusted_base(self, base: str) -> bool:
        return self.trusted_bases is None or base in self.trusted_bases

    def machine_status(self, machine_id: str) -> str:
        labs = self.db.labs(machine_id)
        if not labs:
            return "empty"
        states = {lab["status"] for lab in labs}
        if "online" in states:
            return "online"
        if states <= {"offline", "error"}:
            return "offline"
        if "auth_required" in states:
            return "auth_required"
        return "checking"

    def lab_view(self, row: Any) -> dict[str, Any]:
        capabilities = decode_capabilities(row["capabilities"])
        trusted = self.is_trusted_base(row["base_url"])
        return {
            "id": row["id"],
            "machine_id": row["machine_id"],
            "display_name": row["display_name"],
            "jupyter_url": row["lab_url"],
            "base_url": row["base_url"],
            "status": row["status"],
            "capabilities": capabilities,
            "jupyter_version": row["jupyter_version"],
            "last_checked": row["last_checked"],
            "last_error": row["last_error"],
            "observed": self.db.observation(row["id"]),
            "cached_terminals": self.db.cached_terminals(row),
            "terminal_order": self.db.terminal_order(row),
            "folded_terminals": self.db.folded_terminals(row),
            "marked_terminals": self.db.marked_terminals(row),
            "open_url": f"/api/v1/labs/{row['id']}/open",
            "native_url": f"/api/v1/labs/{row['id']}/native",
            "proxy_url": proxy.prefix(row["id"]) if trusted else None,
            "embed_url": proxy.embed_url(row) if trusted else None,
            "launch_url": f"/api/v1/labs/{row['id']}/open",
        }

    def machine_view(self, row: Any) -> dict[str, Any]:
        labs = [self.lab_view(lab) for lab in self.db.labs(row["id"])]
        return {
            "id": row["id"],
            "display_name": self.db.machine_display_name(row),
            "host": row["host"],
            "machine_count": row["machine_count"],
            "gpu_count": row["gpu_count"],
            "note": row["note"],
            "status": self.machine_status(row["id"]),
            "labs": labs,
            "created_at": row["created_at"],
            "updated_at": row["updated_at"],
        }

    def preset_view(self, row: Any) -> dict[str, Any]:
        try:
            splits = json.loads(row["splits"])
            if not isinstance(splits, dict):
                splits = {}
        except ValueError:
            splits = {}
        try:
            windows = json.loads(row["windows"])
            if not isinstance(windows, list):
                windows = []
        except ValueError:
            windows = []
        return {
            "id": row["id"],
            "name": row["name"],
            "layout": row["layout"],
            "splits": splits,
            "windows": windows,
            "created_at": row["created_at"],
            "updated_at": row["updated_at"],
        }

    def presets(self) -> list[dict[str, Any]]:
        return [self.preset_view(row) for row in self.db.presets()]

    def terminal_aliases(self) -> dict[str, str]:
        return self.db.terminal_aliases()

    def workspace_state(self) -> dict[str, Any] | None:
        row = self.db.workspace_state()
        if not row:
            return None
        try:
            splits = json.loads(row["splits"])
            if not isinstance(splits, dict):
                splits = {}
        except ValueError:
            splits = {}
        try:
            windows = json.loads(row["windows"])
            if not isinstance(windows, list):
                windows = []
        except ValueError:
            windows = []
        try:
            desktops = json.loads(row["desktops"]) if "desktops" in row.keys() else []
            if not isinstance(desktops, list):
                desktops = []
        except ValueError:
            desktops = []
        active_desktop_id = row["active_desktop_id"] if "active_desktop_id" in row.keys() else ""
        return {
            "layout": row["layout"],
            "active_pane": row["active_pane"],
            "active_preset_id": row["active_preset_id"],
            "active_desktop_id": active_desktop_id or None,
            "splits": splits,
            "windows": windows,
            "desktops": desktops,
            "updated_at": row["updated_at"],
        }

    def save_workspace_state(self, values: WorkspaceStateUpdate) -> dict[str, Any]:
        timestamp = now()
        splits_json = json.dumps({k: round(float(v), 1) for k, v in values.splits.items()}, ensure_ascii=False)
        windows_json = json.dumps([w.model_dump() for w in values.windows], ensure_ascii=False)
        desktops_json = json.dumps([d.model_dump() for d in values.desktops], ensure_ascii=False)
        preset_id = values.active_preset_id if (values.active_preset_id and self.db.preset(values.active_preset_id)) else None
        desktop_id = values.active_desktop_id or ""
        self.db.execute(
            "INSERT INTO workspace_state(id, layout, active_pane, active_preset_id, active_desktop_id, splits, windows, desktops, updated_at) "
            "VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?) "
            "ON CONFLICT(id) DO UPDATE SET layout=excluded.layout, active_pane=excluded.active_pane, "
            "active_preset_id=excluded.active_preset_id, active_desktop_id=excluded.active_desktop_id, "
            "splits=excluded.splits, windows=excluded.windows, desktops=excluded.desktops, updated_at=excluded.updated_at",
            (values.layout, values.active_pane, preset_id, desktop_id, splits_json, windows_json, desktops_json, timestamp),
        )
        return self.workspace_state() or {}

    def terminal_scrollback(self) -> int:
        row = self.db.preference()
        raw = row["term_scrollback"] if (row and "term_scrollback" in row.keys()) else None
        try:
            val = int(raw) if raw is not None else 5000
        except (TypeError, ValueError):
            val = 5000
        return max(500, min(50000, val))

    def preferences(self) -> dict[str, Any]:
        row = self.db.preference()
        return {
            "machine_id": row["machine_id"] if row else None,
            "lab_id": row["lab_id"] if row else None,
            "term_scrollback": self.terminal_scrollback(),
        }

    def save_preferences(self, values: PreferenceUpdate) -> dict[str, Any]:
        existing = self.db.preference()
        fields = values.model_fields_set
        has_selection = ("machine_id" in fields) or ("lab_id" in fields)
        if has_selection:
            machine_id = values.machine_id
            lab_id = values.lab_id
        else:
            machine_id = existing["machine_id"] if existing else None
            lab_id = existing["lab_id"] if existing else None

        if machine_id and not self.db.machine(machine_id):
            raise HTTPException(status_code=404, detail="机器不存在")
        if lab_id:
            lab = self.db.lab(lab_id)
            if not lab:
                raise HTTPException(status_code=404, detail="JupyterLab 实例不存在")
            if machine_id and lab["machine_id"] != machine_id:
                raise HTTPException(status_code=400, detail="实例不属于当前机器")
            machine_id = machine_id or lab["machine_id"]

        scrollback = (
            values.term_scrollback
            if ("term_scrollback" in fields and values.term_scrollback is not None)
            else self.terminal_scrollback()
        )
        timestamp = now()
        self.db.execute(
            "INSERT INTO preferences(id, machine_id, lab_id, term_scrollback, updated_at) VALUES (1, ?, ?, ?, ?) "
            "ON CONFLICT(id) DO UPDATE SET machine_id=excluded.machine_id, lab_id=excluded.lab_id, "
            "term_scrollback=excluded.term_scrollback, updated_at=excluded.updated_at",
            (machine_id, lab_id, str(scrollback), timestamp),
        )
        return self.preferences()

    async def probe_lab(
        self,
        lab_id: str,
        *,
        snapshot: tuple[str, str | None, str] | None = None,
    ) -> dict[str, Any]:
        row = self.db.lab(lab_id)
        if not row:
            raise HTTPException(status_code=404, detail="JupyterLab 实例不存在")
        expected_base, expected_token_ciphertext, expected_generation = snapshot or (
            row["base_url"], row["token_ciphertext"], row["probe_generation"]
        )
        if (row["base_url"] != expected_base
                or row["token_ciphertext"] != expected_token_ciphertext
                or row["probe_generation"] != expected_generation):
            return self.lab_view(row)
        try:
            token = self.secrets.open(expected_token_ciphertext)
        except ValueError:
            result = ProbeResult("error", {}, error="JupyterLab token 无法解密，请重新保存 token")
        else:
            result = await probe(expected_base, token, transport=self.transport)
        timestamp = now()
        self.db.execute(
            "UPDATE labs SET status=?, capabilities=?, jupyter_version=?, last_checked=?, last_error=?, updated_at=? "
            "WHERE id=? AND base_url=? AND token_ciphertext IS ? AND probe_generation=?",
            (
                result.status,
                json.dumps(result.capabilities if result.status == "online" else {}, ensure_ascii=False),
                result.version,
                timestamp,
                result.error,
                timestamp,
                lab_id,
                expected_base,
                expected_token_ciphertext,
                expected_generation,
            ),
        )
        current = self.db.lab(lab_id)
        if current is None:
            raise HTTPException(status_code=404, detail="JupyterLab 实例不存在")
        return self.lab_view(current)

    def create_lab(self, machine_id: str, values: LabInput) -> Any:
        normalized, token = self._normalize_lab(values)
        lab_id = make_id("lab")
        generation = make_generation()
        timestamp = now()
        token_ciphertext = self.secrets.seal(token)
        with self.db.transaction() as connection:
            if connection.execute("SELECT 1 FROM machines WHERE id = ?", (machine_id,)).fetchone() is None:
                raise HTTPException(status_code=404, detail="机器不存在")
            return self._insert_lab(connection, machine_id, values, normalized, token_ciphertext, generation, timestamp, lab_id)

    def create_machine(self, values: MachineCreate) -> Any:
        """Create a machine and its first Lab in one database transaction."""
        normalized, token = self._normalize_lab(values.lab)
        machine_id = make_id("machine")
        lab_id = make_id("lab")
        generation = make_generation()
        timestamp = now()
        host = values.host.strip() or httpx.URL(normalized.base_url).host
        token_ciphertext = self.secrets.seal(token)
        try:
            with self.db.transaction() as connection:
                next_sort = int(connection.execute("SELECT COALESCE(MAX(sort_order), 0) + 1 FROM machines").fetchone()[0])
                connection.execute(
                    "INSERT INTO machines(id,display_name,host,machine_count,gpu_count,note,sort_order,created_at,updated_at) "
                    "VALUES(?,?,?,?,?,?,?,?,?)",
                    (machine_id, values.display_name.strip(), host, 1, 0, values.note.strip(), next_sort, timestamp, timestamp),
                )
                connection.execute(
                    "INSERT INTO machine_aliases(machine_id, explicit) VALUES(?, 1)", (machine_id,)
                )
                self._insert_lab(
                    connection, machine_id, values.lab, normalized, token_ciphertext, generation, timestamp, lab_id,
                )
                return connection.execute("SELECT * FROM machines WHERE id = ?", (machine_id,)).fetchone()
        except sqlite3.Error as exc:
            raise HTTPException(status_code=503, detail="机器注册暂时不可用") from exc

    @staticmethod
    def _normalize_lab(values: LabInput) -> tuple[Any, str | None]:
        try:
            normalized = normalize_jupyter_url(values.jupyter_url)
        except InvalidJupyterURL as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        return normalized, values.token if values.token is not None else normalized.token

    @staticmethod
    def _insert_lab(
        connection: Any,
        machine_id: str,
        values: LabInput,
        normalized: Any,
        token_ciphertext: str | None,
        generation: str,
        timestamp: str,
        lab_id: str,
    ) -> Any:
        connection.execute(
            "INSERT INTO labs(id,machine_id,display_name,lab_url,base_url,token_ciphertext,"
            "probe_generation,status,capabilities,created_at,updated_at) "
            "VALUES(?,?,?,?,?,?,?,'unverified','{}',?,?)",
            (
                lab_id,
                machine_id,
                values.display_name.strip(),
                normalized.lab_url,
                normalized.base_url,
                token_ciphertext,
                generation,
                timestamp,
                timestamp,
            ),
        )
        connection.execute(
            "INSERT INTO lab_observations(lab_id,state,checked_at,hostname,ip,node_count,gpu_count,"
            "probe_generation) VALUES(?, 'pending', NULL, NULL, NULL, NULL, NULL, ?)",
            (lab_id, generation),
        )
        return connection.execute("SELECT * FROM labs WHERE id = ?", (lab_id,)).fetchone()


class FastAssetMiddleware:
    """Apply GZip compression and smart Cache-Control to JLX UI & API responses without touching /jupyter/ proxy streams."""

    def __init__(self, app: ASGIApp) -> None:
        self.raw_app = app
        self.gzip_app = GZipMiddleware(app, minimum_size=512, compresslevel=5)

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.raw_app(scope, receive, send)
            return
        path: str = scope.get("path", "")
        if path.startswith("/jupyter/"):
            await self.raw_app(scope, receive, send)
            return

        is_vendor = path.startswith("/vendor/")
        is_static = is_vendor or path == "/" or path.endswith((".js", ".css", ".html", ".svg", ".ico"))

        async def send_with_cache(message: Message) -> None:
            if is_static and message["type"] == "http.response.start":
                raw_headers = list(message.get("headers", []))
                has_cc = any(k.lower() == b"cache-control" for k, _ in raw_headers)
                if not has_cc:
                    cc = b"public, max-age=86400" if is_vendor else b"no-store, no-cache"
                    raw_headers.append((b"cache-control", cc))
                    message = {**message, "headers": raw_headers}
            await send(message)

        await self.gzip_app(scope, receive, send_with_cache)


manager = Manager()
configure_sync = ConfigureSyncService()
gpu_idle_proxy = GpuIdleProxyService(client_factory=lambda lab_id: resource_client(lab_id))
app = FastAPI(title="JupyterLab Manager", version="0.1.0")
app.add_middleware(FastAssetMiddleware)
app.add_middleware(ManagerAccess)


@app.exception_handler(RequestValidationError)
async def invalid_input(request: Request, exc: RequestValidationError) -> JSONResponse:
    # Pydantic errors can include the entire submitted body, including a token.
    return JSONResponse({"detail": "Invalid request input"}, status_code=422)


def require_machine(machine_id: str) -> Any:
    row = manager.db.machine(machine_id)
    if not row:
        raise HTTPException(status_code=404, detail="机器不存在")
    return row


def require_lab(lab_id: str) -> Any:
    row = manager.db.lab(lab_id)
    if not row:
        raise HTTPException(status_code=404, detail="JupyterLab 实例不存在")
    return row


@app.get("/api/health")
async def health() -> dict[str, str]:
    return {"status": "ok", "service": "jlab-manager"}


@app.get("/api/v1/bootstrap")
async def bootstrap() -> dict[str, Any]:
    return {
        "machines": [manager.machine_view(row) for row in manager.db.machines()],
        "preferences": manager.preferences(),
        "presets": manager.presets(),
        "term_aliases": manager.terminal_aliases(),
        "workspace": manager.workspace_state(),
    }


@app.post("/api/v1/register")
async def register(values: RegisterInput, background_tasks: BackgroundTasks) -> dict[str, Any]:
    return await register_url(manager, values.jupyter_url, background_tasks, values.machine_id)


@app.get("/api/v1/machines")
async def list_machines() -> dict[str, Any]:
    return {"machines": [manager.machine_view(row) for row in manager.db.machines()], "preferences": manager.preferences()}


@app.put("/api/v1/machines/order")
async def reorder_machines(values: MachineOrderUpdate) -> dict[str, Any]:
    existing = [row["id"] for row in manager.db.machines()]
    existing_set = set(existing)
    ordered = [mid for mid in values.machine_ids if mid in existing_set]
    for mid in existing:
        if mid not in ordered:
            ordered.append(mid)
    with manager.db.transaction() as connection:
        for idx, mid in enumerate(ordered, start=1):
            connection.execute("UPDATE machines SET sort_order = ? WHERE id = ?", (idx, mid))
    return {"machine_ids": ordered}


@app.post("/api/v1/machines", status_code=status.HTTP_201_CREATED)
async def create_machine(
    values: MachineCreate,
    background_tasks: BackgroundTasks,
) -> dict[str, Any]:
    machine = manager.create_machine(values)
    lab = manager.db.labs(machine["id"])[0]
    background_tasks.add_task(run_registration_probe, manager, lab["id"])
    return manager.machine_view(machine)


@app.patch("/api/v1/machines/{machine_id}")
async def update_machine(machine_id: str, values: MachinePatch) -> dict[str, Any]:
    row = require_machine(machine_id)
    changes = values.model_dump(exclude_none=True)
    if not changes:
        return manager.machine_view(row)
    if "display_name" in changes:
        manager.db.mark_machine_alias_explicit(machine_id)
    changes["updated_at"] = now()
    assignments = ", ".join(f"{key} = ?" for key in changes)
    manager.db.execute(f"UPDATE machines SET {assignments} WHERE id = ?", tuple(changes.values()) + (machine_id,))
    return manager.machine_view(manager.db.machine(machine_id))


@app.delete("/api/v1/machines/{machine_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_machine(machine_id: str) -> None:
    require_machine(machine_id)
    with manager.db.transaction() as connection:
        connection.execute(
            "UPDATE preferences SET machine_id = NULL, lab_id = NULL, updated_at = ? WHERE machine_id = ?",
            (now(), machine_id),
        )
        connection.execute("DELETE FROM machines WHERE id = ?", (machine_id,))
    gpu_idle_proxy.invalidate(machine_id)


@app.post("/api/v1/machines/{machine_id}/labs", status_code=status.HTTP_201_CREATED)
async def create_lab(
    machine_id: str,
    values: LabInput,
    background_tasks: BackgroundTasks,
) -> dict[str, Any]:
    lab = manager.create_lab(machine_id, values)
    background_tasks.add_task(run_registration_probe, manager, lab["id"])
    return manager.lab_view(lab)


@app.patch("/api/v1/labs/{lab_id}")
async def update_lab(
    lab_id: str,
    values: LabPatch,
    background_tasks: BackgroundTasks,
) -> dict[str, Any]:
    row = require_lab(lab_id)
    changes: dict[str, Any] = {}
    if values.display_name is not None:
        changes["display_name"] = values.display_name.strip()
    if values.jupyter_url is not None:
        try:
            normalized = normalize_jupyter_url(values.jupyter_url)
        except InvalidJupyterURL as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        changes.update({"lab_url": normalized.lab_url, "base_url": normalized.base_url})
        # An omitted token may be reused only for the same registered API base.
        if values.token is None and (normalized.token or normalized.base_url != row["base_url"]):
            changes["token_ciphertext"] = manager.secrets.seal(normalized.token)
    if values.token is not None:
        changes["token_ciphertext"] = manager.secrets.seal(values.token)
    endpoint_changed = values.jupyter_url is not None or values.token is not None
    if changes:
        if endpoint_changed:
            changes.update({"status": "unverified", "last_error": None, "updated_at": now()})
        else:
            changes["updated_at"] = now()
        assignments = ", ".join(f"{key} = ?" for key in changes)
        manager.db.execute(f"UPDATE labs SET {assignments} WHERE id = ?", tuple(changes.values()) + (lab_id,))
    if endpoint_changed or not changes:
        return await reprobe_lab(manager, lab_id, background_tasks)
    return manager.lab_view(require_lab(lab_id))


@app.delete("/api/v1/labs/{lab_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_lab(lab_id: str) -> None:
    row = require_lab(lab_id)
    with manager.db.transaction() as connection:
        connection.execute(
            "UPDATE preferences SET lab_id = NULL, updated_at = ? WHERE lab_id = ?",
            (now(), lab_id),
        )
        connection.execute("DELETE FROM labs WHERE id = ?", (lab_id,))
        if connection.execute(
            "SELECT 1 FROM labs WHERE machine_id = ? LIMIT 1", (row["machine_id"],)
        ).fetchone() is None:
            connection.execute("UPDATE machines SET updated_at = ? WHERE id = ?", (now(), row["machine_id"]))


@app.post("/api/v1/labs/{lab_id}/probe")
async def probe_existing_lab(lab_id: str, background_tasks: BackgroundTasks) -> dict[str, Any]:
    return await reprobe_lab(manager, lab_id, background_tasks)


def resource_client(lab_id: str) -> JupyterClient:
    row = require_lab(lab_id)
    try:
        return JupyterClient(row["base_url"], manager.secrets.open(row["token_ciphertext"]), manager.transport)
    except ValueError:
        raise HTTPException(502, "Invalid stored Jupyter endpoint or credential") from None


def require_trusted_base(base: str) -> None:
    if not manager.is_trusted_base(base):
        raise HTTPException(403, "此 Lab 未获准在管理器同源打开；请在其原站登录")


def trusted_client(lab_id: str) -> JupyterClient:
    client = resource_client(lab_id)
    require_trusted_base(client.base)
    return client


@app.api_route("/jupyter/{lab_id}", methods=["GET", "HEAD", "OPTIONS", "POST", "PUT", "PATCH", "DELETE"])
async def proxy_lab_root(request: Request, lab_id: str) -> Response:
    return await proxy.http(request, trusted_client(lab_id), lab_id, "")


@app.api_route("/jupyter/{lab_id}/{path:path}", methods=["GET", "HEAD", "OPTIONS", "POST", "PUT", "PATCH", "DELETE"])
async def proxy_lab(request: Request, lab_id: str, path: str) -> Response:
    return await proxy.http(request, trusted_client(lab_id), lab_id, path)


async def _relay_websocket(websocket: WebSocket, client: JupyterClient, path: str, query: str) -> None:
    code = 1011
    protocols = [p for p in websocket.scope.get("subprotocols", []) if p == "v1.kernel.websocket.jupyter.org"]
    try:
        async with client.proxy_socket(path, query, protocols) as upstream:
            await websocket.accept(subprotocol=upstream.subprotocol)

            async def to_upstream() -> int:
                while True:
                    frame = await websocket.receive()
                    if frame["type"] == "websocket.disconnect":
                        return 1000
                    if frame.get("bytes") is not None:
                        await upstream.send(frame["bytes"])
                    elif frame.get("text") is not None:
                        await upstream.send(frame["text"])
                    else:
                        return 1003

            is_terminal_stream = path.startswith("terminals/websocket/")

            async def to_browser() -> int:
                seen_stdout = 0
                async for frame in upstream:
                    if isinstance(frame, str):
                        if is_terminal_stream and seen_stdout < 2:
                            seen_stdout += 1
                            frame = proxy.compact_initial_terminal_frame(frame)
                        if proxy.contains_credential_text(frame, client.token):
                            if is_terminal_stream:
                                frame = proxy.redact_credential_text(frame, client.token)
                            else:
                                return 1011
                        await websocket.send_text(frame)
                    elif isinstance(frame, bytes):
                        if proxy.contains_credential(frame, client.token):
                            return 1011
                        await websocket.send_bytes(frame)
                    else:
                        return 1003
                return 1000

            tasks = [asyncio.create_task(to_upstream()), asyncio.create_task(to_browser())]
            try:
                done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
                code = max(task.result() for task in done)
            finally:
                for task in tasks:
                    task.cancel()
                await asyncio.gather(*tasks, return_exceptions=True)
    except (WebSocketException, WebSocketDisconnect, OSError, TimeoutError, ValueError):
        code = 1011
    finally:
        if (websocket.client_state != WebSocketState.DISCONNECTED
                and websocket.application_state != WebSocketState.DISCONNECTED):
            await websocket.close(code=code)


async def _proxy_websocket(websocket: WebSocket, lab_id: str, path: str) -> None:
    try:
        query = proxy.query_without_token(websocket.scope["query_string"].decode(), reject=True)
        proxy.checked_path(websocket.scope.get("raw_path", b""), path)
        client = trusted_client(lab_id)
    except (HTTPException, ValueError):
        await websocket.close(code=1008)
        return
    await _relay_websocket(websocket, client, path, query)


@app.websocket("/jupyter/{lab_id}")
async def proxy_lab_ws_root(websocket: WebSocket, lab_id: str) -> None:
    await _proxy_websocket(websocket, lab_id, "")


@app.websocket("/jupyter/{lab_id}/{path:path}")
async def proxy_lab_ws(websocket: WebSocket, lab_id: str, path: str) -> None:
    await _proxy_websocket(websocket, lab_id, path)


@app.get("/api/v1/labs/{lab_id}/terminals")
async def list_terminals(lab_id: str, include_workspace: bool = Query(default=False)) -> Any:
    client = resource_client(lab_id)
    if include_workspace:
        payload = await client.workspace_terminals()
        raw_items = payload.get("items") if isinstance(payload, dict) else payload
    else:
        payload = await client.terminals()
        raw_items = payload
    if isinstance(raw_items, list):
        manager.db.set_cached_terminals(lab_id, raw_items)
    return payload


@app.post("/api/v1/labs/{lab_id}/terminals", status_code=201)
async def create_terminal(lab_id: str) -> dict[str, str]:
    created = await resource_client(lab_id).create_terminal()
    if isinstance(created.get("name"), str):
        # Jupyter can reuse a deleted terminal's numeric name; never inherit its old alias or marks.
        manager.db.set_terminal_alias(lab_id, created["name"], "")
        manager.db.remove_folded_terminal_names(lab_id, {created["name"]})
        manager.db.remove_marked_terminal_names(lab_id, {created["name"]})
        manager.db.add_cached_terminal(lab_id, created["name"])
    return created


async def _reap_local_stuck_terminals(client: JupyterClient, target_names: set[str]) -> set[str]:
    """If deleted terminals on a local JupyterLab stay stuck due to orphaned PTY holders, reap them."""
    if not target_names or not is_local_jupyter_url(client.base):
        return set()
    try:
        rows = await client.terminals()
    except HTTPException:
        return set()
    still = {str(item.get("name")) for item in rows} & target_names
    if not still:
        return set()
    await asyncio.sleep(0.15)
    try:
        rows = await client.terminals()
    except HTTPException:
        return still
    still = {str(item.get("name")) for item in rows} & target_names
    if not still:
        return set()
    reaped = await asyncio.to_thread(reap_local_orphaned_jupyter_ptys, client.base)
    if reaped <= 0:
        return still
    for _ in range(10):
        await asyncio.sleep(0.15)
        try:
            rows = await client.terminals()
        except HTTPException:
            return still
        still = {str(item.get("name")) for item in rows} & target_names
        if not still:
            return set()
    return still


@app.post("/api/v1/labs/{lab_id}/terminals/batch-delete")
async def batch_delete_terminals(lab_id: str, values: TerminalBatchDelete) -> dict[str, Any]:
    target_names = set(values.names)
    for sid, sess in list(_HTTP_TERM_SESSIONS.items()):
        if sess.lab_id == lab_id and sess.name in target_names:
            _HTTP_TERM_SESSIONS.pop(sid, None)
            sess.cancel()
    client = resource_client(lab_id)
    result = await client.delete_terminals_batch(values.names)
    deleted = [str(item) for item in (result.get("deleted") or [])]
    failed = [str(item) for item in (result.get("failed") or [])]
    if deleted:
        stuck = await _reap_local_stuck_terminals(client, set(deleted))
        if stuck:
            deleted = [name for name in deleted if name not in stuck]
            failed.extend(name for name in sorted(stuck) if name not in failed)
            result["deleted"] = deleted
            result["failed"] = failed
            result["deleted_count"] = len(deleted)
            result["failed_count"] = len(failed)
    if deleted:
        for name in deleted:
            _LAST_TERM_SIZES.pop((lab_id, name), None)
            _LAST_TERM_MOUSE_MODES.pop((lab_id, name), None)
        deleted_set = set(deleted)
        manager.db.delete_terminal_runtime_states(lab_id, deleted_set)
        manager.db.remove_cached_terminals(lab_id, deleted_set)
        manager.db.remove_terminal_order_names(lab_id, deleted_set)
        manager.db.remove_folded_terminal_names(lab_id, deleted_set)
        manager.db.remove_marked_terminal_names(lab_id, deleted_set)
        manager.db.remove_terminal_aliases(lab_id, deleted_set)
    return result


@app.put("/api/v1/labs/{lab_id}/terminals/order")
async def reorder_terminals(lab_id: str, values: TerminalOrderUpdate) -> dict[str, Any]:
    require_lab(lab_id)
    ordered = manager.db.set_terminal_order(lab_id, values.names)
    return {"lab_id": lab_id, "names": ordered}


@app.put("/api/v1/labs/{lab_id}/terminals/folded")
async def update_folded_terminals(lab_id: str, values: TerminalOrderUpdate) -> dict[str, Any]:
    require_lab(lab_id)
    folded = manager.db.set_folded_terminals(lab_id, values.names)
    return {"lab_id": lab_id, "names": folded}


@app.put("/api/v1/labs/{lab_id}/terminals/marked")
async def update_marked_terminals(lab_id: str, values: TerminalOrderUpdate) -> dict[str, Any]:
    require_lab(lab_id)
    marked = manager.db.set_marked_terminals(lab_id, values.names)
    return {"lab_id": lab_id, "names": marked}


@app.get("/api/v1/labs/{lab_id}/terminals/{name}/size")
async def get_terminal_remote_size(lab_id: str, name: str) -> dict[str, int | None]:
    require_lab(lab_id)
    if not safe_segment(name):
        raise HTTPException(422, "Invalid terminal name")
    known = _LAST_TERM_SIZES.get((lab_id, name))
    return {"rows": known[0], "cols": known[1]} if known else {"rows": None, "cols": None}


@app.delete("/api/v1/labs/{lab_id}/terminals/{name}", status_code=204)
async def delete_terminal(lab_id: str, name: str) -> None:
    for sid, sess in list(_HTTP_TERM_SESSIONS.items()):
        if sess.lab_id == lab_id and sess.name == name:
            _HTTP_TERM_SESSIONS.pop(sid, None)
            sess.cancel()
    _LAST_TERM_SIZES.pop((lab_id, name), None)
    _LAST_TERM_MOUSE_MODES.pop((lab_id, name), None)
    manager.db.delete_terminal_runtime_states(lab_id, {name})
    client = resource_client(lab_id)
    await client.delete_terminal(name)
    await _reap_local_stuck_terminals(client, {name})
    manager.db.remove_terminal_aliases(lab_id, {name})
    manager.db.remove_cached_terminals(lab_id, {name})
    manager.db.remove_terminal_order_names(lab_id, {name})
    manager.db.remove_folded_terminal_names(lab_id, {name})
    manager.db.remove_marked_terminal_names(lab_id, {name})


@app.put("/api/v1/labs/{lab_id}/terminals/{name}/alias")
async def update_terminal_alias(lab_id: str, name: str, values: TerminalAliasUpdate) -> dict[str, str]:
    require_lab(lab_id)
    if not safe_segment(name):
        raise HTTPException(422, "Invalid terminal name")
    clean = values.alias.strip()
    manager.db.set_terminal_alias(lab_id, name, clean)
    return {"lab_id": lab_id, "name": name, "alias": clean}


@app.get("/api/v1/labs/{lab_id}/directory")
async def list_directory(lab_id: str, path: str = Query(default="", max_length=4096)) -> dict[str, Any]:
    return await resource_client(lab_id).directory(path)


@app.post("/api/v1/labs/{lab_id}/files", status_code=201)
async def create_file(lab_id: str, values: FileCreate) -> dict[str, str]:
    return await resource_client(lab_id).create_file(values.path, values.type, values.ext)


@app.put("/api/v1/labs/{lab_id}/files/upload")
async def upload_file(
    lab_id: str,
    request: Request,
    path: str = Query(min_length=1, max_length=4096),
    chunk: int | None = Query(default=None),
) -> dict[str, str]:
    if chunk is not None and chunk != -1 and chunk < 1:
        raise HTTPException(422, "Invalid upload chunk")
    content_length = request.headers.get("content-length")
    if content_length is not None:
        try:
            if int(content_length) > MAX_UPLOAD_CHUNK_BYTES:
                raise HTTPException(413, "上传分片超过 6 MB 限制")
        except ValueError:
            raise HTTPException(400, "Invalid Content-Length") from None
    client = resource_client(lab_id)
    try:
        contents_path(path)
    except ValueError:
        raise HTTPException(422, "Invalid relative Jupyter path") from None
    raw = await request.body()
    if len(raw) > MAX_UPLOAD_CHUNK_BYTES:
        raise HTTPException(413, "上传分片超过 6 MB 限制")
    return await client.upload_file(path, raw, chunk)


@app.get("/api/v1/labs/{lab_id}/content")
async def read_file_content(lab_id: str, path: str = Query(min_length=1, max_length=4096)) -> dict[str, Any]:
    return await resource_client(lab_id).read_file(path)


@app.put("/api/v1/labs/{lab_id}/content")
async def save_file_content(lab_id: str, values: FileSave) -> dict[str, Any]:
    return await resource_client(lab_id).save_file(values.path, values.content)


@app.websocket("/api/v1/labs/{lab_id}/terminals/{name}/ws")
async def terminal_ws(websocket: WebSocket, lab_id: str, name: str) -> None:
    if websocket.scope["query_string"] or not safe_segment(name):
        if getattr(app.state, "allow_remote", False):
            import logging
            logging.getLogger("jlab_manager.ws").warning(
                "terminal_ws rejected 1008: has_query=%s name=%r", bool(websocket.scope["query_string"]), name
            )
        await websocket.close(code=1008)
        return
    try:
        client = resource_client(lab_id)
    except HTTPException:
        await websocket.close(code=1008)
        return
    code = 1000
    try:
        async with client.terminal_socket(name) as upstream:
            await websocket.accept()
            ws_send_lock = asyncio.Lock()
            size_key = (lab_id, name)
            size_queue: asyncio.Queue[str] = asyncio.Queue(maxsize=16)
            _WS_TERM_SIZE_QUEUES.setdefault(size_key, set()).add(size_queue)

            async def send_browser(payload: str) -> None:
                async with ws_send_lock:
                    await websocket.send_text(payload)

            known = _LAST_TERM_SIZES.get(size_key)
            if known:
                await send_browser(json.dumps(["remote_size", known[0], known[1]]))
            mouse_restore = _initial_mouse_restore_frame(lab_id, name)
            if mouse_restore:
                await send_browser(mouse_restore)

            async def to_jupyter() -> int:
                while True:
                    frame = await websocket.receive()
                    if frame["type"] == "websocket.disconnect":
                        return 1000
                    text = frame.get("text")
                    if text is None:
                        return 1003
                    if text == '["ping"]':
                        await send_browser('["pong"]')
                        continue
                    if text.startswith('["set_size"'):
                        _record_term_size_text(lab_id, name, text)
                    await upstream.send(text)

            async def to_browser() -> int:
                seen_frames = 0
                async for text in upstream:
                    if not isinstance(text, str):
                        return 1003
                    _record_term_mouse_modes(lab_id, name, text)
                    if seen_frames < 3:
                        seen_frames += 1
                        text = proxy.compact_initial_terminal_frame(
                            text,
                            fallback_mouse_modes=_LAST_TERM_MOUSE_MODES.get((lab_id, name)),
                            max_lines=manager.terminal_scrollback() + 500,
                        )
                    if proxy.contains_credential_text(text, client.token):
                        text = proxy.redact_credential_text(text, client.token)
                    await send_browser(text)
                return 1000

            async def push_remote_sizes() -> int:
                while True:
                    payload = await size_queue.get()
                    await send_browser(payload)

            tasks = [
                asyncio.create_task(to_jupyter()),
                asyncio.create_task(to_browser()),
                asyncio.create_task(push_remote_sizes()),
            ]
            try:
                done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
                code = max(task.result() for task in done)
            finally:
                subscribers = _WS_TERM_SIZE_QUEUES.get(size_key)
                if subscribers is not None:
                    subscribers.discard(size_queue)
                    if not subscribers:
                        _WS_TERM_SIZE_QUEUES.pop(size_key, None)
                for task in tasks:
                    task.cancel()
                await asyncio.gather(*tasks, return_exceptions=True)
    except (WebSocketException, WebSocketDisconnect, OSError, TimeoutError):
        code = 1011
    finally:
        if (websocket.client_state != WebSocketState.DISCONNECTED
                and websocket.application_state != WebSocketState.DISCONNECTED):
            await websocket.close(code=code)


_HTTP_TERM_IDLE_TIMEOUT = 300.0
_HTTP_TERM_MAX_SESSIONS = 32
_HTTP_TERM_MAX_BUFFER_BYTES = 2 * 1024 * 1024
_LAST_TERM_SIZES: dict[tuple[str, str], tuple[int, int]] = {}
_LAST_TERM_MOUSE_MODES: dict[tuple[str, str], dict[str, str]] = {}
_WS_TERM_SIZE_QUEUES: dict[tuple[str, str], set[asyncio.Queue[str]]] = {}


def _load_persisted_terminal_runtime_states() -> None:
    try:
        items = manager.db.terminal_runtime_states()
    except sqlite3.Error:
        return
    for item in items:
        key = (item["lab_id"], item["name"])
        rows, cols = item.get("rows"), item.get("cols")
        if isinstance(rows, int) and isinstance(cols, int) and 5 <= rows <= 500 and 20 <= cols <= 500:
            _LAST_TERM_SIZES.setdefault(key, (rows, cols))
        modes = item.get("mouse_modes")
        if isinstance(modes, dict) and modes:
            _LAST_TERM_MOUSE_MODES.setdefault(key, dict(modes))


def _initial_mouse_restore_frame(lab_id: str, name: str) -> str | None:
    modes = _LAST_TERM_MOUSE_MODES.get((lab_id, name))
    if not modes or not any(modes.get(m) == "h" for m in ("1000", "1002", "1003")):
        return None
    seq = "\x1b[?1049h" + "".join(f"\x1b[?{num}h" for num, hl in modes.items() if hl == "h")
    return json.dumps(["stdout", seq], ensure_ascii=False)


def _broadcast_term_size(lab_id: str, name: str, rows: int, cols: int) -> None:
    payload = json.dumps(["remote_size", rows, cols])
    for sess in list(_HTTP_TERM_SESSIONS.values()):
        if sess.lab_id == lab_id and sess.name == name and not sess.closed:
            sess.push_out(payload)
    for queue in list(_WS_TERM_SIZE_QUEUES.get((lab_id, name), ())):
        if queue.full():
            try:
                queue.get_nowait()
            except asyncio.QueueEmpty:
                pass
        try:
            queue.put_nowait(payload)
        except asyncio.QueueFull:
            pass


def _record_term_mouse_modes(lab_id: str, name: str, raw: str) -> None:
    if "\\u001b[?" not in raw and "\x1b[?" not in raw:
        return
    key = (lab_id, name)
    prev = dict(_LAST_TERM_MOUSE_MODES.get(key) or {})
    modes = _LAST_TERM_MOUSE_MODES.setdefault(key, {})
    proxy.update_terminal_mouse_modes(modes, raw)
    if not modes:
        _LAST_TERM_MOUSE_MODES.pop(key, None)
    if modes != prev:
        try:
            manager.db.save_terminal_runtime_state(lab_id, name, mouse_modes=dict(modes))
        except sqlite3.Error:
            pass


def _record_term_size_frame(lab_id: str, name: str, frame: list[Any]) -> None:
    if len(frame) >= 3 and frame[0] == "set_size":
        rows, cols = frame[1], frame[2]
        if (
            isinstance(rows, int) and not isinstance(rows, bool)
            and isinstance(cols, int) and not isinstance(cols, bool)
            and 5 <= rows <= 500 and 20 <= cols <= 500
        ):
            key = (lab_id, name)
            new_size = (rows, cols)
            prev = _LAST_TERM_SIZES.get(key)
            _LAST_TERM_SIZES[key] = new_size
            if new_size != prev:
                try:
                    manager.db.save_terminal_runtime_state(lab_id, name, rows=rows, cols=cols)
                except sqlite3.Error:
                    pass
                _broadcast_term_size(lab_id, name, rows, cols)


_load_persisted_terminal_runtime_states()


def _record_term_size_text(lab_id: str, name: str, raw: str) -> None:
    try:
        frame = json.loads(raw)
    except ValueError:
        return
    if isinstance(frame, list):
        _record_term_size_frame(lab_id, name, frame)


class _HttpTermSession:
    """In-memory HTTP Long-Polling + POST bridge to an upstream Jupyter terminal WebSocket."""

    def __init__(self, sid: str, lab_id: str, name: str, client: JupyterClient) -> None:
        self.sid = sid
        self.lab_id = lab_id
        self.name = name
        self.client = client
        self.out_chunks: deque[str] = deque()
        self.out_bytes = 0
        self.in_queue: asyncio.Queue[str] = asyncio.Queue(maxsize=256)
        self.has_output = asyncio.Event()
        self.ready = asyncio.Event()
        self.connect_error: str | None = None
        self.closed = False
        self.last_seen = time.monotonic()
        self.task: asyncio.Task[None] | None = None
        self.expire_task: asyncio.Task[None] | None = None

    def touch(self) -> None:
        self.last_seen = time.monotonic()

    def push_out(self, text: str) -> None:
        size = len(text)
        while self.out_chunks and self.out_bytes + size > _HTTP_TERM_MAX_BUFFER_BYTES:
            self.out_bytes -= len(self.out_chunks.popleft())
        self.out_chunks.append(text)
        self.out_bytes += size
        self.has_output.set()

    def drain_out(self) -> list[str]:
        frames = list(self.out_chunks)
        self.out_chunks.clear()
        self.out_bytes = 0
        if not self.closed:
            self.has_output.clear()
        return frames

    async def run(self) -> None:
        try:
            async with self.client.terminal_socket(self.name) as upstream:
                mouse_restore = _initial_mouse_restore_frame(self.lab_id, self.name)
                if mouse_restore:
                    self.push_out(mouse_restore)
                self.ready.set()

                async def to_jupyter() -> None:
                    while True:
                        text = await self.in_queue.get()
                        await upstream.send(text)

                async def to_browser() -> None:
                    seen_frames = 0
                    async for text in upstream:
                        if not isinstance(text, str):
                            return
                        _record_term_mouse_modes(self.lab_id, self.name, text)
                        if seen_frames < 3:
                            seen_frames += 1
                            text = proxy.compact_initial_terminal_frame(
                                text,
                                limit=proxy.INITIAL_HTTP_STDOUT_LIMIT,
                                fallback_mouse_modes=_LAST_TERM_MOUSE_MODES.get((self.lab_id, self.name)),
                                max_lines=manager.terminal_scrollback() + 500,
                            )
                        if proxy.contains_credential_text(text, self.client.token):
                            text = proxy.redact_credential_text(text, self.client.token)
                        self.push_out(text)

                async def watch_idle() -> None:
                    while True:
                        await asyncio.sleep(5.0)
                        if time.monotonic() - self.last_seen > _HTTP_TERM_IDLE_TIMEOUT:
                            return

                tasks = [
                    asyncio.create_task(to_jupyter()),
                    asyncio.create_task(to_browser()),
                    asyncio.create_task(watch_idle()),
                ]
                try:
                    await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
                finally:
                    for t in tasks:
                        t.cancel()
                    await asyncio.gather(*tasks, return_exceptions=True)
        except (WebSocketException, OSError, TimeoutError, ValueError):
            if not self.ready.is_set():
                self.connect_error = "无法连接远端终端"
        finally:
            self.closed = True
            self.ready.set()
            self.has_output.set()
            if _HTTP_TERM_SESSIONS.get(self.sid) is self:
                self.expire_task = asyncio.create_task(_expire_http_term_session(self.sid))

    def cancel(self) -> None:
        self.closed = True
        self.has_output.set()
        if self.expire_task and not self.expire_task.done():
            self.expire_task.cancel()
        if self.task and not self.task.done():
            self.task.cancel()


_HTTP_TERM_SESSIONS: dict[str, _HttpTermSession] = {}
_HTTP_POLL_WAKE_WAITERS: set[asyncio.Event] = set()


def _wake_shared_http_poll() -> None:
    for evt in list(_HTTP_POLL_WAKE_WAITERS):
        evt.set()


async def _expire_http_term_session(sid: str) -> None:
    await asyncio.sleep(10.0)
    session = _HTTP_TERM_SESSIONS.get(sid)
    if session and session.closed:
        _HTTP_TERM_SESSIONS.pop(sid, None)


def _require_http_term_session(lab_id: str, name: str, sid: str) -> _HttpTermSession:
    if not safe_segment(name) or not safe_segment(sid):
        raise HTTPException(422, "Invalid terminal session")
    session = _HTTP_TERM_SESSIONS.get(sid)
    if session is None or session.lab_id != lab_id or session.name != name:
        raise HTTPException(404, "终端 HTTP 会话已过期")
    session.touch()
    return session


@app.post("/api/v1/labs/{lab_id}/terminals/{name}/http", status_code=201)
async def open_http_terminal(lab_id: str, name: str) -> dict[str, Any]:
    if not safe_segment(name):
        raise HTTPException(422, "Invalid terminal name")
    client = resource_client(lab_id)
    if len(_HTTP_TERM_SESSIONS) >= _HTTP_TERM_MAX_SESSIONS:
        oldest_sid = min(_HTTP_TERM_SESSIONS, key=lambda k: _HTTP_TERM_SESSIONS[k].last_seen)
        old = _HTTP_TERM_SESSIONS.pop(oldest_sid, None)
        if old:
            old.cancel()
    sid = secrets.token_urlsafe(18)
    session = _HttpTermSession(sid, lab_id, name, client)
    _HTTP_TERM_SESSIONS[sid] = session
    session.task = asyncio.create_task(session.run())
    try:
        await asyncio.wait_for(session.ready.wait(), timeout=15.0)
    except TimeoutError:
        _HTTP_TERM_SESSIONS.pop(sid, None)
        session.cancel()
        raise HTTPException(504, "连接远端终端超时") from None
    if session.connect_error or (session.closed and not session.out_chunks):
        _HTTP_TERM_SESSIONS.pop(sid, None)
        session.cancel()
        raise HTTPException(502, session.connect_error or "无法连接远端终端")
    _wake_shared_http_poll()
    known = _LAST_TERM_SIZES.get((lab_id, name))
    payload: dict[str, Any] = {"sid": sid}
    if known:
        payload["remote_size"] = {"rows": known[0], "cols": known[1]}
    return payload


@app.get("/api/v1/terminals/http/poll")
async def poll_http_terminals_shared(
    sids: str = Query(min_length=1, max_length=2048),
    wait: float = Query(default=10.0, ge=0.0, le=20.0),
) -> JSONResponse:
    sid_list: list[str] = []
    seen: set[str] = set()
    for raw in sids.split(","):
        sid = raw.strip()
        if not sid:
            continue
        if not safe_segment(sid):
            raise HTTPException(422, "Invalid terminal session")
        if sid not in seen:
            seen.add(sid)
            sid_list.append(sid)
    if not sid_list or len(sid_list) > _HTTP_TERM_MAX_SESSIONS:
        raise HTTPException(422, "Invalid terminal session list")

    active: list[_HttpTermSession] = []
    has_immediate = False
    for sid in sid_list:
        sess = _HTTP_TERM_SESSIONS.get(sid)
        if sess is None:
            has_immediate = True
            continue
        sess.touch()
        active.append(sess)
        if sess.out_chunks or sess.closed:
            has_immediate = True

    if not has_immediate and active and wait > 0:
        wake_evt = asyncio.Event()
        _HTTP_POLL_WAKE_WAITERS.add(wake_evt)
        waiters = [asyncio.create_task(s.has_output.wait()) for s in active]
        wake_task = asyncio.create_task(wake_evt.wait())
        waiters.append(wake_task)
        try:
            done, _ = await asyncio.wait(waiters, timeout=wait, return_when=asyncio.FIRST_COMPLETED)
        finally:
            _HTTP_POLL_WAKE_WAITERS.discard(wake_evt)
            for t in waiters:
                if not t.done():
                    t.cancel()
            await asyncio.gather(*waiters, return_exceptions=True)
        if any(s.out_chunks and not s.closed for s in active) and not wake_task.done():
            await asyncio.sleep(0.015)

    results: dict[str, dict[str, Any]] = {}
    for sid in sid_list:
        sess = _HTTP_TERM_SESSIONS.get(sid)
        if sess is None:
            results[sid] = {"frames": [], "closed": True, "missing": True}
            continue
        sess.touch()
        frames = sess.drain_out()
        closed = sess.closed
        if closed:
            _HTTP_TERM_SESSIONS.pop(sid, None)
        entry: dict[str, Any] = {"frames": frames, "closed": closed}
        known = _LAST_TERM_SIZES.get((sess.lab_id, sess.name))
        if known:
            entry["remote_size"] = {"rows": known[0], "cols": known[1]}
        results[sid] = entry

    return JSONResponse(
        {"sessions": results},
        headers={"Cache-Control": "no-store"},
    )


@app.get("/api/v1/labs/{lab_id}/terminals/{name}/http/{sid}")
async def poll_http_terminal(
    lab_id: str,
    name: str,
    sid: str,
    wait: float = Query(default=12.0, ge=0.0, le=20.0),
) -> JSONResponse:
    session = _require_http_term_session(lab_id, name, sid)
    if wait <= 0.5:
        _wake_shared_http_poll()
    if not session.out_chunks and not session.closed and wait > 0:
        try:
            await asyncio.wait_for(session.has_output.wait(), timeout=wait)
        except TimeoutError:
            pass
        if session.out_chunks and not session.closed:
            await asyncio.sleep(0.015)
    frames = session.drain_out()
    closed = session.closed
    if closed:
        _HTTP_TERM_SESSIONS.pop(sid, None)
    body: dict[str, Any] = {"frames": frames, "closed": closed}
    known = _LAST_TERM_SIZES.get((lab_id, name))
    if known:
        body["remote_size"] = {"rows": known[0], "cols": known[1]}
    return JSONResponse(
        body,
        headers={"Cache-Control": "no-store"},
    )


@app.post("/api/v1/labs/{lab_id}/terminals/{name}/http/{sid}", status_code=204)
async def send_http_terminal(lab_id: str, name: str, sid: str, values: HttpTerminalInput) -> None:
    session = _require_http_term_session(lab_id, name, sid)
    if session.closed:
        raise HTTPException(410, "终端连接已关闭")
    try:
        for item in values.all_frames:
            if item[0] == "set_size":
                _record_term_size_frame(lab_id, name, item)
            session.in_queue.put_nowait(json.dumps(item, ensure_ascii=False))
    except asyncio.QueueFull:
        raise HTTPException(429, "终端输入队列已满") from None


@app.delete("/api/v1/labs/{lab_id}/terminals/{name}/http/{sid}", status_code=204)
async def close_http_terminal(lab_id: str, name: str, sid: str) -> None:
    if not safe_segment(name) or not safe_segment(sid):
        raise HTTPException(422, "Invalid terminal session")
    session = _HTTP_TERM_SESSIONS.get(sid)
    if session and session.lab_id == lab_id and session.name == name:
        _HTTP_TERM_SESSIONS.pop(sid, None)
        session.cancel()


def _url_with_token(raw_url: str, token: str | None) -> str:
    if not token:
        return raw_url
    parts = urlsplit(raw_url)
    pairs = [(k, v) for k, v in parse_qsl(parts.query, keep_blank_values=True) if k.lower() != "token"]
    pairs.append(("token", token))
    return urlunsplit((parts.scheme, parts.netloc, parts.path, urlencode(pairs), parts.fragment))


@app.get("/api/v1/labs/{lab_id}/open")
async def open_lab(lab_id: str) -> RedirectResponse:
    """Open the registered Lab without putting its bearer token in a URL."""
    row = require_lab(lab_id)
    require_trusted_base(row["base_url"])
    return RedirectResponse(
        proxy.embed_url(row),
        status_code=status.HTTP_307_TEMPORARY_REDIRECT,
        headers={"Referrer-Policy": "no-referrer", "Cache-Control": "no-store"},
    )


@app.get("/api/v1/labs/{lab_id}/native")
async def open_lab_native(lab_id: str, path: str | None = Query(default=None, max_length=4096)) -> RedirectResponse:
    """Redirect a standalone browser tab directly to the full upstream JupyterLab URL with its token."""
    row = require_lab(lab_id)
    try:
        token = manager.secrets.open(row["token_ciphertext"])
    except ValueError:
        raise HTTPException(502, "Invalid stored Jupyter credential") from None

    if path is not None and path.strip():
        try:
            encoded_tree = contents_path(path)
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc
        base_target = f"{row['base_url']}lab/tree/{encoded_tree}" if encoded_tree else f"{row['base_url']}lab"
    else:
        base_target = row["lab_url"]

    return RedirectResponse(
        _url_with_token(base_target, token),
        status_code=status.HTTP_307_TEMPORARY_REDIRECT,
        headers={"Referrer-Policy": "no-referrer", "Cache-Control": "no-store"},
    )


@app.get("/api/v1/machines/{machine_id}/gpu-idle")
async def get_machine_gpu_idle(machine_id: str, refresh: bool = Query(default=False)) -> dict[str, Any]:
    row = require_machine(machine_id)
    machine = manager.machine_view(row)
    return await gpu_idle_proxy.resolve_summary(machine, force_refresh=refresh)


@app.get("/gpu-idle/{machine_id}")
async def redirect_machine_gpu_idle_root(machine_id: str) -> RedirectResponse:
    require_machine(machine_id)
    return RedirectResponse(
        f"/gpu-idle/{quote(machine_id, safe='')}/",
        status_code=status.HTTP_307_TEMPORARY_REDIRECT,
        headers={"Cache-Control": "no-store"},
    )


@app.api_route("/gpu-idle/{machine_id}/{subpath:path}", methods=["GET", "POST"])
async def proxy_machine_gpu_idle(request: Request, machine_id: str, subpath: str = "") -> Response:
    row = require_machine(machine_id)
    machine = manager.machine_view(row)
    return await gpu_idle_proxy.proxy_request(request, machine, subpath)


@app.get("/api/v1/configure/status")
async def get_configure_status(refresh: bool = Query(default=False)) -> dict[str, Any]:
    machines = [manager.machine_view(row) for row in manager.db.machines()]
    data = await configure_sync.inspect_all(machines, resource_client, force_refresh=refresh)
    active_job = configure_sync.latest_active_job()
    if active_job:
        data["active_job"] = active_job
    return data


@app.post("/api/v1/configure/sync")
async def start_configure_sync(values: ConfigureSyncRequest) -> dict[str, Any]:
    machines = [manager.machine_view(row) for row in manager.db.machines()]
    try:
        return await configure_sync.start_sync(
            machines=machines,
            client_factory=resource_client,
            source_machine_id=values.source_machine_id,
            target_machine_ids=values.target_machine_ids,
            mode=values.mode,
            conflict_policy=values.conflict_policy,
        )
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc


@app.get("/api/v1/configure/jobs")
async def get_active_configure_job() -> dict[str, Any]:
    return {
        "active_job": configure_sync.latest_active_job(),
        "recent_jobs": configure_sync.recent_jobs(),
    }


@app.get("/api/v1/configure/jobs/{job_id}")
async def get_configure_job(job_id: str) -> dict[str, Any]:
    if not safe_segment(job_id):
        raise HTTPException(422, "Invalid job id")
    job = configure_sync.get_job(job_id)
    if job is None:
        raise HTTPException(404, "同步任务不存在")
    return job


@app.get("/api/v1/preferences")
async def get_preferences() -> dict[str, Any]:
    return manager.preferences()


@app.put("/api/v1/preferences")
async def update_preferences(values: PreferenceUpdate) -> dict[str, Any]:
    return manager.save_preferences(values)


@app.get("/api/v1/workspace")
async def get_workspace_state() -> dict[str, Any]:
    return {"workspace": manager.workspace_state()}


@app.put("/api/v1/workspace")
async def update_workspace_state(values: WorkspaceStateUpdate) -> dict[str, Any]:
    return manager.save_workspace_state(values)


@app.get("/api/v1/presets")
async def list_presets() -> dict[str, Any]:
    return {"presets": manager.presets()}


@app.post("/api/v1/presets", status_code=status.HTTP_201_CREATED)
async def create_preset(values: PresetCreate) -> dict[str, Any]:
    preset_id = make_id("preset")
    timestamp = now()
    windows_json = json.dumps([w.model_dump() for w in values.windows], ensure_ascii=False)
    splits_json = json.dumps({k: round(float(v), 1) for k, v in values.splits.items()}, ensure_ascii=False)
    manager.db.execute(
        "INSERT INTO layout_presets(id, name, layout, splits, windows, created_at, updated_at) VALUES (?,?,?,?,?,?,?)",
        (preset_id, values.name, values.layout, splits_json, windows_json, timestamp, timestamp),
    )
    row = manager.db.preset(preset_id)
    if not row:
        raise HTTPException(503, "预设保存失败")
    return manager.preset_view(row)


@app.patch("/api/v1/presets/{preset_id}")
async def update_preset(preset_id: str, values: PresetPatch) -> dict[str, Any]:
    row = manager.db.preset(preset_id)
    if not row:
        raise HTTPException(404, "预设不存在")
    updates: dict[str, Any] = {}
    if values.name is not None:
        updates["name"] = values.name
    if values.layout is not None:
        updates["layout"] = values.layout
    if values.splits is not None:
        updates["splits"] = json.dumps({k: round(float(v), 1) for k, v in values.splits.items()}, ensure_ascii=False)
    if values.windows is not None:
        updates["windows"] = json.dumps([w.model_dump() for w in values.windows], ensure_ascii=False)
    if updates:
        updates["updated_at"] = now()
        assignments = ", ".join(f"{k} = ?" for k in updates)
        manager.db.execute(f"UPDATE layout_presets SET {assignments} WHERE id = ?", tuple(updates.values()) + (preset_id,))
    return manager.preset_view(manager.db.preset(preset_id))


@app.delete("/api/v1/presets/{preset_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_preset(preset_id: str) -> None:
    if not manager.db.preset(preset_id):
        raise HTTPException(404, "预设不存在")
    manager.db.execute("DELETE FROM layout_presets WHERE id = ?", (preset_id,))


@app.get("/api/v1/export")
async def export_configuration() -> dict[str, Any]:
    machines = [manager.machine_view(row) for row in manager.db.machines()]
    return {
        "machines": machines,
        "preferences": manager.preferences(),
        "presets": manager.presets(),
        "term_aliases": manager.terminal_aliases(),
        "workspace": manager.workspace_state(),
        "version": app.version,
    }


if STATIC_DIR.exists():
    app.mount("/", StaticFiles(directory=STATIC_DIR, html=True), name="static")


def main() -> None:
    import sys

    import uvicorn

    parser = argparse.ArgumentParser(description="Run the JupyterLab Manager control plane")
    parser.add_argument("--host", default=os.getenv("JLAB_MANAGER_HOST", "127.0.0.1"))
    parser.add_argument("--port", type=int, default=int(os.getenv("JLAB_MANAGER_PORT", "8765")))
    parser.add_argument("--ssl-certfile", default=os.getenv("JLAB_MANAGER_TLS_CERT"), help="TLS certificate chain (PEM)")
    parser.add_argument("--ssl-keyfile", default=os.getenv("JLAB_MANAGER_TLS_KEY"), help="TLS private key (PEM)")
    args = parser.parse_args()
    try:
        access = ManagerAccess(app)
    except ValueError as exc:
        parser.error(str(exc))
    if bool(args.ssl_certfile) != bool(args.ssl_keyfile) or (access.allowed_clients and not args.ssl_certfile):
        parser.error("Direct HTTPS requires both --ssl-certfile and --ssl-keyfile")
    if (args.host != "localhost" and not loopback(args.host)
            and not access.allowed_clients and not access.proxy_secret):
        # The requested single-node setup: plain HTTP on a reachable address,
        # with no JLX login. Origin checks still block cross-site writes.
        app.state.allow_remote = True
        print(f"warning: listening on {args.host} without JLX authentication. Any client that can reach "
              f"port {args.port} can use the credentials of every registered Lab. Prefer a trusted "
              "network, or set JLAB_MANAGER_ALLOWED_CLIENT_IPS with TLS (see README).", file=sys.stderr)
    # Uvicorn includes query strings even in refused WebSocket handshake logs.
    uvicorn.run(app, host=args.host, port=args.port, reload=False, ssl_certfile=args.ssl_certfile,
                ssl_keyfile=args.ssl_keyfile, proxy_headers=False, access_log=False, log_level="warning",
                ws_max_size=32 * 1024 * 1024, ws_ping_interval=25.0, ws_ping_timeout=60.0)
