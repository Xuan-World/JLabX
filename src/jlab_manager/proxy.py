"""Browser-facing HTTP handoff for explicitly trusted Jupyter servers."""
from __future__ import annotations

from functools import lru_cache
import html
import json
import re
import zlib
from urllib.parse import parse_qsl, quote, quote_plus, unquote, urlencode, urljoin, urlsplit, urlunsplit

import httpx
from fastapi import HTTPException, Request
from fastapi.responses import Response

from .jupyter import JupyterClient
from .urls import proxy_path


MAX_REQUEST = MAX_RESPONSE = 64 * 1024 * 1024
_REQUEST_HEADERS = {"accept", "accept-language", "content-type", "if-match", "user-agent", "x-requested-with"}
_RESPONSE_HEADERS = {"content-type", "content-disposition", "content-language", "content-security-policy", "x-frame-options"}
_PUBLIC_HEADERS = {"Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff"}
_CONFIG = re.compile(r'''(<script\b[^>]*\bid=["']jupyter-config-data["'][^>]*>)(.*?)(</script\s*>)''', re.I | re.S)
_ATTRIBUTE = re.compile(r'''(\s(?:href|src|action)\s*=\s*)(["'])(.*?)\2''', re.I | re.S)
_TOKEN_ATTRIBUTE = re.compile(r'''\s+data-jupyter-api-token\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)''', re.I)
_DEC_MODE = re.compile(r"\x1b\[\?([0-9;]+)([hl])")
_ALT_ADDR = re.compile(r"\x1b\[\d+;\d+[Hr]")
_FULL_CLEAR_RE = re.compile(r"\x1b\[(?:2J(?:\x1b\[H)?\x1b\[3J|3J(?:\x1b\[H)?\x1b\[2J)|\x1bc")
_LINE_MOTION_RE = re.compile(r"\n|\x1b\[(\d*)([ABEF])")
_CSI_STRIP_RE = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]")
_SPINNER_BLOCK_RE = re.compile(
    r"\x1b\[\?25l\r\x1b\[(\d*)A([^\r\n\x1b]*(?:\x1b\[[0-9;]*[mKG][^\r\n\x1b]*)*)(\n+)(?:\x08+|\x1b\[\d+D)?\x1b\[\?25h"
)
_KEEP_DEC_MODES = frozenset({
    "1", "7", "25", "47", "1000", "1002", "1003", "1005", "1006", "1007", "1015", "1047", "1049", "2004"
})
_MOUSE_DEC_MODES = frozenset({"1000", "1002", "1003", "1006"})
INITIAL_STDOUT_LIMIT = 4 * 1024 * 1024
INITIAL_HTTP_STDOUT_LIMIT = 1024 * 1024
INITIAL_TUI_LIMIT = 32768


def prefix(lab_id: str) -> str:
    return f"/jupyter/{quote(lab_id, safe='')}/"


def embed_url(row) -> str:
    base = urlsplit(row["base_url"]).path
    path = urlsplit(row["lab_url"]).path
    return prefix(row["id"]) + (path[len(base):] if path.startswith(base) else "")


def query_without_token(query: str, *, reject: bool) -> str:
    pairs = parse_qsl(query, keep_blank_values=True)
    if reject and any(key.lower() == "token" for key, _ in pairs):
        raise ValueError("Invalid Jupyter query")
    return urlencode([(key, value) for key, value in pairs if key.lower() != "token"])


def checked_path(raw: bytes, path: str) -> str:
    if any(marker in raw.split(b"?", 1)[0].lower() for marker in (b"%2f", b"%5c", b"%25")):
        raise ValueError("Invalid Jupyter path")
    return proxy_path(path)


@lru_cache(maxsize=64)
def _credential_forms(token: str) -> tuple[str, ...]:
    return tuple(dict.fromkeys((
        token,
        quote(token, safe=""),
        quote_plus(token),
        html.escape(token),
        json.dumps(token)[1:-1],
    )))


@lru_cache(maxsize=64)
def _credential_byte_forms(token: str) -> tuple[bytes, ...]:
    return tuple(v.encode() for v in _credential_forms(token) if v)


def contains_credential(data: bytes, token: str | None) -> bool:
    if not token:
        return False
    return any(value in data for value in _credential_byte_forms(token))


def contains_credential_text(text: str, token: str | None) -> bool:
    if not token:
        return False
    return any(value in text for value in _credential_forms(token))


def redact_credential_text(text: str, token: str | None) -> str:
    if not token:
        return text
    for form in _credential_forms(token):
        if form:
            text = text.replace(form, "[REDACTED]")
    return text


def update_terminal_mouse_modes(modes: dict[str, str], raw_frame: str) -> None:
    """Track latest DEC mouse-reporting modes seen in upstream stdout frames."""
    if "\\u001b[?" not in raw_frame and "\x1b[?" not in raw_frame:
        return
    try:
        parsed = json.loads(raw_frame)
    except ValueError:
        return
    if not (isinstance(parsed, list) and len(parsed) >= 2 and parsed[0] == "stdout" and isinstance(parsed[1], str)):
        return
    for match in _DEC_MODE.finditer(parsed[1]):
        hl = match.group(2)
        for num in match.group(1).split(";"):
            if num in _MOUSE_DEC_MODES:
                modes[num] = hl


def _collapse_spinner_frames(text: str) -> str:
    """Losslessly drop consecutive in-place cursor-up spinner frames overwritten by the next frame."""
    if "\x1b[?25l" not in text:
        return text
    out: list[str] = []
    pos = 0
    pending: list[tuple[int, int, str]] = []
    pending_end = -1

    def flush() -> None:
        if pending:
            for _, _, blk in pending:
                out.append(blk)
            pending.clear()

    for match in _SPINNER_BLOCK_RE.finditer(text):
        n = int(match.group(1) or 1)
        body = match.group(2)
        if len(match.group(3)) != n:
            continue
        start, end = match.span()
        if start > pos:
            if pending and start != pending_end:
                flush()
            out.append(text[pos:start])
        elif pending and start != pending_end:
            flush()
        if pending and pending[0][0] != n:
            flush()
        erases_eol = "\x1b[K" in body or "\x1b[0K" in body
        vis_len = len(_CSI_STRIP_RE.sub("", body))
        while pending and (erases_eol or vis_len >= pending[-1][1]):
            pending.pop()
        pending.append((n, vis_len, match.group(0)))
        pending_end = end
        pos = end

    flush()
    if pos == 0:
        return text
    if pos < len(text):
        out.append(text[pos:])
    return "".join(out)


def _trim_to_max_lines(text: str, max_lines: int) -> tuple[str, str] | None:
    """Drop leading lines beyond ``max_lines`` virtual rows without cutting inside cursor-up redraws."""
    if max_lines <= 0 or text.count("\n") <= max_lines:
        return None
    y = 0
    max_y = 0
    events: list[tuple[int, int, bool]] = []
    for match in _LINE_MOTION_RE.finditer(text):
        code = match.group(2)
        if code is None:
            y += 1
            if y > max_y:
                max_y = y
            events.append((match.end(), y, True))
        else:
            n = int(match.group(1) or 1)
            if code in ("A", "F"):
                y = max(0, y - n)
            else:
                y += n
                if y > max_y:
                    max_y = y
            events.append((match.end(), y, False))
    if max_y <= max_lines:
        return None
    cut_y = max_y - max_lines
    last_le = -1
    for idx, (_pos, ev_y, _is_nl) in enumerate(events):
        if ev_y <= cut_y:
            last_le = idx
    if last_le < 0:
        return None
    cut_pos = -1
    for pos, _ev_y, is_nl in events[last_le:]:
        if is_nl:
            cut_pos = pos
            break
    if cut_pos <= 0 or cut_pos >= len(text):
        return None
    return text[:cut_pos], text[cut_pos:]


def compact_initial_terminal_frame(
    raw_frame: str,
    limit: int = INITIAL_STDOUT_LIMIT,
    fallback_mouse_modes: dict[str, str] | None = None,
    max_lines: int | None = None,
) -> str:
    """Trim multi-megabyte Terminado preopen_buffer dumps and restore evicted DEC private modes (e.g. tmux 1049h)."""
    if len(raw_frame) <= 2048 and len(raw_frame) <= limit + 1024 and not fallback_mouse_modes and not max_lines:
        return raw_frame
    try:
        parsed = json.loads(raw_frame)
    except ValueError:
        return raw_frame
    if not (isinstance(parsed, list) and len(parsed) >= 2 and parsed[0] == "stdout" and isinstance(parsed[1], str)):
        return raw_frame
    text = parsed[1]

    all_modes: dict[str, str] = {}
    for match in _DEC_MODE.finditer(text):
        hl = match.group(2)
        for num in match.group(1).split(";"):
            if num in _KEEP_DEC_MODES:
                all_modes[num] = hl

    mouse_active = any(all_modes.get(m) == "h" for m in ("1000", "1002", "1003"))
    alt_seen = any(m in all_modes for m in ("47", "1047", "1049"))
    has_mouse_fallback = bool(
        fallback_mouse_modes
        and not any(m in all_modes for m in _MOUSE_DEC_MODES)
        and any(fallback_mouse_modes.get(m) == "h" for m in ("1000", "1002", "1003"))
    )
    inferred_alt = bool((mouse_active or has_mouse_fallback) and not alt_seen and _ALT_ADDR.search(text))
    in_alt = bool(inferred_alt or all_modes.get("1049") == "h")
    restored_mouse = (
        {m: "h" for m, hl in fallback_mouse_modes.items() if m in _MOUSE_DEC_MODES and hl == "h"}
        if (in_alt and has_mouse_fallback)
        else {}
    )

    effective_limit = min(limit, INITIAL_TUI_LIMIT) if in_alt else limit

    cleared_prefix = ""
    trimmed_by_clear = False
    trimmed_by_lines = False
    collapsed_spinner = False
    if not in_alt:
        last_clear = None
        for match in _FULL_CLEAR_RE.finditer(text):
            last_clear = match
        if last_clear is not None and last_clear.start() > 0:
            if last_clear.group(0) != "\x1bc":
                cleared_prefix = text[:last_clear.start()]
            text = text[last_clear.start():]
            trimmed_by_clear = True

        if max_lines and max_lines > 0:
            trimmed = _trim_to_max_lines(text, max_lines)
            if trimmed is not None:
                dropped_lines, text = trimmed
                cleared_prefix += dropped_lines
                trimmed_by_lines = True

        collapsed = _collapse_spinner_frames(text)
        if len(collapsed) < len(text):
            text = collapsed
            collapsed_spinner = True

    if len(text) <= effective_limit:
        modes: dict[str, str] = dict(restored_mouse)
        if cleared_prefix:
            for match in _DEC_MODE.finditer(cleared_prefix):
                hl = match.group(2)
                for num in match.group(1).split(";"):
                    if num in _KEEP_DEC_MODES:
                        modes[num] = hl
        if inferred_alt:
            modes["1049"] = "h"
        prefix_modes = "".join(f"\x1b[?{num}h" for num, hl in modes.items() if hl == "h")
        unicode_escaped = not text.isascii() and raw_frame.isascii()
        if not prefix_modes and not trimmed_by_clear and not trimmed_by_lines and not collapsed_spinner and not unicode_escaped:
            return raw_frame
        reset_sgr = "\x1b[0m" if trimmed_by_lines else ""
        return json.dumps(["stdout", prefix_modes + reset_sgr + text], ensure_ascii=False)

    prefix = cleared_prefix + text[:-effective_limit]
    tail = text[-effective_limit:]
    esc = tail.find("\x1b")
    nl = tail.find("\n")
    candidates = [i for i in (esc, nl) if 0 <= i < 512]
    if candidates:
        cut = min(candidates)
        prefix += tail[:cut]
        tail = tail[cut:]
    modes: dict[str, str] = dict(restored_mouse)
    for match in _DEC_MODE.finditer(prefix):
        hl = match.group(2)
        for num in match.group(1).split(";"):
            if num in _KEEP_DEC_MODES:
                modes[num] = hl
    if inferred_alt:
        modes["1049"] = "h"
    active_modes = "".join(f"\x1b[?{num}h" for num, hl in modes.items() if hl == "h")
    compacted = active_modes + "\x1b[0m" + tail
    return json.dumps(["stdout", compacted], ensure_ascii=False)


def _public_url(target: str, base: str, public: str) -> str | None:
    parsed, registered = urlsplit(target), urlsplit(base)
    if (parsed.scheme, parsed.netloc.lower()) != (registered.scheme, registered.netloc.lower()):
        return None
    path = parsed.path or "/"
    if path == registered.path.rstrip("/"):
        suffix = ""
    elif path.startswith(registered.path):
        suffix = path[len(registered.path):]
    else:
        return None
    if "%2f" in suffix.lower():
        raise ValueError("Invalid Jupyter path")
    suffix = proxy_path(unquote(suffix, errors="strict"))
    return urlunsplit(("", "", public + suffix, query_without_token(parsed.query, reject=False), ""))


def _kernelspecs_json(body: bytes, response_url: str, lab: JupyterClient, public: str) -> bytes:
    try:
        model = json.loads(body)
    except ValueError:
        return body
    if not isinstance(model, dict) or not isinstance(model.get("kernelspecs"), dict):
        return body
    for spec in model["kernelspecs"].values():
        resources = spec.get("resources") if isinstance(spec, dict) else None
        if not isinstance(resources, dict):
            continue
        for key, value in list(resources.items()):
            if isinstance(value, str) and value.startswith(("/", "http://", "https://")):
                rewritten = _public_url(urljoin(response_url, value), lab.base, public)
                if rewritten:
                    resources[key] = rewritten
    return json.dumps(model, ensure_ascii=False).encode("utf-8")


def _lab_page(body: bytes, response_url: str, lab: JupyterClient, public: str) -> bytes:
    def asset(value: str) -> str:
        if not value.startswith(("/", "http://", "https://")):
            return value
        return _public_url(urljoin(response_url, value), lab.base, public) or value

    def config(match: re.Match[str]) -> str:
        page = json.loads(match[2])
        if not isinstance(page, dict):
            raise ValueError("Invalid Jupyter page config")
        page.update(token="", baseUrl=public, wsUrl="")
        # appUrl and settingsUrl are joined to baseUrl by Lab. Only full*Url
        # values have already been joined. Other paths may name files on disk.
        for key, value in page.items():
            if key.startswith("full") and key.endswith("Url") and isinstance(value, str):
                page[key] = asset(value)
        data = json.dumps(page, ensure_ascii=True).replace("<", "\\u003c")
        return match[1] + data + match[3]

    def attribute(match: re.Match[str]) -> str:
        value = html.unescape(match[3])
        rewritten = asset(value)
        if rewritten == value:
            return match[0]
        return match[1] + match[2] + html.escape(rewritten, quote=True) + match[2]

    text = _TOKEN_ATTRIBUTE.sub("", body.decode("utf-8"))
    text = _ATTRIBUTE.sub(attribute, text)
    return _CONFIG.sub(config, text).encode("utf-8")


async def _read_response(response: httpx.Response) -> bytes:
    # MockTransport can return an already-decoded in-memory Response.
    if response.is_stream_consumed:
        if len(response.content) > MAX_RESPONSE:
            raise ValueError("Response too large")
        return response.content
    encoding = response.headers.get("content-encoding", "identity").lower()
    if encoding not in {"identity", "gzip"}:
        raise ValueError("Unsupported encoding")
    decoder = zlib.decompressobj(16 + zlib.MAX_WBITS) if encoding == "gzip" else None
    body = bytearray()
    raw_size = 0
    async for chunk in response.aiter_raw():
        raw_size += len(chunk)
        if raw_size > MAX_RESPONSE:
            raise ValueError("Response too large")
        part = decoder.decompress(chunk, MAX_RESPONSE - len(body) + 1) if decoder else chunk
        if len(part) > MAX_RESPONSE - len(body):
            raise ValueError("Response too large")
        body.extend(part)
    if decoder and (not decoder.eof or decoder.unused_data):
        raise ValueError("Invalid gzip stream")
    return bytes(body)


async def _response(response: httpx.Response, lab: JupyterClient, public: str, path: str) -> Response:
    status = response.status_code
    if status == 304:
        return Response(status_code=status, headers=_PUBLIC_HEADERS)
    if status in {301, 302, 303, 307, 308}:
        target = response.headers.get("location")
        location = _public_url(urljoin(str(response.url), target), lab.base, public) if target else None
        if not location or contains_credential(unquote(location).encode(), lab.token):
            raise ValueError("Invalid redirect")
        return Response(status_code=status, headers=dict(_PUBLIC_HEADERS, Location=location))
    if not response.is_success:
        raise HTTPException(status if 400 <= status < 500 else 502, f"Jupyter returned HTTP {status}")

    headers = {k: v for k, v in response.headers.items() if k in _RESPONSE_HEADERS}
    if any(contains_credential(v.encode(), lab.token) for v in headers.values()):
        raise ValueError("Invalid response headers")
    body = b"" if response.request.method == "HEAD" or status in {204, 205} else await _read_response(response)
    mime = headers.get("content-type", "").split(";", 1)[0].lower()
    if mime == "text/html" and path.partition("/")[0] in {"", "lab", "doc"} and body:
        body = _lab_page(body, str(response.url), lab, public)
    elif mime == "application/json" and path.rstrip("/") == "api/kernelspecs" and body:
        body = _kernelspecs_json(body, str(response.url), lab, public)
    if contains_credential(body, lab.token):
        # Never delete bytes from a user's file or silently return damaged JSON.
        raise ValueError("Invalid response content")
    result = Response(body, status_code=status, headers=headers | _PUBLIC_HEADERS)
    result.headers["Cross-Origin-Resource-Policy"] = "same-origin"
    # Add a policy rather than replacing the Lab's CSP. A frame-ancestors
    # directive supersedes legacy X-Frame-Options, so keep an upstream DENY.
    deny_frame = "deny" in {v.strip().lower() for v in headers.get("x-frame-options", "").split(",")}
    result.headers.append("Content-Security-Policy", "frame-ancestors 'none'" if deny_frame else "frame-ancestors 'self'")
    return result


async def http(request: Request, lab: JupyterClient, lab_id: str, path: str) -> Response:
    try:
        encoded = checked_path(request.scope.get("raw_path", b""), path)
        query = query_without_token(request.url.query, reject=True)
    except ValueError:
        raise HTTPException(400, "Invalid Jupyter request target") from None
    body = bytearray()
    async for chunk in request.stream():
        if len(chunk) > MAX_REQUEST - len(body):
            raise HTTPException(413, "Jupyter request is too large")
        body.extend(chunk)
    target = lab.base + encoded + ("?" + query if query else "")
    headers = {k: v for k, v in request.headers.items() if k in _REQUEST_HEADERS}
    try:
        async with lab.http(timeout=30) as upstream:
            async with upstream.stream(request.method, target, headers=headers | {"accept-encoding": "identity"},
                                       content=bytes(body)) as response:
                return await _response(response, lab, prefix(lab_id), path)
    except httpx.TimeoutException:
        raise HTTPException(504, "Jupyter request timed out") from None
    except (httpx.HTTPError, ValueError, RecursionError, zlib.error):
        raise HTTPException(502, "Invalid response from Jupyter") from None
