from __future__ import annotations

from contextlib import asynccontextmanager
from dataclasses import dataclass
import asyncio
import base64
import json
import os
from pathlib import Path
import re
import signal
import socket
import time
from typing import Any, AsyncIterator
from urllib.parse import quote, urlsplit
import weakref

import httpx
from fastapi import HTTPException
from websockets.asyncio.client import connect

from .urls import contents_path, proxy_path, registered_base, safe_segment


_ISO_TIMESTAMP = re.compile(r"^\d{4}-\d{2}-\d{2}T[0-9:.+-]{6,32}Z?$")
_MAX_FILE_BYTES = 8 * 1024 * 1024
MAX_UPLOAD_CHUNK_BYTES = 6 * 1024 * 1024


def _clean_timestamp(value: Any) -> str | None:
    return value if isinstance(value, str) and _ISO_TIMESTAMP.fullmatch(value) else None


def _extract_workspace_terminals(payload: Any) -> tuple[bool, list[str], str | None]:
    """Extract open terminal names and current active terminal from /lab/api/workspaces."""
    if not isinstance(payload, dict):
        return False, [], None
    workspaces_obj = payload.get("workspaces")
    values = workspaces_obj.get("values") if isinstance(workspaces_obj, dict) else None
    if not isinstance(values, list):
        return False, [], None

    entries: list[tuple[int, str, dict[str, Any]]] = []
    for item in values:
        if not isinstance(item, dict):
            continue
        meta = item.get("metadata")
        ws_id = meta.get("id") if isinstance(meta, dict) else None
        if isinstance(ws_id, str) and ws_id.startswith("desk-"):
            continue
        last_mod = meta.get("last_modified") if isinstance(meta, dict) else ""
        mod_key = last_mod if isinstance(last_mod, str) else ""
        priority = 0 if ws_id == "default" else 1
        data = item.get("data")
        if isinstance(data, dict):
            entries.append((priority, mod_key, data))
    entries.sort(key=lambda item: (item[0], "" if item[0] == 0 else item[1]), reverse=False)
    # Sort non-default workspaces newest-first so we never merge stale auto-* clones
    default_entries = [e for e in entries if e[0] == 0]
    other_entries = sorted((e for e in entries if e[0] != 0), key=lambda item: item[1], reverse=True)
    ordered_entries = default_entries + other_entries

    ordered: list[str] = []
    seen: set[str] = set()
    current_term: str | None = None

    def add_widget(widget_id: Any) -> None:
        if not isinstance(widget_id, str) or not widget_id.startswith("terminal:"):
            return
        name = widget_id.partition(":")[2]
        if safe_segment(name) and name not in seen:
            seen.add(name)
            ordered.append(name)

    def walk_dock(node: Any) -> None:
        if not isinstance(node, dict):
            return
        widgets = node.get("widgets")
        if isinstance(widgets, list):
            for w in widgets:
                add_widget(w)
        children = node.get("children")
        if isinstance(children, list):
            for child in children:
                walk_dock(child)

    for _, _, data in ordered_entries:
        restorer = data.get("layout-restorer:data")
        main = restorer.get("main") if isinstance(restorer, dict) else None
        if isinstance(main, dict):
            if current_term is None:
                cur = main.get("current")
                if isinstance(cur, str) and cur.startswith("terminal:"):
                    cand = cur.partition(":")[2]
                    if safe_segment(cand):
                        current_term = cand
            walk_dock(main.get("dock"))
        for key in data:
            if isinstance(key, str) and key.startswith("terminal:"):
                add_widget(key)
        # Stop at the primary active workspace (default) so abandoned `auto-*` clones don't leak old terminals!
        if ordered:
            break

    return bool(ordered), ordered, current_term


@dataclass
class ProbeResult:
    status: str
    capabilities: dict[str, Any]
    version: str | None = None
    error: str | None = None


class FixedEndpointConnect(connect):
    """websockets follows redirects by default, including during __aenter__."""

    def process_redirect(self, exc: Exception) -> Exception:
        return exc


_POOLED_CLIENTS: "weakref.WeakKeyDictionary[asyncio.AbstractEventLoop, dict[tuple[str, str | None], httpx.AsyncClient]]" = weakref.WeakKeyDictionary()
_POOL_LIMITS = httpx.Limits(max_connections=32, max_keepalive_connections=16, keepalive_expiry=60.0)


class JupyterClient:
    """One registered endpoint and its credential, snapshotted from one database row."""

    def __init__(self, base: str, token: str | None, transport: httpx.AsyncBaseTransport | None = None):
        self.base = registered_base(base)
        if token and (not token.isascii() or not token.isprintable()):
            raise ValueError("Invalid stored token")
        self.token = token
        self.headers = {"Authorization": f"token {token}"} if token else {}
        self.transport = transport

    @asynccontextmanager
    async def http(self, timeout: float = 5.0, limits: httpx.Limits | None = None) -> AsyncIterator[httpx.AsyncClient]:
        if self.transport is not None:
            kwargs: dict[str, Any] = {}
            if limits is not None:
                kwargs["limits"] = limits
            async with httpx.AsyncClient(timeout=timeout, headers=self.headers, follow_redirects=False,
                                         trust_env=False, transport=self.transport, **kwargs) as client:
                yield client
            return
        loop = asyncio.get_running_loop()
        per_loop = _POOLED_CLIENTS.get(loop)
        if per_loop is None:
            per_loop = {}
            _POOLED_CLIENTS[loop] = per_loop
        key = (self.base, self.token)
        pooled = per_loop.get(key)
        if pooled is None or pooled.is_closed:
            if len(per_loop) >= 32:
                old_key, old_client = next(iter(per_loop.items()))
                del per_loop[old_key]
                asyncio.create_task(old_client.aclose())
            pooled = httpx.AsyncClient(timeout=httpx.Timeout(15.0, connect=4.0), headers=self.headers,
                                       follow_redirects=False, trust_env=False, limits=_POOL_LIMITS)
            per_loop[key] = pooled
        yield pooled

    async def _json(self, method: str, resource: str, **kwargs: Any) -> Any:
        try:
            async with self.http() as client:
                response = await client.request(method, self.base + resource, **kwargs)
            if not response.is_success:
                status = response.status_code
                # Don't return an upstream body, Location, cookies, or exception text.
                raise HTTPException(status if status in {400, 401, 403, 404, 409, 429} else 502,
                                    f"Jupyter returned HTTP {status}")
            return response.json()
        except httpx.TimeoutException:
            raise HTTPException(504, "Jupyter request timed out") from None
        except (httpx.HTTPError, ValueError):
            raise HTTPException(502, "Invalid response from Jupyter") from None

    async def terminals(self) -> list[dict[str, str]]:
        rows = await self._json("GET", "api/terminals")
        if not isinstance(rows, list):
            raise HTTPException(502, "Invalid terminal list from Jupyter")
        return [_terminal(row) for row in rows]

    async def workspace_terminals(self) -> dict[str, Any]:
        """Return terminals annotated with which ones are actively open in JupyterLab."""
        async def fetch_workspaces() -> Any:
            try:
                async with self.http() as client:
                    res = await client.get(self.base + "lab/api/workspaces")
                    return res.json() if res.is_success else None
            except (httpx.HTTPError, ValueError):
                return None

        rows, ws_payload = await asyncio.gather(self._json("GET", "api/terminals"), fetch_workspaces())
        if not isinstance(rows, list):
            raise HTTPException(502, "Invalid terminal list from Jupyter")

        has_ws, open_order, current_term = _extract_workspace_terminals(ws_payload)
        open_rank = {name: idx for idx, name in enumerate(open_order)}

        parsed: list[dict[str, Any]] = []
        for row in rows:
            base_item = _terminal(row)
            name = base_item["name"]
            last_activity = _clean_timestamp(row.get("last_activity")) if isinstance(row, dict) else None
            parsed.append({
                "name": name,
                "open_in_lab": name in open_rank,
                "is_current": name == current_term,
                "last_activity": last_activity,
            })

        if has_ws:
            def _natural_name_key(name: str) -> tuple[tuple[int, int | str], ...]:
                parts = re.split(r"(\d+)", str(name))
                return tuple((0, int(p)) if p.isdigit() else (1, p.lower()) for p in parts if p)

            open_items = sorted(
                (item for item in parsed if item["open_in_lab"]),
                key=lambda item: open_rank[item["name"]],
            )
            bg_items = sorted(
                (item for item in parsed if not item["open_in_lab"]),
                key=lambda item: _natural_name_key(item["name"]),
            )
            items = open_items + bg_items
            if not open_items:
                has_ws = False
        else:
            items = parsed

        return {
            "has_workspace": has_ws,
            "current": current_term if any(i["name"] == current_term for i in items) else None,
            "items": items,
        }

    async def create_terminal(self) -> dict[str, str]:
        return _terminal(await self._json("POST", "api/terminals", json={}))

    async def delete_terminal(self, name: str) -> None:
        if not safe_segment(name):
            raise HTTPException(422, "Invalid terminal name")
        try:
            async with self.http() as client:
                response = await client.delete(self.base + "api/terminals/" + quote(name, safe=""))
            if not response.is_success:
                status = response.status_code
                raise HTTPException(status if status in {400, 401, 403, 404, 409, 429} else 502,
                                    f"Jupyter returned HTTP {status}")
        except httpx.TimeoutException:
            raise HTTPException(504, "Jupyter request timed out") from None
        except httpx.HTTPError:
            raise HTTPException(502, "Invalid response from Jupyter") from None

    async def delete_terminals_batch(self, names: list[str]) -> dict[str, Any]:
        for name in names:
            if not safe_segment(name):
                raise HTTPException(422, "Invalid terminal name")
        deleted: list[str] = []
        failed: list[str] = []
        # Jupyter Server / terminado runs ptyprocess.terminate() on Tornado's single event loop,
        # which can block 1-3s per stubborn shell. Keep concurrency gentle (4) with a 30s per-request
        # timeout and 1 automatic retry so large batches never hit ReadTimeout.
        sem = asyncio.Semaphore(4)
        req_timeout = httpx.Timeout(30.0, connect=4.0)
        limits = httpx.Limits(max_connections=8, max_keepalive_connections=8)
        async with self.http(timeout=30.0, limits=limits) as client:
            async def kill_one(name: str) -> None:
                url = self.base + "api/terminals/" + quote(name, safe="")
                async with sem:
                    for attempt in range(2):
                        try:
                            res = await client.delete(url, timeout=req_timeout)
                            if res.is_success or res.status_code == 404:
                                deleted.append(name)
                                return
                            if res.status_code < 500 or attempt == 1:
                                failed.append(name)
                                return
                        except httpx.HTTPError:
                            if attempt == 1:
                                failed.append(name)
                                return
                        await asyncio.sleep(0.3)

            await asyncio.gather(*(kill_one(n) for n in names))
        return {
            "deleted": deleted,
            "failed": failed,
            "deleted_count": len(deleted),
            "failed_count": len(failed),
        }

    async def directory(self, path: str) -> dict[str, Any]:
        row = await self._json("GET", "api/contents/" + _encoded(path), params={"type": "directory", "content": "1"})
        if not isinstance(row, dict) or row.get("type") != "directory":
            raise HTTPException(400, "Requested path is not a directory")
        if row.get("path") != path or not isinstance(row.get("content"), list):
            raise HTTPException(502, "Invalid directory listing from Jupyter")
        entries = [entry for child in row["content"] if (entry := _child(path, child)) is not None]
        return {"path": path, "entries": entries}

    async def create_file(self, path: str, kind: str, ext: str | None) -> dict[str, str]:
        body = {"type": kind}
        if ext is not None:
            body["ext"] = ext
        row = await self._json("POST", "api/contents/" + _encoded(path), json=body)
        child = _child(path, row)
        if child is None or child["type"] != kind:
            raise HTTPException(502, "Invalid created item from Jupyter")
        return child

    async def read_file(self, path: str) -> dict[str, Any]:
        if not path:
            raise HTTPException(400, "A file path is required")
        encoded = _encoded(path)
        try:
            async with self.http(timeout=15.0) as client:
                async with client.stream("GET", self.base + "api/contents/" + encoded, params={"content": "1"}) as response:
                    if not response.is_success:
                        status = response.status_code
                        raise HTTPException(status if status in {400, 401, 403, 404, 409, 429} else 502,
                                            f"Jupyter returned HTTP {status}")
                    raw = bytearray()
                    async for chunk in response.aiter_bytes():
                        if len(raw) + len(chunk) > _MAX_FILE_BYTES:
                            raise HTTPException(413, "文件超过 8 MB 预览限制，请使用原生 JupyterLab 打开")
                        raw.extend(chunk)
                    row = json.loads(raw)
        except HTTPException:
            raise
        except httpx.TimeoutException:
            raise HTTPException(504, "Jupyter request timed out") from None
        except (httpx.HTTPError, ValueError):
            raise HTTPException(502, "Invalid response from Jupyter") from None

        if not isinstance(row, dict) or row.get("type") not in {"file", "notebook"}:
            raise HTTPException(400, "Requested path is not a file or notebook")
        kind = row["type"]
        fmt = row.get("format")
        content = row.get("content")
        binary = False
        if kind == "notebook":
            if not isinstance(content, dict):
                raise HTTPException(502, "Invalid notebook payload from Jupyter")
        elif fmt == "base64" and isinstance(content, str):
            try:
                decoded = base64.b64decode(content, validate=True).decode("utf-8")
                if "\x00" in decoded:
                    binary = True
                    content = ""
                else:
                    content = decoded
            except (ValueError, UnicodeDecodeError):
                binary = True
                content = ""
        elif not isinstance(content, str):
            binary = True
            content = ""

        return {
            "path": path,
            "name": path.split("/")[-1],
            "type": kind,
            "binary": binary,
            "writable": bool(row.get("writable", False)),
            "last_modified": _clean_timestamp(row.get("last_modified")),
            "content": content,
        }

    async def save_file(self, path: str, content: str) -> dict[str, Any]:
        if not path:
            raise HTTPException(400, "A file path is required")
        if len(content.encode("utf-8")) > _MAX_FILE_BYTES:
            raise HTTPException(413, "文件内容超过 8 MB 保存限制")
        row = await self._json(
            "PUT",
            "api/contents/" + _encoded(path),
            json={"type": "file", "format": "text", "content": content},
        )
        if not isinstance(row, dict):
            raise HTTPException(502, "Invalid save response from Jupyter")
        return {
            "path": path,
            "writable": bool(row.get("writable", True)),
            "last_modified": _clean_timestamp(row.get("last_modified")),
        }

    async def upload_file(self, path: str, raw: bytes, chunk: int | None = None) -> dict[str, str]:
        if not path:
            raise HTTPException(400, "A file path is required")
        if chunk is not None and chunk != -1 and chunk < 1:
            raise HTTPException(422, "Invalid upload chunk")
        if len(raw) > MAX_UPLOAD_CHUNK_BYTES:
            raise HTTPException(413, "上传分片超过 6 MB 限制")
        encoded = _encoded(path)
        payload: dict[str, Any] = {
            "type": "file",
            "format": "base64",
            "content": base64.b64encode(raw).decode("ascii"),
        }
        if chunk is not None:
            payload["chunk"] = chunk
        row = await self._json("PUT", "api/contents/" + encoded, json=payload, timeout=30.0)
        parent = path.rpartition("/")[0]
        child = _child(parent, row)
        if child is None or child["type"] not in ("file", "notebook"):
            raise HTTPException(502, "Invalid uploaded item from Jupyter")
        return child

    def terminal_socket(self, name: str) -> FixedEndpointConnect:
        if not safe_segment(name):
            raise ValueError("Invalid terminal name")
        uri = "ws" + self.base[len("http"):] + "terminals/websocket/" + quote(name, safe="")
        return FixedEndpointConnect(uri, additional_headers=self.headers, proxy=None, compression=None,
                                    open_timeout=15, close_timeout=2, ping_interval=25, ping_timeout=60,
                                    max_size=32 * 1024 * 1024)

    def proxy_socket(self, path: str, query: str, subprotocols: list[str]) -> FixedEndpointConnect:
        uri = "ws" + self.base[len("http"):] + proxy_path(path)
        if query:
            uri += "?" + query
        return FixedEndpointConnect(uri, additional_headers=self.headers, subprotocols=subprotocols or None,
                                    proxy=None, compression=None, open_timeout=15, close_timeout=2,
                                    ping_interval=25, ping_timeout=60, max_size=32 * 1024 * 1024)


def _encoded(path: str) -> str:
    try:
        return contents_path(path)
    except ValueError:
        raise HTTPException(422, "Invalid relative Jupyter path") from None


def _terminal(row: Any) -> dict[str, str]:
    if not isinstance(row, dict) or not safe_segment(row.get("name")):
        raise HTTPException(502, "Invalid terminal from Jupyter")
    return {"name": row["name"]}


def _child(parent: str, row: Any) -> dict[str, str] | None:
    if not isinstance(row, dict) or not safe_segment(row.get("name")):
        return None
    name = row["name"]
    path = f"{parent}/{name}" if parent else name
    if row.get("path") != path or row.get("type") not in ("directory", "file", "notebook"):
        return None
    return {"name": name, "path": path, "type": row["type"]}


async def probe(base_url: str, token: str | None, timeout: float = 5.0,
                *, transport: httpx.AsyncBaseTransport | None = None) -> ProbeResult:
    capabilities = dict.fromkeys(("status", "contents", "kernels", "terminals"), False)
    try:
        lab = JupyterClient(base_url, token, transport)
        async with lab.http(timeout) as client:
            response = await client.get(lab.base + "api/status")
            if response.status_code in {401, 403}:
                return ProbeResult("auth_required", capabilities, error="JupyterLab 需要登录或 token")
            response.raise_for_status()
            payload = response.json()
            if not isinstance(payload, dict):
                raise ValueError
            capabilities["status"] = True
            version = payload.get("version")
            if not isinstance(version, str) or (token and token in version):
                version = None
            if version is None:
                api_info = await client.get(lab.base + "api")
                if api_info.status_code == 200:
                    try:
                        info_body = api_info.json()
                    except ValueError:
                        info_body = None
                    candidate = info_body.get("version") if isinstance(info_body, dict) else None
                    if isinstance(candidate, str) and not (token and token in candidate):
                        version = candidate
            for key, resource in [("contents", "contents/"), ("kernels", "kernels"), ("terminals", "terminals")]:
                res = await client.get(lab.base + "api/" + resource,
                                       params={"content": "0"} if key == "contents" else None)
                capabilities[key] = res.status_code == 200
            return ProbeResult("online", capabilities, version=version)
    except httpx.HTTPStatusError as exc:
        return ProbeResult("error", capabilities, error=f"JupyterLab 返回 HTTP {exc.response.status_code}")
    except (httpx.HTTPError, ValueError):
        return ProbeResult("offline", capabilities, error="无法从 JupyterLab 获取状态")


_PROTECTED_ORPHAN_COMMS = frozenset({"tmux", "tmux: server", "systemd", "init"})


def is_local_jupyter_url(base_url: str) -> bool:
    """Return True iff base_url targets a network address bound on this host."""
    try:
        host = (urlsplit(base_url).hostname or "").strip("[]").lower()
    except ValueError:
        return False
    if not host:
        return False
    if host in {"127.0.0.1", "localhost", "::1"}:
        return True
    for family in (socket.AF_INET, socket.AF_INET6):
        try:
            with socket.socket(family, socket.SOCK_DGRAM) as sock:
                sock.bind((host, 0))
                return True
        except OSError:
            continue
    return False


def _read_proc_stat(pid: int) -> tuple[str, str, int] | None:
    try:
        raw = Path(f"/proc/{pid}/stat").read_text(encoding="utf-8", errors="ignore")
    except OSError:
        return None
    rparen = raw.rfind(")")
    lparen = raw.find("(")
    if lparen < 0 or rparen <= lparen:
        return None
    comm = raw[lparen + 1 : rparen]
    rest = raw[rparen + 2 :].split()
    if len(rest) < 2:
        return None
    try:
        return comm, rest[0], int(rest[1])
    except ValueError:
        return None


def _ancestor_pids(pid: int) -> set[int]:
    ancestors: set[int] = {pid}
    cur = pid
    for _ in range(64):
        info = _read_proc_stat(cur)
        if not info:
            break
        ppid = info[2]
        if ppid <= 1 or ppid in ancestors:
            break
        ancestors.add(ppid)
        cur = ppid
    return ancestors


def _find_local_jupyter_pids(port: int) -> list[int]:
    port_hex = f"{port:04X}"
    inodes: set[str] = set()
    for net_path in ("/proc/net/tcp", "/proc/net/tcp6"):
        try:
            lines = Path(net_path).read_text(encoding="utf-8", errors="ignore").splitlines()[1:]
        except OSError:
            continue
        for line in lines:
            parts = line.split()
            if len(parts) < 10:
                continue
            local_addr, state, inode = parts[1], parts[3], parts[9]
            if state == "0A" and local_addr.rsplit(":", 1)[-1].upper() == port_hex and inode != "0":
                inodes.add(inode)
    if not inodes:
        return []
    sock_targets = {f"socket:[{ino}]" for ino in inodes}
    jpids: list[int] = []
    proc_root = Path("/proc")
    try:
        entries = list(proc_root.iterdir())
    except OSError:
        return []
    for entry in entries:
        if not entry.name.isdigit():
            continue
        pid = int(entry.name)
        try:
            cmdline = (entry / "cmdline").read_bytes().decode("utf-8", errors="ignore").lower()
        except OSError:
            continue
        if "jupyter" not in cmdline:
            continue
        try:
            for fd_path in (entry / "fd").iterdir():
                try:
                    if os.readlink(fd_path) in sock_targets:
                        jpids.append(pid)
                        break
                except OSError:
                    continue
        except OSError:
            continue
    return jpids


def _select_orphaned_pty_pids(
    jupyter_pid: int,
    pts_holders: dict[str, list[tuple[int, int, str, str]]],
    protected_pids: set[int],
) -> set[int]:
    """Select orphan holder PIDs on PTYs whose direct Jupyter shell has already exited.

    pts_holders maps '/dev/pts/<N>' -> list of (pid, ppid, state, comm).
    """
    orphan_pids: set[int] = set()
    for holders in pts_holders.values():
        if any(ppid == jupyter_pid and state != "Z" for _, ppid, state, _ in holders):
            continue
        for pid, _ppid, _state, comm in holders:
            if pid <= 1 or pid == jupyter_pid or pid in protected_pids:
                continue
            if comm in _PROTECTED_ORPHAN_COMMS or comm.startswith("tmux:"):
                continue
            orphan_pids.add(pid)
    return orphan_pids


def reap_local_orphaned_jupyter_ptys(base_url: str) -> int:
    """Terminate orphaned processes holding slave PTYs of dead Jupyter terminals on this host.

    When a Jupyter terminal spawns a setuid/PAM child (e.g. `runuser` or `su`) or background
    process that inherits `/dev/pts/N`, Jupyter's `DELETE /api/terminals/<name>` only kills the
    direct shell. Until every slave-PTY holder exits, Linux never sends EOF on `/dev/ptmx`,
    so `terminado` never fires `on_eof` and the terminal stays stuck in `/api/terminals`.
    """
    if os.name != "posix" or not Path("/proc").is_dir():
        return 0
    if not is_local_jupyter_url(base_url):
        return 0
    parsed = urlsplit(base_url)
    port = parsed.port or (443 if parsed.scheme == "https" else 80)
    jpids = _find_local_jupyter_pids(port)
    if not jpids:
        return 0

    protected = _ancestor_pids(os.getpid())
    orphan_pids: set[int] = set()
    proc_root = Path("/proc")

    for jpid in jpids:
        jupyter_pts: set[str] = set()
        try:
            fd_entries = list((proc_root / str(jpid) / "fd").iterdir())
        except OSError:
            continue
        for fd_path in fd_entries:
            try:
                if os.readlink(fd_path) != "/dev/ptmx":
                    continue
                fdinfo = (proc_root / str(jpid) / "fdinfo" / fd_path.name).read_text(encoding="utf-8", errors="ignore")
            except OSError:
                continue
            for line in fdinfo.splitlines():
                if line.startswith("tty-index:"):
                    idx = line.split(":", 1)[1].strip()
                    if idx.isdigit():
                        jupyter_pts.add(f"/dev/pts/{idx}")
                    break
        if not jupyter_pts:
            continue

        pts_holders: dict[str, list[tuple[int, int, str, str]]] = {pts: [] for pts in jupyter_pts}
        try:
            proc_entries = list(proc_root.iterdir())
        except OSError:
            continue
        for entry in proc_entries:
            if not entry.name.isdigit():
                continue
            pid = int(entry.name)
            if pid == jpid:
                continue
            matched_pts: set[str] = set()
            try:
                for fd_path in (entry / "fd").iterdir():
                    try:
                        target = os.readlink(fd_path)
                    except OSError:
                        continue
                    if target in jupyter_pts:
                        matched_pts.add(target)
            except OSError:
                continue
            if not matched_pts:
                continue
            stat = _read_proc_stat(pid)
            if not stat:
                continue
            comm, state, ppid = stat
            for pts in matched_pts:
                pts_holders[pts].append((pid, ppid, state, comm))

        orphan_pids.update(_select_orphaned_pty_pids(jpid, pts_holders, protected))

    if not orphan_pids:
        return 0

    signaled: set[int] = set()
    for pid in orphan_pids:
        try:
            os.kill(pid, signal.SIGTERM)
            signaled.add(pid)
        except OSError:
            continue
    if not signaled:
        return 0

    deadline = time.monotonic() + 0.6
    alive = set(signaled)
    while alive and time.monotonic() < deadline:
        time.sleep(0.08)
        alive = {pid for pid in alive if Path(f"/proc/{pid}").exists()}

    for pid in alive:
        try:
            os.kill(pid, signal.SIGKILL)
        except OSError:
            continue

    return len(signaled)
