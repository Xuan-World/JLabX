"""Multi-machine configure Git-version inspection, BOS tar relay, and remote install orchestration."""
from __future__ import annotations

import asyncio
import json
import os
import re
import secrets
import time
from datetime import datetime, timezone
from typing import Any, Callable
from uuid import uuid4

from .hardware import _CLEANUP_TIMEOUT, _SAFE_ID, _create, _model, _python_spec
from .jupyter import FixedEndpointConnect, JupyterClient

DEFAULT_BOS_URI = os.getenv("JLAB_MANAGER_CONFIGURE_BOS_URI", "").strip()


def _configured_bos_uri() -> str:
    return (os.getenv("JLAB_MANAGER_CONFIGURE_BOS_URI") or DEFAULT_BOS_URI or "").strip()
_MARKER = "__JLX_CFG_JSON__:"
_INSPECT_TIMEOUT = 25.0
_UPLOAD_TIMEOUT = 360.0
_INSTALL_TIMEOUT = 420.0
_HANDSHAKE_STEP_TIMEOUT = 3.0
_HANDSHAKE_RETRIES_PER_KERNEL = 2
_HANDSHAKE_KERNEL_ATTEMPTS = 3
_MAX_JOBS = 20


class _KernelHandshakeTimeout(Exception):
    """Raised when a freshly spawned kernel stops replying during kernel_info."""

_SENSITIVE_LINE_RE = re.compile(
    r"(?i)(proxy|token|secret|password|passwd|ak=|sk=|access[_-]?key|secret[_-]?key|authorization|bearer)"
)

_GIT_HELPER_PY = r"""
import hashlib, json, os, shutil, socket, subprocess, time

EXCLUDE_LINES = [
    "# jlx-configure-sync: keep local .git lightweight while tar packs everything",
    "miniconda/",
    "nvm/",
    "hadoop/",
    "java8/",
    "*.tar",
    "*.tgz",
    "*.zip",
    "__pycache__/",
    ".venv/",
    "venv/",
    "node_modules/",
    "bos/bos_config_path/bucket_endpoint_cache",
    "bos/bos_config_path/multiupload_infos/",
]

RUNTIME_CACHE_EXACT = {
    "bos/bos_config_path/bucket_endpoint_cache",
}
RUNTIME_CACHE_PREFIXES = (
    "bos/bos_config_path/multiupload_infos/",
)

def is_runtime_cache_path(rel):
    norm = (rel or "").strip().lstrip("./")
    return norm in RUNTIME_CACHE_EXACT or any(norm.startswith(p) for p in RUNTIME_CACHE_PREFIXES)

def find_work_home():
    candidates = []
    for raw in (
        os.environ.get("HOME") or "",
        os.path.expanduser("~"),
        os.getcwd(),
    ):
        for p in (raw, os.path.realpath(raw) if raw else ""):
            if p and p not in candidates and os.path.isdir(p):
                candidates.append(p)
    for p in candidates:
        if os.path.isfile(os.path.join(p, "configure", "install_env.sh")):
            return p.rstrip("/") or "/"
    for p in candidates:
        if os.path.isdir(os.path.join(p, "configure")):
            return p.rstrip("/") or "/"
    for p in candidates:
        if p != "/root":
            return p.rstrip("/") or "/"
    return (os.environ.get("HOME") or os.path.expanduser("~") or "/root").rstrip("/") or "/"

def run_git(cfg_dir, *args):
    return subprocess.run(
        ["git", "-c", "safe.directory=*", "-C", cfg_dir, *args],
        capture_output=True,
        text=True,
    )

def ensure_local_excludes(cfg_dir):
    info_dir = os.path.join(cfg_dir, ".git", "info")
    os.makedirs(info_dir, exist_ok=True)
    excl = os.path.join(info_dir, "exclude")
    existing = ""
    try:
        with open(excl, "r", encoding="utf-8") as f:
            existing = f.read()
    except OSError:
        existing = ""
    existing_lines = set(existing.splitlines())
    missing = [line for line in EXCLUDE_LINES if line not in existing_lines]
    if missing:
        prefix = "" if (not existing or existing.endswith("\n")) else "\n"
        with open(excl, "a", encoding="utf-8") as f:
            f.write(prefix + "\n".join(missing) + "\n")

def file_md5(path):
    h = hashlib.md5()
    with open(path, "rb") as f:
        while True:
            chunk = f.read(4 * 1024 * 1024)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()

def collect_gitignore_tar_excludes(cfg_dir):
    gitignore = os.path.join(cfg_dir, ".gitignore")
    if not (os.path.isdir(cfg_dir) and os.path.isfile(gitignore) and os.path.isdir(os.path.join(cfg_dir, ".git"))):
        return []
    res = run_git(cfg_dir, "ls-files", "-z", "--others", "-i", "--exclude-from=" + gitignore, "--directory")
    if res.returncode != 0:
        return []
    out = []
    seen = set()
    for raw in (res.stdout or "").split("\0"):
        rel = raw.strip().strip("/")
        if not rel or "\n" in rel or "\r" in rel:
            continue
        entry = "configure/" + rel
        if entry not in seen:
            seen.add(entry)
            out.append(entry)
    return out

def run_tar_with_excludes(base_args, excludes, home):
    if not excludes:
        return subprocess.run(["tar", *base_args], capture_output=True, text=True)
    excl_path = os.path.join(home, ".configure_tar_excludes." + str(os.getpid()))
    try:
        with open(excl_path, "w", encoding="utf-8") as f:
            f.write("\n".join(excludes) + "\n")
        return subprocess.run(["tar", "--no-wildcards", "-X", excl_path, *base_args], capture_output=True, text=True)
    finally:
        try:
            os.remove(excl_path)
        except OSError:
            pass

def parse_porcelain(raw):
    files = []
    for line in (raw or "").splitlines():
        if len(line) < 4:
            continue
        rel = line[3:].strip()
        if " -> " in rel:
            rel = rel.split(" -> ", 1)[1].strip()
        if rel.startswith('"') and rel.endswith('"') and len(rel) >= 2:
            rel = rel[1:-1]
        if rel and not is_runtime_cache_path(rel):
            files.append(rel)
    return files

def inspect_now():
    home = find_work_home()
    cfg_dir = os.path.join(home, "configure")
    dir_exists = os.path.isdir(cfg_dir)
    has_install = os.path.isfile(os.path.join(cfg_dir, "install_env.sh"))
    has_git = os.path.isdir(os.path.join(cfg_dir, ".git"))
    git_commit = None
    git_short = None
    commit_time = None
    commit_subject = ""
    dirty = False
    dirty_files = []
    dirty_mtime = None

    if dir_exists and has_git:
        rev = run_git(cfg_dir, "rev-parse", "HEAD")
        if rev.returncode == 0:
            git_commit = rev.stdout.strip()
            git_short = git_commit[:7] if git_commit else None
            meta = run_git(cfg_dir, "show", "-s", "--format=%ct\n%s", "HEAD")
            if meta.returncode == 0:
                lines = meta.stdout.splitlines()
                if lines and lines[0].strip().isdigit():
                    commit_time = int(lines[0].strip())
                if len(lines) >= 2:
                    commit_subject = lines[1].strip()[:120]
        st = run_git(cfg_dir, "status", "--porcelain")
        if st.returncode == 0:
            all_dirty = parse_porcelain(st.stdout)
            dirty_files = all_dirty[:12]
            dirty = len(all_dirty) > 0
            max_mt = 0.0
            for rel in all_dirty[:40]:
                fp = os.path.join(cfg_dir, rel)
                try:
                    mt = os.stat(fp).st_mtime
                    if mt > max_mt:
                        max_mt = mt
                except OSError:
                    pass
            if max_mt > 0:
                dirty_mtime = max_mt

    return {
        "ok": True,
        "home": home,
        "dir_exists": dir_exists,
        "has_install_script": has_install,
        "has_git": has_git,
        "git_commit": git_commit,
        "git_short": git_short,
        "commit_time": commit_time,
        "commit_subject": commit_subject,
        "dirty": dirty,
        "dirty_files": dirty_files,
        "dirty_mtime": dirty_mtime,
    }
"""

_INSPECT_SCRIPT = _GIT_HELPER_PY + """
print("__JLX_CFG_JSON__:" + json.dumps(inspect_now(), ensure_ascii=False))
"""


def _build_prepare_upload_script(bos_uri: str) -> str:
    params = json.dumps({"bos_uri": bos_uri})
    return _GIT_HELPER_PY + f"""
PARAMS = json.loads({params!r})
home = find_work_home()
cfg_dir = os.path.join(home, "configure")
tar_path = os.path.join(home, "configure.tar")
bos_uri = PARAMS["bos_uri"]
committed = False
try:
    if not os.path.isdir(cfg_dir):
        raise RuntimeError("configure directory not found in " + home)
    if not os.path.isdir(os.path.join(cfg_dir, ".git")):
        init_res = run_git(cfg_dir, "init")
        if init_res.returncode != 0:
            raise RuntimeError("git init failed: " + (init_res.stderr or init_res.stdout or "")[-200:])
    ensure_local_excludes(cfg_dir)
    run_git(cfg_dir, "config", "user.name", "jlx-sync")
    run_git(cfg_dir, "config", "user.email", "jlx-sync@local")

    has_head = run_git(cfg_dir, "rev-parse", "--verify", "HEAD").returncode == 0
    st = run_git(cfg_dir, "status", "--porcelain")
    meaningful_dirty = parse_porcelain(st.stdout) if st.returncode == 0 else []
    if (not has_head) or bool(meaningful_dirty):
        add_res = run_git(cfg_dir, "add", "-A")
        if add_res.returncode != 0:
            raise RuntimeError("git add failed: " + (add_res.stderr or add_res.stdout or "")[-200:])
        run_git(
            cfg_dir,
            "rm",
            "--cached",
            "--ignore-unmatch",
            "-r",
            "bos/bos_config_path/bucket_endpoint_cache",
            "bos/bos_config_path/multiupload_infos",
        )
        host_label = socket.gethostname() or "host"
        msg = "sync from " + host_label + " " + time.strftime("%Y-%m-%d %H:%M:%S")
        cm_res = run_git(cfg_dir, "commit", "--allow-empty", "-m", msg)
        if cm_res.returncode != 0:
            raise RuntimeError("git commit failed: " + (cm_res.stderr or cm_res.stdout or "")[-200:])
        committed = True

    tmp_tar = tar_path + ".tmp." + str(os.getpid())
    pack_excludes = collect_gitignore_tar_excludes(cfg_dir)
    pack = run_tar_with_excludes(["-cf", tmp_tar, "-C", home, "configure"], pack_excludes, home)
    if pack.returncode != 0:
        try:
            os.remove(tmp_tar)
        except OSError:
            pass
        raise RuntimeError("tar pack failed: " + (pack.stderr or pack.stdout or "")[-240:])
    os.replace(tmp_tar, tar_path)

    tar_md5 = file_md5(tar_path)
    bos_cmd = (
        'source "$1/env.sh" >/dev/null 2>&1 || true; '
        'shopt -s expand_aliases; '
        'unproxy >/dev/null 2>&1 || true; '
        'bos cp --yes --disable-bar --concurrency 512 "$2" "$3"'
    )
    up = subprocess.run(["bash", "-c", bos_cmd, "_", home, tar_path, bos_uri], capture_output=True, text=True)
    if up.returncode != 0:
        raise RuntimeError("bos upload failed: " + (up.stderr or up.stdout or "")[-260:])

    after = inspect_now()
    after["committed"] = committed
    after["tar_md5"] = tar_md5
    print("__JLX_CFG_JSON__:" + json.dumps(after, ensure_ascii=False))
except Exception as exc:
    print("__JLX_CFG_JSON__:" + json.dumps({{"ok": False, "error": str(exc)[-320:]}}, ensure_ascii=False))
"""


def _build_pull_install_script(bos_uri: str, expected_tar_md5: str, backup_dirty: bool) -> str:
    params = json.dumps({
        "bos_uri": bos_uri,
        "expected_tar_md5": expected_tar_md5 or "",
        "backup_dirty": bool(backup_dirty),
    })
    return _GIT_HELPER_PY + f"""
PARAMS = json.loads({params!r})
home = find_work_home()
cfg_dir = os.path.join(home, "configure")
tar_path = os.path.join(home, "configure.tar")
bos_uri = PARAMS["bos_uri"]
expected_md5 = PARAMS["expected_tar_md5"]
backup_path = None
try:
    if PARAMS["backup_dirty"]:
        before = inspect_now()
        dirty_files = before.get("dirty_files") or []
        if dirty_files and os.path.isdir(cfg_dir):
            ts = time.strftime("%Y%m%d_%H%M%S")
            backup_path = os.path.join(home, ".tmp", "configure_backup_" + ts)
            for rel in dirty_files:
                src = os.path.join(cfg_dir, rel)
                if os.path.isfile(src):
                    dst = os.path.join(backup_path, rel)
                    os.makedirs(os.path.dirname(dst), exist_ok=True)
                    shutil.copy2(src, dst)

    tmp_tar = tar_path + ".dl." + str(os.getpid())
    bos_cmd = (
        'source "$1/env.sh" >/dev/null 2>&1 || true; '
        'shopt -s expand_aliases; '
        'unproxy >/dev/null 2>&1 || true; '
        'bos cp --yes --disable-bar --concurrency 512 "$2" "$3"'
    )
    dl = subprocess.run(["bash", "-c", bos_cmd, "_", home, bos_uri, tmp_tar], capture_output=True, text=True)
    if dl.returncode != 0 or not os.path.isfile(tmp_tar):
        try:
            os.remove(tmp_tar)
        except OSError:
            pass
        raise RuntimeError("bos download failed: " + (dl.stderr or dl.stdout or "")[-260:])

    dl_md5 = file_md5(tmp_tar)
    if expected_md5 and dl_md5 != expected_md5:
        try:
            os.remove(tmp_tar)
        except OSError:
            pass
        raise RuntimeError("downloaded tar md5 mismatch")

    os.replace(tmp_tar, tar_path)

    extract_excludes = collect_gitignore_tar_excludes(cfg_dir)
    ext = run_tar_with_excludes(["-xf", tar_path, "-C", home], extract_excludes, home)
    if ext.returncode != 0:
        raise RuntimeError("tar extract failed: " + (ext.stderr or ext.stdout or "")[-260:])

    install_sh = os.path.join(cfg_dir, "install_env.sh")
    if not os.path.isfile(install_sh):
        raise RuntimeError("install_env.sh missing after extract")

    inst = subprocess.run(["bash", install_sh, home, "all"], capture_output=True, text=True, cwd=cfg_dir)
    if inst.returncode != 0:
        tail = (inst.stderr or inst.stdout or "")[-300:]
        raise RuntimeError("install_env.sh failed (rc=" + str(inst.returncode) + "): " + tail)

    after = inspect_now()
    after["backup_path"] = backup_path
    print("__JLX_CFG_JSON__:" + json.dumps(after, ensure_ascii=False))
except Exception as exc:
    print("__JLX_CFG_JSON__:" + json.dumps({{"ok": False, "error": str(exc)[-320:], "backup_path": backup_path}}, ensure_ascii=False))
"""


def _sanitize_error(msg: str) -> str:
    lines = [line.strip() for line in str(msg or "").splitlines() if line.strip()]
    safe = [line for line in lines if not _SENSITIVE_LINE_RE.search(line)]
    text = " | ".join(safe[-3:]) if safe else "远端执行失败"
    return text[:260]


async def _kernel_exchange(ws, session: str, request: str, content: dict, max_output: int = 524288) -> tuple[dict, str]:
    msg_id = uuid4().hex
    header = {
        "msg_id": msg_id,
        "msg_type": request + "_request",
        "session": session,
        "username": "jlab-manager",
        "version": "5.3",
        "date": datetime.now(timezone.utc).isoformat(),
    }
    await ws.send(json.dumps({
        "channel": "shell",
        "header": header,
        "parent_header": {},
        "metadata": {},
        "content": content,
        "buffers": [],
    }))
    reply: dict | None = None
    idle = False
    output = ""
    while True:
        raw = await ws.recv()
        if not isinstance(raw, str):
            continue
        msg = json.loads(raw)
        if msg.get("parent_header", {}).get("msg_id") != msg_id:
            continue
        channel = msg.get("channel")
        kind = msg.get("header", {}).get("msg_type")
        body = msg.get("content") or {}
        if channel == "shell" and kind == request + "_reply":
            if body.get("status", "ok") != "ok":
                ename = body.get("ename") or "KernelError"
                evalue = body.get("evalue") or ""
                raise RuntimeError(_sanitize_error(f"{ename}: {evalue}"))
            reply = body
        elif channel == "iopub" and kind == "status" and body.get("execution_state") == "idle":
            idle = True
        elif channel == "iopub" and kind == "stream" and body.get("name") == "stdout" and request == "execute":
            text = body.get("text")
            if isinstance(text, str):
                output = (output + text)[-max_output:]
        if idle and reply is not None:
            return reply, output


async def run_kernel_json(client: JupyterClient, code: str, timeout: float = _INSPECT_TIMEOUT) -> dict[str, Any]:
    """Run a self-contained Python snippet on a short-lived owned Jupyter kernel and parse marked JSON."""
    creation: asyncio.Task[str] | None = None

    async def delete_kernel_task(task: asyncio.Task[str] | None) -> None:
        if task is None:
            return
        try:
            kernel_id = await asyncio.shield(task)
        except BaseException:
            return
        finally:
            if not task.done():
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)
        if not isinstance(kernel_id, str) or not _SAFE_ID.fullmatch(kernel_id):
            return
        async with client.http() as http, http.stream("DELETE", client.base + "api/kernels/" + kernel_id):
            pass

    async def execute() -> dict[str, Any]:
        nonlocal creation
        specs = await _model(client, "GET", "api/kernelspecs", 200, 262144)
        spec_name = _python_spec(specs)
        if spec_name is None:
            raise RuntimeError("远端 JupyterLab 无可用 Python Kernel")

        for attempt in range(_HANDSHAKE_KERNEL_ATTEMPTS):
            creation = asyncio.create_task(_create(client, spec_name))
            kernel_id = await asyncio.shield(creation)
            session = uuid4().hex
            uri = "ws" + client.base[len("http"):] + f"api/kernels/{kernel_id}/channels?session_id={session}"
            try:
                async with FixedEndpointConnect(
                    uri,
                    additional_headers=client.headers,
                    proxy=None,
                    open_timeout=8,
                    close_timeout=2,
                    max_size=1048576,
                    max_queue=64,
                ) as ws:
                    info: dict | None = None
                    for _ in range(_HANDSHAKE_RETRIES_PER_KERNEL):
                        try:
                            info, _ = await asyncio.wait_for(
                                _kernel_exchange(ws, session, "kernel_info", {}),
                                _HANDSHAKE_STEP_TIMEOUT,
                            )
                            break
                        except asyncio.TimeoutError:
                            continue
                    if info is None:
                        raise _KernelHandshakeTimeout()
                    language_info = info.get("language_info")
                    if not isinstance(language_info, dict) or str(language_info.get("name", "")).lower() != "python":
                        raise RuntimeError("远端 Kernel 非 Python 环境")
                    _, output = await _kernel_exchange(
                        ws,
                        session,
                        "execute",
                        {
                            "code": code,
                            "silent": False,
                            "store_history": False,
                            "user_expressions": {},
                            "allow_stdin": False,
                            "stop_on_error": True,
                        },
                    )
                    for line in reversed(output.splitlines()):
                        if line.startswith(_MARKER):
                            data = json.loads(line[len(_MARKER):])
                            if isinstance(data, dict):
                                return data
                    raise RuntimeError("远端执行未返回有效状态")
            except _KernelHandshakeTimeout:
                stale = creation
                creation = None
                try:
                    await asyncio.wait_for(delete_kernel_task(stale), timeout=_CLEANUP_TIMEOUT)
                except Exception:
                    pass
                if attempt + 1 >= _HANDSHAKE_KERNEL_ATTEMPTS:
                    raise RuntimeError("远端 Kernel 握手超时") from None
                continue
        raise RuntimeError("远端 Kernel 握手超时")

    try:
        return await asyncio.wait_for(execute(), timeout=timeout)
    except asyncio.TimeoutError:
        raise RuntimeError(f"远端执行超时（>{int(timeout)}s）") from None
    finally:
        try:
            await asyncio.wait_for(delete_kernel_task(creation), timeout=_CLEANUP_TIMEOUT)
        except Exception:
            pass


async def inspect_lab_configure(client: JupyterClient) -> dict[str, Any]:
    data = await run_kernel_json(client, _INSPECT_SCRIPT, timeout=_INSPECT_TIMEOUT)
    if not data.get("ok"):
        raise RuntimeError(_sanitize_error(data.get("error") or "探测失败"))
    return {
        "home": str(data.get("home") or ""),
        "dir_exists": bool(data.get("dir_exists")),
        "has_install_script": bool(data.get("has_install_script")),
        "has_git": bool(data.get("has_git")),
        "git_commit": str(data["git_commit"]) if data.get("git_commit") else None,
        "git_short": str(data["git_short"]) if data.get("git_short") else None,
        "commit_time": int(data["commit_time"]) if data.get("commit_time") is not None else None,
        "commit_subject": str(data.get("commit_subject") or ""),
        "dirty": bool(data.get("dirty")),
        "dirty_files": [str(f) for f in (data.get("dirty_files") or [])[:12]],
        "dirty_mtime": float(data["dirty_mtime"]) if data.get("dirty_mtime") is not None else None,
    }


def compute_configure_summary(raw_items: list[dict[str, Any]]) -> dict[str, Any]:
    """Compare local git HEAD commit + timestamp + dirty state across machines."""
    latest_commit: str | None = None
    latest_short: str | None = None
    latest_commit_time = -1

    for item in raw_items:
        if item.get("reachable") and item.get("git_commit"):
            ct = int(item.get("commit_time") or 0)
            if ct > latest_commit_time:
                latest_commit_time = ct
                latest_commit = item["git_commit"]
                latest_short = item.get("git_short") or latest_commit[:7]

    best_dirty_id: str | None = None
    best_dirty_mtime = -1.0
    best_latest_id: str | None = None
    best_latest_time = -1
    first_uninit_id: str | None = None

    enriched: list[dict[str, Any]] = []
    for raw in raw_items:
        item = dict(raw)
        if not item.get("reachable"):
            item["state"] = "offline" if item.get("offline") else "error"
            item["behind"] = False
        elif not item.get("dir_exists"):
            item["state"] = "missing"
            item["behind"] = bool(latest_commit)
        elif not item.get("has_git") or not item.get("git_commit"):
            item["state"] = "uninitialized"
            item["behind"] = bool(latest_commit)
            if first_uninit_id is None and item.get("has_install_script"):
                first_uninit_id = item["machine_id"]
        else:
            commit = item.get("git_commit")
            dirty = bool(item.get("dirty"))
            same_as_latest = bool(latest_commit and commit == latest_commit)
            item["behind"] = bool(latest_commit and not same_as_latest)
            if dirty:
                item["state"] = "dirty"
                dmt = float(item.get("dirty_mtime") or item.get("commit_time") or 0.0)
                if dmt > best_dirty_mtime:
                    best_dirty_mtime = dmt
                    best_dirty_id = item["machine_id"]
            elif same_as_latest:
                item["state"] = "latest"
                ct = int(item.get("commit_time") or 0)
                if ct > best_latest_time:
                    best_latest_time = ct
                    best_latest_id = item["machine_id"]
            else:
                item["state"] = "old"
        enriched.append(item)

    if best_dirty_id and best_dirty_mtime > max(0, latest_commit_time):
        recommended_source_id = best_dirty_id
    else:
        recommended_source_id = best_latest_id or best_dirty_id or first_uninit_id

    for item in enriched:
        item["recommended_source"] = bool(recommended_source_id and item["machine_id"] == recommended_source_id)

    return {
        "bos_uri": _configured_bos_uri(),
        "latest_commit": latest_commit,
        "latest_short": latest_short,
        "latest_commit_time": latest_commit_time if latest_commit_time >= 0 else None,
        "recommended_source_id": recommended_source_id,
        "checked_at": time.time(),
        "machines": enriched,
    }


class ConfigureSyncService:
    """Coordinates git-based configure inspection cache and async P2P/broadcast sync jobs."""

    def __init__(self) -> None:
        self._cache: dict[str, dict[str, Any]] = {}
        self._jobs: dict[str, dict[str, Any]] = {}
        self._job_order: list[str] = []
        self._tasks: set[asyncio.Task[None]] = set()

    def _select_online_lab(self, machine_view: dict[str, Any]) -> dict[str, Any] | None:
        labs = machine_view.get("labs") or []
        for lab in labs:
            if lab.get("status") == "online":
                return lab
        return labs[0] if labs else None

    async def inspect_all(
        self,
        machines: list[dict[str, Any]],
        client_factory: Callable[[str], JupyterClient],
        *,
        force_refresh: bool = False,
    ) -> dict[str, Any]:
        need_probe: list[tuple[dict[str, Any], dict[str, Any]]] = []
        base_records: dict[str, dict[str, Any]] = {}

        for m in machines:
            mid = m["id"]
            lab = self._select_online_lab(m)
            online = bool(lab and lab.get("status") == "online")
            cached = self._cache.get(mid)
            if not online:
                rec = {
                    "machine_id": mid,
                    "display_name": m["display_name"],
                    "lab_id": lab["id"] if lab else None,
                    "reachable": False,
                    "offline": True,
                    "error": "机器离线",
                    "home": "",
                    "dir_exists": False,
                    "has_install_script": False,
                    "has_git": False,
                    "git_commit": None,
                    "git_short": None,
                    "commit_time": None,
                    "commit_subject": "",
                    "dirty": False,
                    "dirty_files": [],
                    "dirty_mtime": None,
                }
                base_records[mid] = rec
            elif not force_refresh and cached and cached.get("lab_id") == lab["id"] and cached.get("reachable"):
                rec = dict(cached)
                rec["display_name"] = m["display_name"]
                base_records[mid] = rec
            else:
                need_probe.append((m, lab))

        if need_probe:
            async def probe_one(m: dict[str, Any], lab: dict[str, Any]) -> tuple[str, dict[str, Any]]:
                mid = m["id"]
                try:
                    client = client_factory(lab["id"])
                    info = await inspect_lab_configure(client)
                    rec = {
                        "machine_id": mid,
                        "display_name": m["display_name"],
                        "lab_id": lab["id"],
                        "reachable": True,
                        "offline": False,
                        "error": None,
                        **info,
                    }
                except Exception as exc:
                    rec = {
                        "machine_id": mid,
                        "display_name": m["display_name"],
                        "lab_id": lab["id"],
                        "reachable": False,
                        "offline": False,
                        "error": _sanitize_error(str(exc)),
                        "home": "",
                        "dir_exists": False,
                        "has_install_script": False,
                        "has_git": False,
                        "git_commit": None,
                        "git_short": None,
                        "commit_time": None,
                        "commit_subject": "",
                        "dirty": False,
                        "dirty_files": [],
                        "dirty_mtime": None,
                    }
                self._cache[mid] = rec
                return mid, rec

            results = await asyncio.gather(*(probe_one(m, lab) for m, lab in need_probe))
            for mid, rec in results:
                base_records[mid] = rec

        ordered = [base_records[m["id"]] for m in machines if m["id"] in base_records]
        return compute_configure_summary(ordered)

    def get_job(self, job_id: str) -> dict[str, Any] | None:
        job = self._jobs.get(job_id)
        return json.loads(json.dumps(job)) if job else None

    def latest_active_job(self) -> dict[str, Any] | None:
        for jid in reversed(self._job_order):
            job = self._jobs.get(jid)
            if job and job.get("phase") not in ("done", "failed"):
                return json.loads(json.dumps(job))
        return None

    def recent_jobs(self, limit: int = 10) -> list[dict[str, Any]]:
        out: list[dict[str, Any]] = []
        for jid in reversed(self._job_order):
            job = self._jobs.get(jid)
            if job:
                out.append(json.loads(json.dumps(job)))
                if len(out) >= limit:
                    break
        return out

    async def start_sync(
        self,
        *,
        machines: list[dict[str, Any]],
        client_factory: Callable[[str], JupyterClient],
        source_machine_id: str,
        target_machine_ids: list[str],
        mode: str,
        conflict_policy: str = "ask",
    ) -> dict[str, Any]:
        by_id = {m["id"]: m for m in machines}
        if source_machine_id not in by_id:
            raise ValueError("源机器不存在")
        src_m = by_id[source_machine_id]
        src_lab = self._select_online_lab(src_m)
        if not src_lab or src_lab.get("status") != "online":
            raise ValueError("源机器当前离线，无法发送")

        cleaned_targets: list[str] = []
        for tid in target_machine_ids:
            if tid == source_machine_id or tid not in by_id or tid in cleaned_targets:
                continue
            cleaned_targets.append(tid)
        if not cleaned_targets and mode != "broadcast":
            raise ValueError("没有可同步的目标机器")

        involved = [src_m] + [by_id[tid] for tid in cleaned_targets]
        snapshot = await self.inspect_all(involved, client_factory, force_refresh=True)
        snap_by_id = {item["machine_id"]: item for item in snapshot["machines"]}
        src_info = snap_by_id.get(source_machine_id) or {}
        if not src_info.get("reachable"):
            raise ValueError(f"源机器探测失败：{src_info.get('error') or '不可达'}")
        if not src_info.get("dir_exists"):
            raise ValueError("源机器不存在 ~/configure 目录")

        src_time = int(src_info.get("commit_time") or 0)
        conflicts: list[dict[str, Any]] = []
        for tid in cleaned_targets:
            tinfo = snap_by_id.get(tid) or {}
            if not tinfo.get("reachable"):
                continue
            target_newer_commit = bool(
                tinfo.get("git_commit")
                and src_info.get("git_commit")
                and tinfo["git_commit"] != src_info["git_commit"]
                and int(tinfo.get("commit_time") or 0) > src_time
                and not src_info.get("dirty")
            )
            if tinfo.get("dirty") or target_newer_commit:
                conflicts.append({
                    "machine_id": tid,
                    "display_name": by_id[tid]["display_name"],
                    "dirty_files": tinfo.get("dirty_files") or [],
                    "reason": "目标机有未提交改动" if tinfo.get("dirty") else f"目标机版本 ({tinfo.get('git_short')}) 更新于源机",
                })

        if conflicts and conflict_policy == "ask":
            return {
                "status": "conflict",
                "source_dirty": bool(src_info.get("dirty")),
                "source_dirty_files": src_info.get("dirty_files") or [],
                "conflicts": conflicts,
            }

        conflict_ids = {c["machine_id"] for c in conflicts}
        job_id = "cfg_" + secrets.token_hex(6)
        now_ts = time.time()
        targets_state: dict[str, dict[str, Any]] = {}
        for tid in cleaned_targets:
            tinfo = snap_by_id.get(tid) or {}
            if not tinfo.get("reachable"):
                targets_state[tid] = {
                    "machine_id": tid,
                    "display_name": by_id[tid]["display_name"],
                    "state": "skipped",
                    "message": "机器离线，已跳过",
                    "git_short": None,
                    "finished_at": now_ts,
                }
            elif tid in conflict_ids and conflict_policy == "skip":
                targets_state[tid] = {
                    "machine_id": tid,
                    "display_name": by_id[tid]["display_name"],
                    "state": "skipped",
                    "message": "存在冲突，已跳过",
                    "git_short": tinfo.get("git_short"),
                    "finished_at": now_ts,
                }
            else:
                targets_state[tid] = {
                    "machine_id": tid,
                    "display_name": by_id[tid]["display_name"],
                    "state": "pending",
                    "message": "等待源机提交并上传 BOS…",
                    "git_short": tinfo.get("git_short"),
                    "finished_at": None,
                }

        bos_uri = _configured_bos_uri()
        if not bos_uri:
            raise ValueError("未配置环境变量 JLAB_MANAGER_CONFIGURE_BOS_URI，无法执行 BOS 同步")
        src_needs_commit = bool(not src_info.get("has_git") or not src_info.get("git_commit") or src_info.get("dirty"))
        job: dict[str, Any] = {
            "job_id": job_id,
            "mode": mode,
            "bos_uri": bos_uri,
            "conflict_policy": conflict_policy,
            "phase": "uploading_bos",
            "started_at": now_ts,
            "finished_at": None,
            "source": {
                "machine_id": source_machine_id,
                "display_name": src_m["display_name"],
                "lab_id": src_lab["id"],
                "state": "uploading",
                "message": "自动 commit、打包并上传 BOS…" if src_needs_commit else "打包并上传到 BOS…",
                "git_short": src_info.get("git_short"),
                "committed": False,
            },
            "targets": targets_state,
            "error": None,
        }
        self._jobs[job_id] = job
        self._job_order.append(job_id)
        while len(self._job_order) > _MAX_JOBS:
            old_id = self._job_order.pop(0)
            self._jobs.pop(old_id, None)

        task = asyncio.create_task(
            self._run_job(
                job=job,
                src_lab_id=src_lab["id"],
                target_labs={
                    tid: (self._select_online_lab(by_id[tid]) or {}).get("id")
                    for tid in cleaned_targets
                },
                conflict_ids=conflict_ids,
                conflict_policy=conflict_policy,
                client_factory=client_factory,
            )
        )
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)
        return {"status": "started", "job_id": job_id, "job": self.get_job(job_id)}

    async def _run_job(
        self,
        *,
        job: dict[str, Any],
        src_lab_id: str,
        target_labs: dict[str, str | None],
        conflict_ids: set[str],
        conflict_policy: str,
        client_factory: Callable[[str], JupyterClient],
    ) -> None:
        bos_uri = job["bos_uri"]
        src_mid = job["source"]["machine_id"]
        try:
            src_client = client_factory(src_lab_id)
            src_code = _build_prepare_upload_script(bos_uri)
            up_data = await run_kernel_json(src_client, src_code, timeout=_UPLOAD_TIMEOUT)
            if not up_data.get("ok"):
                raise RuntimeError(_sanitize_error(up_data.get("error") or "源机上传 BOS 失败"))
            tar_md5 = str(up_data.get("tar_md5") or "")
            src_short = str(up_data.get("git_short") or "")
            job["source"]["state"] = "done"
            job["source"]["git_short"] = src_short or None
            job["source"]["committed"] = bool(up_data.get("committed"))
            job["source"]["message"] = (
                f"已提交 {src_short} 并上传 BOS" if up_data.get("committed") else f"已上传 {src_short} 到 BOS"
            )
            self._cache[src_mid] = {
                "machine_id": src_mid,
                "display_name": job["source"]["display_name"],
                "lab_id": src_lab_id,
                "reachable": True,
                "offline": False,
                "error": None,
                "home": str(up_data.get("home") or ""),
                "dir_exists": True,
                "has_install_script": bool(up_data.get("has_install_script", True)),
                "has_git": True,
                "git_commit": up_data.get("git_commit"),
                "git_short": src_short or None,
                "commit_time": int(up_data["commit_time"]) if up_data.get("commit_time") is not None else int(time.time()),
                "commit_subject": str(up_data.get("commit_subject") or ""),
                "dirty": False,
                "dirty_files": [],
                "dirty_mtime": None,
            }
        except Exception as exc:
            err = _sanitize_error(str(exc))
            job["source"]["state"] = "failed"
            job["source"]["message"] = err
            job["phase"] = "failed"
            job["error"] = err
            job["finished_at"] = time.time()
            for tstate in job["targets"].values():
                if tstate["state"] == "pending":
                    tstate["state"] = "failed"
                    tstate["message"] = "源机上传失败，已取消"
                    tstate["finished_at"] = job["finished_at"]
            return

        job["phase"] = "distributing"

        async def install_one(tid: str) -> None:
            tstate = job["targets"][tid]
            if tstate["state"] != "pending":
                return
            lab_id = target_labs.get(tid)
            if not lab_id:
                tstate["state"] = "skipped"
                tstate["message"] = "机器离线"
                tstate["finished_at"] = time.time()
                return
            tstate["state"] = "installing"
            tstate["message"] = "拉取 BOS、解压并安装中…"
            try:
                client = client_factory(lab_id)
                backup_dirty = bool(tid in conflict_ids and conflict_policy == "backup_overwrite")
                code = _build_pull_install_script(bos_uri, tar_md5, backup_dirty)
                res = await run_kernel_json(client, code, timeout=_INSTALL_TIMEOUT)
                if not res.get("ok"):
                    raise RuntimeError(_sanitize_error(res.get("error") or "安装失败"))
                tstate["state"] = "success"
                tstate["git_short"] = str(res.get("git_short") or src_short or "") or None
                tstate["message"] = "已备份并安装完成" if res.get("backup_path") else "安装完成"
                tstate["finished_at"] = time.time()
                self._cache[tid] = {
                    "machine_id": tid,
                    "display_name": tstate["display_name"],
                    "lab_id": lab_id,
                    "reachable": True,
                    "offline": False,
                    "error": None,
                    "home": str(res.get("home") or ""),
                    "dir_exists": True,
                    "has_install_script": bool(res.get("has_install_script", True)),
                    "has_git": bool(res.get("has_git", True)),
                    "git_commit": res.get("git_commit"),
                    "git_short": tstate["git_short"],
                    "commit_time": int(res["commit_time"]) if res.get("commit_time") is not None else int(time.time()),
                    "commit_subject": str(res.get("commit_subject") or ""),
                    "dirty": bool(res.get("dirty")),
                    "dirty_files": [str(f) for f in (res.get("dirty_files") or [])[:12]],
                    "dirty_mtime": None,
                }
            except Exception as exc:
                tstate["state"] = "failed"
                tstate["message"] = _sanitize_error(str(exc))
                tstate["finished_at"] = time.time()

        await asyncio.gather(*(install_one(tid) for tid in job["targets"]))
        any_failed = any(t["state"] == "failed" for t in job["targets"].values())
        any_success = any(t["state"] == "success" for t in job["targets"].values())
        job["phase"] = "failed" if (any_failed and not any_success) else "done"
        job["finished_at"] = time.time()
