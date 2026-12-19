"""Lightweight discovery & transparent proxy to per-machine standalone gpu_idle dashboards."""
from __future__ import annotations

import base64
import ipaddress
import json
import time
from typing import Any, Callable
from urllib.parse import quote, urlsplit

import httpx
from fastapi import HTTPException, Request
from fastapi.responses import JSONResponse, Response, StreamingResponse

from .configure_sync import run_kernel_json
from .jupyter import JupyterClient

_CACHE_TTL_SECONDS = 20.0
_PROBE_TIMEOUT_SECONDS = 1.5
_STATE_TIMEOUT_SECONDS = 3.0
_DEFAULT_GPU_IDLE_PORT = 8787
_ALLOWED_SUBPATHS = frozenset({"", "dashboard.html", "api/state", "api/events", "api/control", "api/directive"})


def _machine_host_ip(machine: dict[str, Any]) -> str | None:
    for lab in machine.get("labs") or []:
        ip = (lab.get("observed") or {}).get("ip")
        if isinstance(ip, str) and ip.strip():
            return ip.strip()
    host = machine.get("host")
    if isinstance(host, str) and host.strip():
        return host.strip()
    for lab in machine.get("labs") or []:
        parsed = urlsplit(lab.get("base_url") or "")
        if parsed.hostname:
            return parsed.hostname
    return None


def _machine_gpu_info(machine: dict[str, Any]) -> tuple[int | None, bool]:
    """Return (observed_gpu_count_or_none, any_observation_pending)."""
    pending = False
    known: int | None = None
    for lab in machine.get("labs") or []:
        obs = lab.get("observed") or {}
        if obs.get("state") in ("pending", "unverified"):
            pending = True
        gc = obs.get("gpu_count")
        if isinstance(gc, int) and not isinstance(gc, bool):
            known = max(known or 0, gc)
    return known, pending


def _online_lab(machine: dict[str, Any]) -> dict[str, Any] | None:
    for lab in machine.get("labs") or []:
        if lab.get("status") == "online":
            return lab
    return None


def _is_valid_gpu_state(payload: Any) -> bool:
    return (
        isinstance(payload, dict)
        and isinstance(payload.get("nodes"), list)
        and isinstance(payload.get("history"), list)
    )


def _normalize_discovered_url(raw_url: str | None, port_hint: Any, fallback_host: str | None) -> str | None:
    candidates: list[str] = []
    if isinstance(raw_url, str) and raw_url.strip():
        candidates.append(raw_url.strip())
    if isinstance(port_hint, int) and 0 < port_hint < 65536 and fallback_host:
        candidates.append(f"http://{fallback_host}:{port_hint}")

    for cand in candidates:
        parts = urlsplit(cand)
        if parts.scheme != "http" or not parts.hostname or parts.username or parts.password:
            continue
        try:
            port = parts.port
        except ValueError:
            continue
        if port is None or not (1 <= port <= 65535):
            continue
        hostname = parts.hostname
        if fallback_host and hostname in {"127.0.0.1", "localhost", "0.0.0.0", "::"}:
            hostname = fallback_host
        # Allow literal private/loopback IPs or the registered machine host only.
        allowed = bool(fallback_host and hostname.lower() == fallback_host.lower())
        if not allowed:
            try:
                addr = ipaddress.ip_address(hostname)
                allowed = addr.is_private or addr.is_loopback
            except ValueError:
                allowed = False
        if not allowed:
            continue
        literal = f"[{hostname}]" if ":" in hostname else hostname
        return f"http://{literal}:{port}"
    return None


def _rewrite_dashboard_html(html_text: str) -> str:
    """Keep existing standalone gpu_idle dashboard HTML working under /gpu-idle/<machine_id>/."""
    return (
        html_text
        .replace('new EventSource("/api/events")', 'new EventSource("api/events")')
        .replace("new EventSource('/api/events')", "new EventSource('api/events')")
        .replace('fetch("/api/control"', 'fetch("api/control"')
        .replace("fetch('/api/control'", "fetch('api/control'")
    )


class GpuIdleProxyService:
    """Discovers existing standalone gpu_idle web servers and proxies their endpoints verbatim."""

    def __init__(self, *, client_factory: Callable[[str], JupyterClient]) -> None:
        self._client_factory = client_factory
        self._cache: dict[str, dict[str, Any]] = {}

    def invalidate(self, machine_id: str | None = None) -> None:
        if machine_id is None:
            self._cache.clear()
        else:
            self._cache.pop(machine_id, None)

    async def _fetch_state(self, base_url: str, *, timeout: float = _STATE_TIMEOUT_SECONDS) -> dict[str, Any] | None:
        try:
            async with httpx.AsyncClient(trust_env=False, timeout=timeout) as http:
                res = await http.get(f"{base_url}/api/state", headers={"Accept": "application/json"})
            if res.status_code != 200:
                return None
            data = res.json()
            return data if _is_valid_gpu_state(data) else None
        except (httpx.HTTPError, ValueError):
            return None

    async def _read_monitor_json_via_contents(self, lab_id: str) -> dict[str, Any] | None:
        try:
            client = self._client_factory(lab_id)
            url = f"{client.base}api/contents/{quote('.tmp/gpu_idle/monitor.json', safe='/')}"
            async with client.http() as http:
                res = await http.get(url, params={"content": "1"})
            if res.status_code != 200:
                return None
            body = res.json()
            raw_content = body.get("content")
            if not isinstance(raw_content, str) or not raw_content:
                return None
            if body.get("format") == "base64":
                raw_content = base64.b64decode(raw_content).decode("utf-8", errors="replace")
            parsed = json.loads(raw_content)
            return parsed if isinstance(parsed, dict) else None
        except (HTTPException, httpx.HTTPError, ValueError):
            return None

    async def _read_monitor_json_via_kernel(self, lab_id: str) -> dict[str, Any] | None:
        script = r"""
import json, os
for base in (os.environ.get("HOME") or "", os.path.expanduser("~"), os.getcwd(), "/root"):
    if not base:
        continue
    p = os.path.join(base, ".tmp", "gpu_idle", "monitor.json")
    if os.path.isfile(p):
        try:
            data = json.loads(open(p, encoding="utf-8").read())
            if isinstance(data, dict):
                print("__JLX_CFG_JSON__:" + json.dumps({"ok": True, "record": data}, ensure_ascii=False))
                raise SystemExit(0)
        except Exception:
            pass
print("__JLX_CFG_JSON__:" + json.dumps({"ok": False}))
"""
        try:
            client = self._client_factory(lab_id)
            res = await run_kernel_json(client, script, timeout=12.0)
            rec = res.get("record") if isinstance(res, dict) and res.get("ok") else None
            return rec if isinstance(rec, dict) else None
        except Exception:
            return None

    async def resolve_summary(self, machine: dict[str, Any], *, force_refresh: bool = False) -> dict[str, Any]:
        machine_id = machine["id"]
        host_ip = _machine_host_ip(machine)
        gpu_count, obs_pending = _machine_gpu_info(machine)
        online_lab = _online_lab(machine)
        now_ts = time.monotonic()

        # Pure CPU machines without GPUs (and no pending probe) directly report "无GPU挂载".
        if gpu_count == 0 and not obs_pending:
            self._cache.pop(machine_id, None)
            return {
                "machine_id": machine_id,
                "display_name": machine["display_name"],
                "has_gpu": False,
                "gpu_count": 0,
                "available": False,
                "reason": "无GPU挂载",
                "dashboard_url": None,
                "direct_url": None,
                "snapshot": None,
            }

        cached = None if force_refresh else self._cache.get(machine_id)
        if cached and cached.get("base_url"):
            state = await self._fetch_state(cached["base_url"], timeout=_STATE_TIMEOUT_SECONDS)
            if state is not None:
                node_gpus = sum(len(n.get("gpus") or []) for n in state.get("nodes") or [])
                return {
                    "machine_id": machine_id,
                    "display_name": machine["display_name"],
                    "has_gpu": True,
                    "gpu_count": gpu_count if gpu_count is not None else node_gpus,
                    "available": True,
                    "reason": None,
                    "dashboard_url": f"/gpu-idle/{machine_id}/",
                    "direct_url": cached["base_url"],
                    "snapshot": state,
                }
            self._cache.pop(machine_id, None)

        if not force_refresh and cached and not cached.get("base_url") and (now_ts - cached["checked_at"] < _CACHE_TTL_SECONDS):
            has_gpu = bool((gpu_count is not None and gpu_count > 0) or obs_pending)
            return {
                "machine_id": machine_id,
                "display_name": machine["display_name"],
                "has_gpu": has_gpu,
                "gpu_count": gpu_count if gpu_count is not None else 0,
                "available": False,
                "reason": "未检测到 GPU idle 服务" if has_gpu else "无GPU挂载",
                "dashboard_url": None,
                "direct_url": None,
                "snapshot": None,
            }

        discovered_url: str | None = None
        state: dict[str, Any] | None = None

        # 1. Fast path: default port 8787 on machine IP.
        if host_ip:
            lit = f"[{host_ip}]" if ":" in host_ip else host_ip
            default_url = f"http://{lit}:{_DEFAULT_GPU_IDLE_PORT}"
            state = await self._fetch_state(default_url, timeout=_PROBE_TIMEOUT_SECONDS)
            if state is not None:
                discovered_url = default_url

        # 2. Fallback: read ~/.tmp/gpu_idle/monitor.json on GPU machines if 8787 wasn't open.
        if discovered_url is None and online_lab and ((gpu_count is not None and gpu_count > 0) or obs_pending):
            rec = await self._read_monitor_json_via_contents(online_lab["id"])
            if rec is None:
                rec = await self._read_monitor_json_via_kernel(online_lab["id"])
            if rec:
                cand_url = _normalize_discovered_url(rec.get("url"), rec.get("port"), host_ip)
                if cand_url:
                    state = await self._fetch_state(cand_url, timeout=_PROBE_TIMEOUT_SECONDS)
                    if state is not None:
                        discovered_url = cand_url

        if discovered_url and state is not None:
            self._cache[machine_id] = {"base_url": discovered_url, "checked_at": now_ts}
            node_gpus = sum(len(n.get("gpus") or []) for n in state.get("nodes") or [])
            return {
                "machine_id": machine_id,
                "display_name": machine["display_name"],
                "has_gpu": True,
                "gpu_count": gpu_count if gpu_count is not None else node_gpus,
                "available": True,
                "reason": None,
                "dashboard_url": f"/gpu-idle/{machine_id}/",
                "direct_url": discovered_url,
                "snapshot": state,
            }

        self._cache[machine_id] = {"base_url": None, "checked_at": now_ts}
        has_gpu = bool((gpu_count is not None and gpu_count > 0) or obs_pending)
        reason = "探测硬件中…" if (gpu_count is None and obs_pending) else ("未检测到 GPU idle 服务" if has_gpu else "无GPU挂载")
        return {
            "machine_id": machine_id,
            "display_name": machine["display_name"],
            "has_gpu": has_gpu,
            "gpu_count": gpu_count if gpu_count is not None else 0,
            "available": False,
            "reason": reason,
            "dashboard_url": None,
            "direct_url": None,
            "snapshot": None,
        }

    async def resolve_base_url(self, machine: dict[str, Any]) -> str:
        cached = self._cache.get(machine["id"])
        if cached and cached.get("base_url"):
            return cached["base_url"]
        summary = await self.resolve_summary(machine, force_refresh=False)
        if not summary.get("available") or not summary.get("direct_url"):
            raise HTTPException(502, summary.get("reason") or "该机器暂未运行 GPU idle 服务")
        return summary["direct_url"]

    async def proxy_request(self, request: Request, machine: dict[str, Any], subpath: str) -> Response:
        clean_path = (subpath or "").lstrip("/")
        if clean_path not in _ALLOWED_SUBPATHS:
            raise HTTPException(404, "Not found")
        base_url = await self.resolve_base_url(machine)
        target_path = "/" if clean_path == "" else f"/{clean_path}"
        query = f"?{request.url.query}" if request.url.query else ""
        target_url = f"{base_url}{target_path}{query}"

        if clean_path == "api/events" and request.method == "GET":
            client = httpx.AsyncClient(trust_env=False, timeout=httpx.Timeout(connect=5.0, read=60.0, write=10.0, pool=5.0))
            try:
                req = client.build_request("GET", target_url, headers={"Accept": "text/event-stream", "Cache-Control": "no-cache"})
                upstream = await client.send(req, stream=True)
            except httpx.HTTPError as exc:
                await client.aclose()
                self.invalidate(machine["id"])
                raise HTTPException(502, f"GPU idle 事件流连接失败: {type(exc).__name__}") from None
            if upstream.status_code != 200:
                await upstream.aclose()
                await client.aclose()
                raise HTTPException(upstream.status_code, "GPU idle 事件流不可用")

            async def event_stream():
                try:
                    async for chunk in upstream.aiter_raw():
                        if await request.is_disconnected():
                            break
                        yield chunk
                finally:
                    await upstream.aclose()
                    await client.aclose()

            return StreamingResponse(
                event_stream(),
                status_code=200,
                media_type="text/event-stream",
                headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
            )

        body = await request.body() if request.method in ("POST", "PUT", "PATCH") else None
        headers: dict[str, str] = {}
        ctype = request.headers.get("content-type")
        if ctype:
            headers["Content-Type"] = ctype
        try:
            async with httpx.AsyncClient(trust_env=False, timeout=_STATE_TIMEOUT_SECONDS) as http:
                res = await http.request(request.method, target_url, content=body, headers=headers)
        except httpx.HTTPError as exc:
            self.invalidate(machine["id"])
            raise HTTPException(502, f"GPU idle 连接失败: {type(exc).__name__}") from None

        if clean_path in ("", "dashboard.html") and res.status_code == 200:
            html_text = _rewrite_dashboard_html(res.text)
            return Response(
                content=html_text.encode("utf-8"),
                status_code=200,
                media_type="text/html; charset=utf-8",
                headers={"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"},
            )

        content_type = res.headers.get("content-type") or "application/json; charset=utf-8"
        if "application/json" in content_type:
            try:
                return JSONResponse(content=res.json(), status_code=res.status_code, headers={"Cache-Control": "no-store"})
            except ValueError:
                pass
        return Response(
            content=res.content,
            status_code=res.status_code,
            media_type=content_type.split(";", 1)[0].strip() or None,
            headers={"Cache-Control": "no-store"},
        )
