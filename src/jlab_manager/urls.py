from __future__ import annotations

from dataclasses import dataclass
from urllib.parse import parse_qs, quote, unquote, urlsplit

import httpx


class InvalidJupyterURL(ValueError):
    pass


def validate_jupyter_token(token: str | None) -> str | None:
    if token is None:
        return None
    if not isinstance(token, str) or not token or len(token) > 512:
        raise InvalidJupyterURL("请输入有效的 Jupyter URL")
    if not token.isascii() or not token.isprintable():
        raise InvalidJupyterURL("请输入有效的 Jupyter URL")
    return token


@dataclass(frozen=True)
class JupyterURL:
    lab_url: str
    base_url: str
    token: str | None


def safe_segment(value: object, *, allow_colon: bool = False) -> bool:
    return (
        isinstance(value, str) and bool(value) and value not in {".", ".."}
        and value.isprintable() and not any(c in value for c in "/\\%?#")
        and (allow_colon or ":" not in value)
    )


def contents_path(path: str) -> str:
    """Encode a Jupyter API path as individual segments, never as a URL reference."""
    if not path:
        return ""
    parts = path.split("/")
    if not all(safe_segment(part) for part in parts):
        raise ValueError("Invalid relative Jupyter path")
    return "/".join(quote(part, safe="") for part in parts)


def proxy_path(path: str) -> str:
    """Encode a proxy path without allowing traversal or encoded separators."""
    if not isinstance(path, str) or path.startswith("/"):
        raise ValueError("Invalid relative proxy path")
    if not path:
        return ""
    parts = path.split("/")
    if any(not part for part in parts[:-1]) or any(
        # Lab setting IDs use a colon. It is encoded as data below, never a URL scheme.
        not safe_segment(part, allow_colon=True) for part in parts if part
    ):
        raise ValueError("Invalid relative proxy path")
    return "/".join(quote(part, safe="") for part in parts)


def _split_url(value: str):
    raw = value.strip()
    try:
        if not raw.isprintable() or "\\" in raw:
            raise ValueError
        parsed = urlsplit(raw)
        if parsed.scheme not in {"http", "https"} or not parsed.hostname:
            raise ValueError
        if (any(c in parsed.netloc for c in "@%") or any(c.isspace() for c in parsed.netloc)
                or "#" in raw):
            raise ValueError
        origin = str(httpx.URL(f"{parsed.scheme}://{parsed.netloc}")).rstrip("/")
        parts = [unquote(part, errors="strict") for part in parsed.path.split("/") if part]
        if not all(safe_segment(part) for part in parts):
            raise ValueError
        return origin, [quote(part, safe="") for part in parts], parsed.query
    except (ValueError, httpx.InvalidURL) as exc:
        raise InvalidJupyterURL("请输入不含凭据、片段或不安全路径的 HTTP(S) 地址") from exc


def registered_base(value: str) -> str:
    # Revalidate stored rows, including rows written by earlier manager versions.
    origin, parts, query = _split_url(value)
    if query:
        raise InvalidJupyterURL("实例基地址不能包含查询参数")
    return origin + "/" + "".join(part + "/" for part in parts)


def normalize_jupyter_url(value: str) -> JupyterURL:
    origin, parts, query = _split_url(value)
    params = parse_qs(query, keep_blank_values=True)
    tokens = params.pop("token", [])
    if params:
        raise InvalidJupyterURL("地址中只能包含 token 参数")
    token = validate_jupyter_token(tokens[-1].strip() if tokens else None)
    # Select the last Lab app marker. This preserves a Hub username literally
    # named ``lab`` and also handles named-server prefixes.
    base_parts = parts
    for index in reversed([i for i, part in enumerate(parts) if part == "lab"]):
        if index == len(parts) - 1 or parts[index + 1] in {"tree", "workspaces"}:
            base_parts = parts[:index]
            break
    return JupyterURL(origin + "/" + "/".join(parts),
                      origin + "/" + "".join(part + "/" for part in base_parts), token or None)
