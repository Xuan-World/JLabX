from __future__ import annotations

import asyncio
import importlib
import inspect
import sqlite3
from typing import Any
from urllib.parse import urlsplit

import httpx
from fastapi import BackgroundTasks, HTTPException
from pydantic import BaseModel, ConfigDict, Field

from .db import make_generation, make_id, now
from .jupyter import JupyterClient
from .urls import InvalidJupyterURL, JupyterURL, normalize_jupyter_url, registered_base


class RegisterInput(BaseModel):
    """The URL-only registration payload with optional workbench context."""

    model_config = ConfigDict(extra="forbid")

    jupyter_url: str = Field(min_length=1, max_length=2048)
    machine_id: str | None = Field(default=None, max_length=128)


# This is replaced by the independently developed hardware.py at import time.
# Keeping the optional import makes registration usable while that module is
# being developed and makes an unavailable hardware probe an ordinary state.
try:
    from .hardware import discover_hardware
except ImportError:  # pragma: no cover - hardware.py is intentionally optional
    discover_hardware = None


_OBSERVATION_STATES = {"pending", "complete", "partial", "unavailable", "unverified"}
_OBSERVATION_FIELDS = ("hostname", "ip", "node_count", "gpu_count")
# GPU visibility is commonly restricted inside a Jupyter kernel. A missing GPU
# result therefore means that no GPU was observed, rather than that the user
# should supply a machine-level override.
_OBSERVATION_IDENTITY_FIELDS = ("hostname", "ip", "node_count")


def _safe_token(token: str | None) -> str | None:
    if token is None:
        return None
    if not token or len(token) > 512 or not token.isascii() or not token.isprintable():
        raise HTTPException(status_code=422, detail="请输入有效的 Jupyter URL")
    return token


def _hub_normalized(value: str, normalized: JupyterURL) -> JupyterURL:
    """Preserve JupyterHub route distinctions around literal ``lab`` names.

    The shared URL helper intentionally handles the common `/lab` suffix. A
    Hub URL has a stronger route marker in `/user/<name>/...`, where the API
    base ends after the user or named-server segment, and a user named `lab`
    must not be mistaken for that suffix.
    """
    parsed = urlsplit(value.strip())
    parts = [part for part in parsed.path.split("/") if part]
    if len(parts) < 3 or parts[0] != "user":
        return normalized
    if parts[2] == "lab" and len(parts) == 3:
        base_parts = parts[:2]
    elif len(parts) >= 4 and parts[3] == "lab":
        base_parts = parts[:3]
    else:
        return normalized
    origin = str(httpx.URL(f"{parsed.scheme}://{parsed.netloc}")).rstrip("/")
    base_url = origin + "/" + "/".join(base_parts) + "/"
    return JupyterURL(normalized.lab_url, base_url, normalized.token)


def _validated_url(value: Any):
    if not isinstance(value, str) or len(value) > 2048:
        raise HTTPException(status_code=422, detail="请输入有效的 Jupyter URL")
    try:
        normalized = _hub_normalized(value, normalize_jupyter_url(value))
    except (InvalidJupyterURL, TypeError, ValueError) as exc:
        raise HTTPException(status_code=422, detail="请输入有效的 Jupyter URL") from exc
    _safe_token(normalized.token)
    try:
        host = httpx.URL(normalized.base_url).host
    except (httpx.InvalidURL, ValueError) as exc:
        raise HTTPException(status_code=422, detail="请输入有效的 Jupyter URL") from exc
    if not host:
        raise HTTPException(status_code=422, detail="请输入有效的 Jupyter URL")
    return normalized, host


def _lab_name(host: str, base_url: str) -> str:
    path = urlsplit(base_url).path.rstrip("/")
    return host if not path else f"{host}{path}"


def _same_secret(left: str | None, right: str | None) -> bool:
    return left == right


def _find_existing_lab(connection: sqlite3.Connection, base_url: str) -> sqlite3.Row | None:
    """Find by canonical API base, including rows from older schemas."""
    rows = connection.execute("SELECT * FROM labs ORDER BY created_at, id").fetchall()
    for row in rows:
        try:
            old_base = registered_base(row["base_url"])
        except (InvalidJupyterURL, TypeError, ValueError):
            continue
        if old_base == base_url:
            return row
    return None


def _machine_for_host(connection: sqlite3.Connection, host: str) -> sqlite3.Row | None:
    rows = connection.execute("SELECT * FROM machines ORDER BY created_at, id").fetchall()
    wanted = host.casefold()
    for row in rows:
        if str(row["host"] or "").casefold() == wanted:
            return row
        # Existing records may have a display alias or a stale host field.
        # Their registered Lab bases remain the authoritative grouping key.
        labs = connection.execute(
            "SELECT base_url FROM labs WHERE machine_id = ?", (row["id"],)
        ).fetchall()
        for lab in labs:
            try:
                if httpx.URL(registered_base(lab["base_url"])).host.casefold() == wanted:
                    return row
            except (httpx.InvalidURL, InvalidJupyterURL, ValueError):
                continue
    return None


def _registration_write(
    manager: Any,
    normalized: Any,
    host: str,
    requested_machine_id: str | None = None,
) -> tuple[str, str]:
    """Atomically upsert a Lab and optionally attach a new Lab to a machine."""
    token = _safe_token(normalized.token)
    base_url = registered_base(normalized.base_url)
    timestamp = now()
    generation = make_generation()
    try:
        with manager.db.transaction() as connection:
            existing = _find_existing_lab(connection, base_url)
            if existing is not None:
                machine_id = existing["machine_id"]
                lab_id = existing["id"]
                # A token in a re-registration is an explicit credential
                # rotation. An omitted token retains the current credential.
                token_ciphertext = existing["token_ciphertext"]
                if token is not None:
                    token_ciphertext = manager.secrets.seal(token)
                connection.execute(
                    "UPDATE labs SET lab_url=?, base_url=?, token_ciphertext=?, probe_generation=?, "
                    "status='unverified', capabilities='{}', jupyter_version=NULL, last_checked=NULL, "
                    "last_error=NULL, updated_at=? WHERE id=?",
                    (normalized.lab_url, base_url, token_ciphertext, generation, timestamp, lab_id),
                )
            else:
                if requested_machine_id is not None:
                    machine = connection.execute(
                        "SELECT * FROM machines WHERE id = ?", (requested_machine_id,)
                    ).fetchone()
                    if machine is None:
                        raise HTTPException(status_code=404, detail="机器不存在")
                else:
                    machine = _machine_for_host(connection, host)
                if machine is None:
                    machine_id = make_id("machine")
                    next_sort = int(connection.execute("SELECT COALESCE(MAX(sort_order), 0) + 1 FROM machines").fetchone()[0])
                    connection.execute(
                        "INSERT INTO machines(id,display_name,host,machine_count,gpu_count,note,sort_order,created_at,updated_at) "
                        "VALUES(?,?,?,?,?,?,?,?,?)",
                        (machine_id, host, host, 1, 0, "", next_sort, timestamp, timestamp),
                    )
                    connection.execute(
                        "INSERT INTO machine_aliases(machine_id, explicit) VALUES(?, 0)", (machine_id,)
                    )
                else:
                    machine_id = machine["id"]
                lab_id = make_id("lab")
                connection.execute(
                    "INSERT INTO labs(id,machine_id,display_name,lab_url,base_url,token_ciphertext,probe_generation,"
                    "status,capabilities,created_at,updated_at) VALUES(?,?,?,?,?,?,?, 'unverified','{}',?,?)",
                    (
                        lab_id, machine_id, _lab_name(host, base_url), normalized.lab_url,
                        base_url, manager.secrets.seal(token), generation, timestamp, timestamp,
                    ),
                )
            connection.execute(
                "INSERT INTO lab_observations(lab_id,state,checked_at,hostname,ip,node_count,gpu_count,probe_generation) "
                "VALUES(?, 'pending', NULL, NULL, NULL, NULL, NULL, ?) "
                "ON CONFLICT(lab_id) DO UPDATE SET state='pending', checked_at=NULL, hostname=NULL, "
                "ip=NULL, node_count=NULL, gpu_count=NULL, probe_generation=excluded.probe_generation",
                (lab_id, generation),
            )
            return machine_id, lab_id
    except sqlite3.Error as exc:
        raise HTTPException(status_code=503, detail="注册暂时不可用") from exc


def _queue(background_tasks: BackgroundTasks | None, manager: Any, lab_id: str) -> None:
    if background_tasks is not None:
        background_tasks.add_task(run_registration_probe, manager, lab_id)
    else:
        asyncio.create_task(run_registration_probe(manager, lab_id))


async def register_url(
    manager: Any,
    jupyter_url: str,
    background_tasks: BackgroundTasks | None = None,
    machine_id: str | None = None,
) -> dict[str, Any]:
    """Register or re-register one URL and queue its observations.

    The write is complete before this function returns. Probe and hardware
    discovery are intentionally queued so a slow or unavailable Lab cannot
    hold the registration response open.
    """
    normalized, host = _validated_url(jupyter_url)
    machine_id, lab_id = _registration_write(manager, normalized, host, machine_id)
    _queue(background_tasks, manager, lab_id)
    machine = manager.db.machine(machine_id)
    if machine is None:
        raise HTTPException(status_code=503, detail="注册结果不可用")
    return {"machine": manager.machine_view(machine), "lab_id": lab_id}


async def reprobe_lab(
    manager: Any,
    lab_id: str,
    background_tasks: BackgroundTasks | None = None,
) -> dict[str, Any]:
    """Queue a fresh probe for the existing Lab and return its pending view."""
    row = manager.db.begin_observation(lab_id)
    if row is None:
        raise HTTPException(status_code=404, detail="JupyterLab 实例不存在")
    # Clear only the snapshot that requested this reprobe. If an endpoint edit
    # wins the race, its newer credentials and probe metadata remain intact.
    manager.db.execute(
        "UPDATE labs SET status='unverified', capabilities='{}', jupyter_version=NULL, "
        "last_checked=NULL, last_error=NULL, updated_at=? "
        "WHERE id=? AND base_url=? AND token_ciphertext IS ?",
        (now(), lab_id, row["base_url"], row["token_ciphertext"]),
    )
    _queue(background_tasks, manager, lab_id)
    current = manager.db.lab(lab_id)
    if current is None:
        raise HTTPException(status_code=404, detail="JupyterLab 实例不存在")
    return manager.lab_view(current)


def _clean_observation(values: Any) -> dict[str, Any] | None:
    if not isinstance(values, dict):
        return None
    cleaned: dict[str, Any] = {}
    for field in _OBSERVATION_FIELDS:
        value = values.get(field)
        if value is None:
            cleaned[field] = None
        elif field in {"node_count", "gpu_count"}:
            if isinstance(value, bool) or not isinstance(value, int) or value < 0:
                return None
            cleaned[field] = value
        elif isinstance(value, str) and value and len(value) <= 255 and value.isprintable():
            cleaned[field] = value
        else:
            return None
    return cleaned


def _observation_state(values: dict[str, Any] | None) -> str:
    if values is None:
        return "unavailable"
    present = [values[field] is not None for field in _OBSERVATION_IDENTITY_FIELDS]
    if all(present):
        return "complete"
    return "partial" if any(present) else "unavailable"


async def run_registration_probe(manager: Any, lab_id: str) -> None:
    """Run a probe and persist only results belonging to its endpoint snapshot."""
    snapshot = manager.db.lab(lab_id)
    if snapshot is None:
        return
    expected_base = snapshot["base_url"]
    expected_token_ciphertext = snapshot["token_ciphertext"]
    expected_generation = snapshot["probe_generation"]
    try:
        await manager.probe_lab(
            lab_id,
            snapshot=(expected_base, expected_token_ciphertext, expected_generation),
        )
        current = manager.db.lab(lab_id)
        if current is None or current["base_url"] != expected_base or not _same_secret(
            current["token_ciphertext"], expected_token_ciphertext
        ) or current["probe_generation"] != expected_generation:
            return
        status = current["status"]
        hardware_probe = discover_hardware
        if hardware_probe is None:
            try:
                hardware_probe = importlib.import_module(".hardware", __package__).discover_hardware
            except (ImportError, AttributeError):
                hardware_probe = None
        if status != "online" or hardware_probe is None:
            manager.db.finish_observation(
                lab_id, expected_base, expected_token_ciphertext, expected_generation,
                "unavailable", now(), None,
            )
            return
        try:
            token = manager.secrets.open(expected_token_ciphertext)
            client = JupyterClient(expected_base, token, manager.transport)
            result = hardware_probe(client)
            if inspect.isawaitable(result):
                result = await result
            values = _clean_observation(result)
        except (Exception,):
            values = None
        manager.db.finish_observation(
            lab_id, expected_base, expected_token_ciphertext, expected_generation,
            _observation_state(values), now(), values,
        )
    except (Exception,):
        # Probe failures are represented in the Lab status and a generic
        # unavailable observation. No upstream exception or token is exposed.
        manager.db.finish_observation(
            lab_id, expected_base, expected_token_ciphertext, expected_generation,
            "unavailable", now(), None,
        )
