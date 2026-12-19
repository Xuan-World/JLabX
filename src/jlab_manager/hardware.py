"""Best-effort metadata from a short-lived, owned Jupyter Python kernel."""
from __future__ import annotations

import asyncio
import ipaddress
import json
import re
from datetime import datetime, timezone
from typing import Any
from uuid import uuid4

from .jupyter import FixedEndpointConnect, JupyterClient

_DISCOVERY_TIMEOUT = 20
_CLEANUP_TIMEOUT = 5
_HANDSHAKE_STEP_TIMEOUT = 2.5
_HANDSHAKE_RETRIES_PER_KERNEL = 2
_HANDSHAKE_KERNEL_ATTEMPTS = 2


class _KernelHandshakeTimeout(Exception):
    pass
_FIELDS = ("hostname", "ip", "node_count", "gpu_count")
_SAFE_ID = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}")
_HOST_LABEL = re.compile(r"[a-zA-Z0-9](?:[-a-zA-Z0-9]{0,61}[a-zA-Z0-9])?")

# This is the entire execute_request payload. Never interpolate anything from a
# URL, a kernelspec, a client request, or an earlier kernel message into it.
_QUERY = r'''
import ipaddress, itertools, json, os, re, shutil, socket

def read_local(path, limit):
    with open(path, 'rb') as f:
        data = f.read(limit + 1)
    if len(data) > limit:
        raise ValueError()
    return data.decode('ascii')

def machine_ip(host):
    candidates = []
    try:
        # Query the default-route interface locally. No outbound connection.
        import fcntl, struct
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            for line in read_local('/proc/net/route', 32768).splitlines()[1:]:
                fields = line.split()
                if len(fields) >= 8 and fields[1] == fields[7] == '00000000':
                    iface = struct.pack('256s', fields[0].encode('ascii')[:15])
                    addr = fcntl.ioctl(s.fileno(), 0x8915, iface)[20:24]
                    candidates.append(socket.inet_ntoa(addr))
    except (ImportError, OSError, ValueError):
        pass
    try:
        for line in read_local('/etc/hosts', 65536).splitlines():
            fields = line.split('#', 1)[0].lower().split()
            if host and host.lower() in fields[1:]:
                candidates.append(fields[0])
    except (OSError, ValueError):
        pass
    for candidate in candidates:
        try:
            addr = ipaddress.ip_address(candidate)
            if not (addr.is_unspecified or addr.is_loopback or addr.is_link_local or addr.is_multicast):
                return str(addr)
        except ValueError:
            pass

def _hostfile_nodes(path):
    try:
        text = read_local(path, 65536)
    except (OSError, ValueError):
        return None
    seen = []
    for raw in text.splitlines():
        line = raw.split('#', 1)[0].strip()
        if not line:
            continue
        host = line.split()[0]
        if host and host not in seen:
            seen.append(host)
        if len(seen) > 100000:
            raise ValueError()
    return len(seen) if seen else None

def allocation_nodes():
    for key in ('SLURM_JOB_NUM_NODES', 'SLURM_NNODES', 'PBS_NUM_NODES', 'PBS_NNODES',
                'PADDLE_NNODES', 'PADDLE_TRAINERS_NUM', 'PADDLE_NUM_GRADIENT_SERVERS',
                'NNODES', 'NUM_NODES'):
        value = os.getenv(key, '')
        if re.fullmatch(r'[1-9][0-9]{0,5}', value) and int(value) <= 100000:
            return int(value)
    trainers = [x.strip() for x in os.getenv('PADDLE_TRAINERS', '').split(',') if x.strip()]
    if trainers:
        return min(len(set(trainers)), 100000)
    # Distributed training runtimes expose total and per-node process counts.
    for world_key, local_key in (('WORLD_SIZE', 'LOCAL_WORLD_SIZE'),
                                 ('OMPI_COMM_WORLD_SIZE', 'OMPI_COMM_WORLD_LOCAL_SIZE')):
        world, local = os.getenv(world_key, ''), os.getenv(local_key, '')
        if (re.fullmatch(r'[1-9][0-9]{0,7}', world)
                and re.fullmatch(r'[1-9][0-9]{0,7}', local)
                and int(world) % int(local) == 0):
            return int(world) // int(local)
    candidates = []
    for env_key in ('HOSTFILE', 'OMPI_MCA_orte_default_hostfile', 'OMPI_MCA_rmaps_default_hostfile'):
        val = os.getenv(env_key, '').strip()
        if val:
            candidates.append(val)
    for mp in (shutil.which('mpirun'), '/usr/bin/mpirun'):
        if not mp:
            continue
        try:
            if os.path.isfile(mp) and os.path.getsize(mp) <= 32768:
                script = read_local(mp, 32768)
                m = re.search(r'(?:--hostfile|-hostfile|--machinefile|-machinefile)\s+([^\s\\;]+)', script)
                if m:
                    candidates.append(m.group(1).strip('"\''))
        except (OSError, ValueError):
            pass
    home_dir = os.environ.get("HOME") or os.path.expanduser("~")
    if home_dir:
        parent_hostfile = os.path.join(os.path.dirname(home_dir.rstrip("/")), "hostfile")
        if parent_hostfile and parent_hostfile not in candidates:
            candidates.append(parent_hostfile)
    for extra in (os.environ.get("JLAB_MANAGER_HOSTFILE_PATHS") or "").split(":"):
        extra = extra.strip()
        if extra and extra not in candidates:
            candidates.append(extra)
    candidates.extend([
        '/etc/mpi/hostfile',
        '/etc/openmpi-default-hostfile',
    ])
    for path in candidates:
        count = _hostfile_nodes(path)
        if count:
            return count
    return 1

def devices(path, limit):
    with os.scandir(path) as entries:
        names = [e.name for e in itertools.islice(entries, limit + 1)]
    if len(names) > limit:
        raise ValueError()
    return names

def host_gpus():
    # Count GPU-class PCI devices from common GPU vendors, excluding management
    # VGA controllers. Visibility masks, slots and process counts aren't hardware.
    try:
        count = 0
        for name in devices('/sys/bus/pci/devices', 2048):
            path = '/sys/bus/pci/devices/' + name
            if read_local(path + '/class', 16).strip().startswith('0x03'):
                if read_local(path + '/vendor', 16).strip() in ('0x10de', '0x1002', '0x8086'):
                    count += 1
        if count:
            return count
    except (OSError, ValueError):
        pass
    # Some containers expose only NVIDIA's driver inventory or device nodes.
    for path, pattern in (('/proc/driver/nvidia/gpus', r'[\da-fA-F]+:[\da-fA-F]{2}:[\da-fA-F]{2}\.\d'),
                          ('/dev', r'nvidia[0-9]+')):
        try:
            count = sum(bool(re.fullmatch(pattern, n)) for n in devices(path, 2048))
            if count:
                return count
        except (OSError, ValueError):
            pass
    return 0

try:
    hostname = socket.gethostname()
except OSError:
    hostname = None
nodes = allocation_nodes()
local_gpus = host_gpus()
total_gpus = local_gpus * nodes if (local_gpus and nodes and nodes > 1) else local_gpus
if total_gpus is not None and total_gpus > 100000:
    total_gpus = 100000
print(json.dumps(dict(hostname=hostname, ip=machine_ip(hostname), node_count=nodes, gpu_count=total_gpus)))
'''


def _validated(data: dict, client: JupyterClient) -> dict:
    result = dict.fromkeys(_FIELDS)
    # The upstream controls stdout. Don't return extra fields or echo a token
    # even if a misconfigured server puts it in an otherwise valid hostname.
    secret = client.headers.get("Authorization", "").removeprefix("token ")
    host = data.get("hostname")
    if (isinstance(host, str) and 0 < len(host) <= 253 and not (secret and secret in host)
            and all(_HOST_LABEL.fullmatch(label) for label in host.rstrip(".").split("."))
            and not host.endswith("..")):
        result["hostname"] = host
    ip = data.get("ip")
    if isinstance(ip, str) and len(ip) <= 45 and "%" not in ip and not (secret and secret in ip):
        try:
            addr = ipaddress.ip_address(ip)
            if isinstance(addr, ipaddress.IPv6Address) and addr.ipv4_mapped:
                addr = addr.ipv4_mapped
            if not (addr.is_unspecified or addr.is_multicast or addr.is_loopback or addr.is_link_local
                    or addr == ipaddress.IPv4Address("255.255.255.255")):
                result["ip"] = str(addr)
        except ValueError:
            pass
    for key, minimum in (("node_count", 1), ("gpu_count", 0)):
        value = data.get(key)
        if type(value) is int and minimum <= value <= 100000:
            result[key] = value
    return result


async def _model(client: JupyterClient, method: str, path: str, status: int, limit: int, **kwargs) -> dict:
    async with client.http() as http, http.stream(method, client.base + path,
            headers={"Accept-Encoding": "identity"}, **kwargs) as response:
        if response.status_code != status or response.headers.get("content-encoding", "identity").lower() != "identity":
            raise ValueError
        body = bytearray()
        async for chunk in response.aiter_bytes(chunk_size=8192):
            if len(body) + len(chunk) > limit:
                raise ValueError
            body.extend(chunk)
        model = json.loads(body)
        if not isinstance(model, dict):
            raise ValueError
        return model


def _python_spec(model: dict) -> str | None:
    specs = model.get("kernelspecs", {})
    if not isinstance(specs, dict):
        return None
    # Prefer the configured default if it is Python, then a conventional python3.
    names: list[str] = []
    for candidate in (model.get("default"), "python3"):
        if isinstance(candidate, str):
            names.append(candidate)
    names.extend(name for name in specs if isinstance(name, str))
    for name in dict.fromkeys(names):
        if not _SAFE_ID.fullmatch(name):
            continue
        entry = specs.get(name)
        spec = entry.get("spec") if isinstance(entry, dict) else None
        if isinstance(spec, dict) and str(spec.get("language", "")).lower() == "python":
            return name
    return None


async def _exchange(ws, session: str, request: str, content: dict) -> tuple[dict, str]:
    msg_id = uuid4().hex
    header = {"msg_id": msg_id, "msg_type": request + "_request", "session": session,
              "username": "jlab-manager", "version": "5.3", "date": datetime.now(timezone.utc).isoformat()}
    await ws.send(json.dumps({"channel": "shell", "header": header, "parent_header": {},
                              "metadata": {}, "content": content, "buffers": []}))
    reply, idle, output = None, False, ""
    for _ in range(128):
        raw = await ws.recv()
        if not isinstance(raw, str):  # Legacy JSON channels can also carry binary buffers.
            continue
        msg = json.loads(raw)
        if msg.get("parent_header", {}).get("msg_id") != msg_id:
            continue
        channel, kind, body = msg.get("channel"), msg["header"]["msg_type"], msg["content"]
        if channel == "shell" and kind == request + "_reply":
            if body.get("status", "ok") != "ok":
                raise ValueError
            reply = body
        elif channel == "iopub" and kind == "status" and body.get("execution_state") == "idle":
            idle = True
        elif channel == "iopub" and kind == "stream" and body.get("name") == "stdout" and request == "execute":
            text = body["text"]
            if not isinstance(text, str) or len(output) + len(text) > 2048:
                raise ValueError
            output += text
        if idle and reply is not None:
            return reply, output
    raise ValueError


async def _query(client: JupyterClient, kernel_id: str) -> dict:
    session = uuid4().hex
    uri = "ws" + client.base[len("http"):] + f"api/kernels/{kernel_id}/channels?session_id={session}"
    async with FixedEndpointConnect(uri, additional_headers=client.headers, proxy=None, open_timeout=5,
                                    close_timeout=1, max_size=65536, max_queue=4) as ws:
        # A fresh IOPub subscription can miss the first status message. Repeating
        # kernel_info is harmless; if a kernel stops replying on shell, fail fast
        # so discover_hardware can delete it and spawn a fresh kernel before execute.
        info: dict | None = None
        for _ in range(_HANDSHAKE_RETRIES_PER_KERNEL):
            try:
                info, _ = await asyncio.wait_for(
                    _exchange(ws, session, "kernel_info", {}), _HANDSHAKE_STEP_TIMEOUT
                )
                break
            except asyncio.TimeoutError:
                continue
        if info is None:
            raise _KernelHandshakeTimeout()
        language_info = info.get("language_info")
        if not isinstance(language_info, dict) or str(language_info.get("name", "")).lower() != "python":
            raise ValueError
        _, output = await _exchange(ws, session, "execute", {"code": _QUERY, "silent": False,
            "store_history": False, "user_expressions": {}, "allow_stdin": False, "stop_on_error": True})
        if output.count("\n") != 1:
            raise ValueError
        return _validated(json.loads(output), client)


async def _create(client: JupyterClient, name: str) -> str:
    model = await _model(client, "POST", "api/kernels", 201, 8192, json={"name": name})
    kernel_id = model.get("id")
    if not isinstance(kernel_id, str) or not _SAFE_ID.fullmatch(kernel_id):
        raise ValueError
    return kernel_id


async def discover_hardware(client: JupyterClient) -> dict[str, str | int | None]:
    """Return verified fields or None. Caller cancellation still propagates after cleanup."""
    creation: asyncio.Task | None = None

    async def delete_kernel_task(task: asyncio.Task | None) -> None:
        if task is None:
            return
        try:
            # Shield the acknowledgement wait so the cleanup handler can decide
            # whether there is an ID that is safe to delete.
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
            pass  # Never read or relay a deletion response body.

    async def discover() -> dict:
        nonlocal creation
        specs = await _model(client, "GET", "api/kernelspecs", 200, 262144)
        name = _python_spec(specs)
        if name is None:
            return dict.fromkeys(_FIELDS)
        for attempt in range(_HANDSHAKE_KERNEL_ATTEMPTS):
            creation = asyncio.create_task(_create(client, name))
            # Preserve the creation acknowledgement if the caller cancels mid-POST.
            kernel_id = await asyncio.shield(creation)
            try:
                return await _query(client, kernel_id)
            except _KernelHandshakeTimeout:
                stale = creation
                creation = None
                try:
                    await asyncio.wait_for(delete_kernel_task(stale), _CLEANUP_TIMEOUT)
                except Exception:
                    pass
                if attempt + 1 >= _HANDSHAKE_KERNEL_ATTEMPTS:
                    raise
        return dict.fromkeys(_FIELDS)

    try:
        return await asyncio.wait_for(discover(), _DISCOVERY_TIMEOUT)
    except Exception:
        return dict.fromkeys(_FIELDS)
    finally:
        try:
            await asyncio.wait_for(delete_kernel_task(creation), _CLEANUP_TIMEOUT)
        except Exception:
            pass
