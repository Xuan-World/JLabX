from __future__ import annotations

import base64
import binascii
import hashlib
import ipaddress
import logging
import os
import re
import secrets
from pathlib import Path
from urllib.parse import urlsplit

from starlette.datastructures import Headers
from starlette.responses import JSONResponse
from starlette.types import ASGIApp, Receive, Scope, Send

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

_LOG = logging.getLogger("jlab_manager.security")
_FORWARDED_HOST_RE = re.compile(r'(?:^|[;,]\s*)host=(?:"([^"]+)"|([^;,\s]+))', re.IGNORECASE)


def loopback(value: str) -> bool:
    try:
        return ipaddress.ip_address(value).is_loopback
    except ValueError:
        return False


class ManagerAccess:
    """Apply the same trust boundary to HTTP and WebSocket requests."""

    def __init__(self, app: ASGIApp) -> None:
        self.app = app
        self.public_origin = os.getenv("JLAB_MANAGER_PUBLIC_ORIGIN", "")
        self.proxy_secret = os.getenv("JLAB_MANAGER_PROXY_SECRET", "")
        clients = os.getenv("JLAB_MANAGER_ALLOWED_CLIENT_IPS", "").split()
        try:
            self.allowed_clients = frozenset(ipaddress.ip_address(value) for value in clients)
        except ValueError:
            raise ValueError("JLAB_MANAGER_ALLOWED_CLIENT_IPS takes exact IP addresses separated by spaces, not networks") from None
        if any(ip.is_unspecified or ip.is_multicast for ip in self.allowed_clients):
            raise ValueError("JLAB_MANAGER_ALLOWED_CLIENT_IPS requires individual client addresses")
        if self.allowed_clients and self.proxy_secret:
            raise ValueError("Choose direct client IP access or a proxy secret, not both")
        if self.public_origin or self.proxy_secret or self.allowed_clients:
            origin = urlsplit(self.public_origin)
            if (origin.scheme != "https" or not origin.hostname or origin.username is not None
                    or self.public_origin != f"https://{origin.netloc}" or not self.public_origin.isascii()
                    or any(c.isspace() or c in "*\\%" for c in self.public_origin)
                    or origin.hostname in {"0.0.0.0", "::"}):
                raise ValueError("Set JLAB_MANAGER_PUBLIC_ORIGIN to the exact HTTPS origin used by your browser")
            try:
                origin.port
            except ValueError:
                raise ValueError("Invalid port in JLAB_MANAGER_PUBLIC_ORIGIN") from None
            if self.proxy_secret:
                if not self.proxy_secret.isascii() or not self.proxy_secret.isprintable():
                    raise ValueError("Configure a printable ASCII JLAB_MANAGER_PROXY_SECRET")
            elif not self.allowed_clients:
                raise ValueError("Direct HTTPS requires JLAB_MANAGER_ALLOWED_CLIENT_IPS (the MacBook or VPN client IP)")

    @staticmethod
    def _parse_authority(raw_host: str) -> tuple[str, int | None] | None:
        host = raw_host.strip()
        if not host or any(c.isspace() or c in "/\\?#@%" for c in host):
            return None
        try:
            authority = urlsplit("//" + host)
            hostname = authority.hostname or ""
            port = authority.port
        except ValueError:
            return None
        if not hostname:
            return None
        literal = f"[{hostname}]" if ":" in hostname else hostname
        if host.lower() != literal + (f":{port}" if port is not None else ""):
            return None
        return literal, port

    @staticmethod
    def _origins_for_authority(literal: str, port: int | None, schemes: set[str]) -> set[str]:
        out: set[str] = set()
        for sc in schemes:
            if port is not None:
                out.add(f"{sc}://{literal}:{port}")
                if (sc == "http" and port == 80) or (sc == "https" and port == 443):
                    out.add(f"{sc}://{literal}")
            else:
                out.add(f"{sc}://{literal}")
        return out

    @staticmethod
    def _normalize_origin(raw_origin: str) -> str | None:
        text = raw_origin.strip()
        if not text or any(c.isspace() for c in text):
            return None
        try:
            parts = urlsplit(text)
            port = parts.port
        except ValueError:
            return None
        scheme = parts.scheme.lower()
        hostname = (parts.hostname or "").lower()
        if scheme not in {"http", "https"} or not hostname:
            return None
        if parts.username is not None or parts.password is not None or parts.path or parts.query or parts.fragment:
            return None
        literal = f"[{hostname}]" if ":" in hostname else hostname
        return f"{scheme}://{literal}" + (f":{port}" if port is not None else "")

    @classmethod
    def _forwarded_hosts(cls, headers: Headers) -> list[str]:
        candidates: list[str] = []
        for name in ("x-forwarded-host", "x-original-host", "x-host"):
            for raw in headers.getlist(name):
                first = raw.split(",")[0].strip()
                if first:
                    candidates.append(first)
        for raw in headers.getlist("forwarded"):
            for match in _FORWARDED_HOST_RE.finditer(raw):
                val = (match.group(1) or match.group(2) or "").strip()
                if val:
                    candidates.append(val)
        return candidates

    def allowed(self, scope: Scope) -> bool:
        peer = scope.get("client")
        if not peer:
            return False
        allow_remote = bool(getattr(getattr(scope.get("app"), "state", None), "allow_remote", False))
        if self.allowed_clients:
            # Use the socket peer only; a forwarded address is not client identity.
            try:
                if ipaddress.ip_address(peer[0]) not in self.allowed_clients:
                    return False
            except ValueError:
                return False
        elif not allow_remote and not loopback(peer[0]):
            return False
        headers = Headers(scope=scope)
        hosts = headers.getlist("host")
        if len(hosts) != 1:
            return False
        host = hosts[0].strip()
        if not self.proxy_secret and not allow_remote and any(
            k == "forwarded" or k.startswith("x-forwarded-") or k == "x-real-ip" for k in headers
        ):
            return False
        if self.public_origin:
            expected_origins = {self.public_origin}
            if f"https://{host}" != self.public_origin:
                return False
            if self.allowed_clients:
                if scope["scheme"] not in {"https", "wss"}:
                    return False
            else:
                keys = headers.getlist("x-jlab-manager-proxy-key")
                if len(keys) != 1 or not keys[0].isascii() or not secrets.compare_digest(keys[0], self.proxy_secret):
                    return False
        else:
            # A foreign Host on a loopback peer may be DNS rebinding.
            parsed_host = self._parse_authority(host)
            if not parsed_host:
                return False
            literal, port = parsed_host
            raw_hostname = literal[1:-1] if literal.startswith("[") and literal.endswith("]") else literal
            if not allow_remote and raw_hostname != "localhost" and not loopback(raw_hostname):
                return False
            scheme = {"ws": "http", "wss": "https"}.get(scope["scheme"], scope["scheme"])
            if allow_remote:
                expected_origins = self._origins_for_authority(literal, port, {"http", "https"})
                xf_port_hdr = headers.get("x-forwarded-port", "").split(",")[0].strip()
                if port is None and xf_port_hdr.isdigit():
                    expected_origins |= self._origins_for_authority(literal, int(xf_port_hdr), {"http", "https"})
                for xf_host_raw in self._forwarded_hosts(headers):
                    parsed_xf = self._parse_authority(xf_host_raw)
                    if parsed_xf:
                        xf_lit, xf_port = parsed_xf
                        expected_origins |= self._origins_for_authority(xf_lit, xf_port, {"http", "https"})
                        if xf_port is None and xf_port_hdr.isdigit():
                            expected_origins |= self._origins_for_authority(xf_lit, int(xf_port_hdr), {"http", "https"})
            else:
                expected_origins = {f"{scheme}://{host.lower()}"}
        origins = headers.getlist("origin")
        sec_fetch_site = headers.get("sec-fetch-site", "").strip().lower()
        if origins:
            if len(origins) != 1:
                return False
            normalized_origin = self._normalize_origin(origins[0])
            origin_matches = normalized_origin is not None and normalized_origin in expected_origins
            # In --host 0.0.0.0 mode without an explicit public_origin, corporate mobile proxies/VPNs
            # often rewrite Host to the backend IP:port without forwarding X-Forwarded-Host.
            # Sec-Fetch-Site is a browser-enforced forbidden header that cross-site scripts cannot forge.
            browser_same_origin = (
                allow_remote
                and not self.public_origin
                and normalized_origin is not None
                and sec_fetch_site == "same-origin"
            )
            if not (origin_matches or browser_same_origin):
                return False
        if scope["type"] == "websocket" or scope["method"] not in {"HEAD", "GET", "OPTIONS"}:
            return bool(origins) and sec_fetch_site != "cross-site"
        if scope["path"].startswith("/jupyter/") and sec_fetch_site in {"cross-site", "same-site"}:
            # Links may open the Lab in its own tab. A foreign document must not
            # load credential-backed frames or subresources (GET may lack Origin).
            return (scope["method"] == "GET" and headers.get("sec-fetch-mode") == "navigate"
                    and headers.get("sec-fetch-dest") == "document")
        return True

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] in {"http", "websocket"} and not self.allowed(scope):
            allow_remote = bool(getattr(getattr(scope.get("app"), "state", None), "allow_remote", False))
            if allow_remote and scope["type"] == "websocket":
                hdrs = Headers(scope=scope)
                _LOG.warning(
                    "WS denied path=%s host=%r origin=%r sec_fetch_site=%r upgrade=%r",
                    scope.get("path"), hdrs.get("host"), hdrs.get("origin"),
                    hdrs.get("sec-fetch-site"), hdrs.get("upgrade"),
                )
            if scope["type"] == "websocket":
                await send({"type": "websocket.close", "code": 1008})
            else:
                await JSONResponse({"detail": "Manager access denied"}, 403,
                                   {"Cache-Control": "no-store"})(scope, receive, send)
            return
        if (scope["type"] == "http"
                and bool(getattr(getattr(scope.get("app"), "state", None), "allow_remote", False))
                and scope.get("path", "").endswith("/ws")):
            hdrs = Headers(scope=scope)
            _LOG.warning(
                "HTTP hit /ws endpoint (proxy may have stripped Upgrade): method=%s host=%r upgrade=%r connection=%r",
                scope.get("method"), hdrs.get("host"), hdrs.get("upgrade"), hdrs.get("connection"),
            )
        await self.app(scope, receive, send)


class SecretBox:
    """Authenticated encryption for credentials stored by the control plane."""

    def __init__(self, key: str | bytes) -> None:
        raw = key.encode() if isinstance(key, str) else key
        if not raw:
            raise ValueError("secret key must not be empty")
        self._key = hashlib.sha256(raw).digest()

    def seal(self, value: str | None) -> str | None:
        if not value:
            return None
        nonce = secrets.token_bytes(12)
        encrypted = AESGCM(self._key).encrypt(nonce, value.encode(), None)
        payload = base64.urlsafe_b64encode(nonce + encrypted).decode("ascii")
        return f"v1.{payload}"

    def open(self, value: str | None) -> str | None:
        if not value:
            return None
        if not value.startswith("v1."):
            raise ValueError("stored secret uses an unsupported encryption format")
        try:
            payload = base64.urlsafe_b64decode(value[3:].encode("ascii"))
            if len(payload) <= 12:
                raise ValueError("encrypted payload is too short")
            nonce, encrypted = payload[:12], payload[12:]
            return AESGCM(self._key).decrypt(nonce, encrypted, None).decode("utf-8")
        except (binascii.Error, InvalidTag, UnicodeDecodeError, ValueError, TypeError) as exc:
            raise ValueError("stored secret could not be decrypted") from exc


def load_or_create_key(path: str | Path) -> str:
    """Load a local key, creating a user-readable-only key when needed."""

    configured = os.getenv("JLAB_MANAGER_SECRET_KEY")
    if configured:
        return configured

    key_path = Path(path).expanduser()
    key_path.parent.mkdir(parents=True, exist_ok=True)
    try:
        key_path.touch(mode=0o600, exist_ok=True)
        key_path.chmod(0o600)
        value = key_path.read_text(encoding="utf-8").strip()
        if not value:
            value = secrets.token_urlsafe(32)
            key_path.write_text(value + "\n", encoding="utf-8")
        return value
    except OSError as exc:
        raise RuntimeError(f"cannot create control-plane secret key at {key_path}") from exc
