import asyncio
import gzip
import json
import os
import sqlite3
import unittest
from unittest.mock import AsyncMock, patch

import httpx
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect
from websockets.datastructures import Headers
from websockets.exceptions import InvalidStatus
from websockets.http11 import Response

from jlab_manager.db import Database
from jlab_manager.jupyter import FixedEndpointConnect, JupyterClient, probe
from jlab_manager.security import SecretBox


ORIGIN = "http://127.0.0.1:8765"
UPSTREAM = "https://lab.invalid/user/team/"
TOKEN = "fixture-lab-token"
DIRECT_ORIGIN = "https://desk.invalid:8086"
DIRECT = {"JLAB_MANAGER_PUBLIC_ORIGIN": DIRECT_ORIGIN, "JLAB_MANAGER_ALLOWED_CLIENT_IPS": "192.0.2.25 2001:db8::25"}


class Resources(unittest.TestCase):
    def setUp(self):
        env = patch.dict(os.environ, {
            "JLAB_MANAGER_DATA": ":memory:", "JLAB_MANAGER_SECRET_KEY": "fixture-key",
            "JLAB_MANAGER_ALLOWED_CLIENT_IPS": "",
            "JLAB_MANAGER_PUBLIC_ORIGIN": "", "JLAB_MANAGER_PROXY_SECRET": "",
            "JLAB_MANAGER_TRUSTED_LAB_BASES": UPSTREAM + " " + UPSTREAM + "gpu/",
        })
        env.start()
        self.addCleanup(env.stop)
        from jlab_manager import app as module
        self.module = module
        self.calls = []
        self.respond = lambda req: httpx.Response(200, json={})

        def dispatch(request):
            self.calls.append(request)
            return self.respond(request)

        db = Database(":memory:")
        self.addCleanup(db.close)
        manager = module.Manager(db, SecretBox("fixture-key"), httpx.MockTransport(dispatch))
        mgr = patch.object(module, "manager", manager)
        mgr.start()
        self.addCleanup(mgr.stop)
        stack = patch.object(module.app, "middleware_stack", None)
        stack.start()
        self.addCleanup(stack.stop)
        module.app.state.allow_remote = False
        self.addCleanup(setattr, module.app.state, "allow_remote", False)
        self.db = db
        db.execute("INSERT INTO machines(id,display_name,created_at,updated_at) VALUES ('m','demo','','')")
        row = manager.create_lab("m", module.LabInput(display_name="demo", jupyter_url=UPSTREAM + "lab?token=" + TOKEN))
        self.lab_id = row["id"]
        self.root = "/api/v1/labs/" + self.lab_id
        self.client = self.client_for(ORIGIN, ("127.0.0.1", 1234))

    def client_for(self, origin, peer):
        client = TestClient(self.module.app, base_url=origin, client=peer,
                            headers={"Origin": origin}, follow_redirects=False)
        self.addCleanup(client.close)
        return client

    def test_terminal_contract_and_upstream_credentials(self):
        def respond(req):
            self.assertEqual(str(req.url), UPSTREAM + "api/terminals")
            self.assertEqual(req.headers["authorization"], "token " + TOKEN)
            self.assertNotIn("cookie", req.headers)
            self.assertNotIn("origin", req.headers)
            model = {"name": "1", "last_activity": "today", "extra": TOKEN}
            if req.method == "POST":
                self.assertEqual(json.loads(req.content), {})
                return httpx.Response(201, json=model, headers={"set-cookie": "leak=" + TOKEN})
            return httpx.Response(200, json=[model])
        self.respond = respond
        url = self.root + "/terminals"
        self.assertEqual(self.client.get(url).json(), [{"name": "1"}])
        response = self.client.post(url)
        self.assertEqual(response.status_code, 201)
        self.assertEqual(response.json(), {"name": "1"})
        self.assertNotIn("set-cookie", response.headers)
        self.assertEqual(len(self.calls), 2)
        self.respond = lambda req: httpx.Response(204, headers={"set-cookie": "leak=" + TOKEN})
        deleted = self.client.delete(url + "/1")
        self.assertEqual(deleted.status_code, 204)
        self.assertNotIn("set-cookie", deleted.headers)
        self.assertEqual(str(self.calls[-1].url), UPSTREAM + "api/terminals/1")
        self.assertEqual(self.calls[-1].method, "DELETE")
        self.assertEqual(self.client.delete(url + "/%2e%2e").status_code, 422)

        # Concurrent batch delete contract
        def batch_respond(req):
            if req.url.path.endswith("/terminals/z1"):
                return httpx.Response(204)
            if req.url.path.endswith("/terminals/z2"):
                return httpx.Response(404)
            return httpx.Response(500)

        self.respond = batch_respond
        batch = self.client.post(url + "/batch-delete", json={"names": ["z1", "z2", "z3", "z1"]})
        self.assertEqual(batch.status_code, 200)
        body = batch.json()
        self.assertEqual(sorted(body["deleted"]), ["z1", "z2"])
        self.assertEqual(body["failed"], ["z3"])
        self.assertEqual((body["deleted_count"], body["failed_count"]), (2, 1))
        self.assertEqual(self.client.post(url + "/batch-delete", json={"names": [".."]}).status_code, 422)
        self.assertEqual(self.client.post(url + "/batch-delete", json={"names": []}).status_code, 422)

    def test_directory_only_immediate_child_metadata(self):
        path = "my files/模型"
        def child(name, kind):
            return {"name": name, "type": kind, "path": path + "/" + name}
        children = [child("images", "directory"), child("work.py", "file"), child("run.ipynb", "notebook")]
        self.respond = lambda req: httpx.Response(200, json={
            "path": path, "type": "directory", "content": [
                *[dict(c, content=TOKEN, custom=TOKEN) for c in children],
                child("x/y", "file"), child("%2e%2e", "directory"), child("v", "other"),
                {"name": "elsewhere", "type": "file", "path": "outside/elsewhere"},
            ],
        })
        res = self.client.get(self.root + "/directory", params={"path": path})
        self.assertEqual(res.json(), {"path": path, "entries": children})
        self.assertEqual(str(self.calls[-1].url), UPSTREAM + "api/contents/my%20files/%E6%A8%A1%E5%9E%8B?type=directory&content=1")
        self.respond = lambda req: httpx.Response(200, json={"type": "file", "path": path, "content": TOKEN})
        res = self.client.get(self.root + "/directory", params={"path": path})
        self.assertEqual(res.status_code, 400)
        self.assertNotIn(TOKEN, res.text)

    def test_files_are_untitled_in_requested_parent(self):
        for kind, ext in [("file", ".py"), ("file", ".txt"), ("file", None), ("directory", None), ("notebook", None)]:
            with self.subTest(kind=kind, ext=ext):
                path = "" if ext is None else "my dir"
                body = {"type": kind}
                if ext:
                    body["ext"] = ext
                name = "Untitled" + (ext or "")
                row = {"name": name, "path": f"{path}/{name}" if path else name, "type": kind}
                self.respond = lambda req: httpx.Response(201, json=dict(row, content=TOKEN))
                res = self.client.post(self.root + "/files", json=dict(path=path, **body))
                self.assertEqual(res.status_code, 201)
                self.assertEqual(res.json(), row)
                self.assertEqual(json.loads(self.calls[-1].content), body)
                self.assertEqual(str(self.calls[-1].url), UPSTREAM + "api/contents/" + ("my%20dir" if path else ""))

    def test_reject_unsafe_paths_and_unsupported_creations_without_upstream(self):
        for path in ["/x", "//elsewhere.invalid", "https://elsewhere.invalid", "..", "a/./b", "x/../y",
                     "a//b", "a/", "a\\b", "%2F", "%252e%252e", "x?token=y", "z#f", "a\x00b"]:
            with self.subTest(path=path):
                self.assertEqual(self.client.get(self.root + "/directory", params={"path": path}).status_code, 422)
                self.assertEqual(self.client.post(self.root + "/files", json={"type": "file", "path": path}).status_code, 422)
        for extra in [{"type": "script"}, {"type": "file", "ext": ".sh"}, {"type": "directory", "ext": ".py"},
                      {"type": "file", "name": "picked.py"}, {"type": "file", "content": TOKEN}]:
            res = self.client.post(self.root + "/files", json=dict(path="", **extra))
            self.assertEqual(res.status_code, 422)
            self.assertNotIn(TOKEN, res.text)
        self.assertEqual(self.client.get("/api/v1/labs/missing/terminals").status_code, 404)
        self.assertEqual(self.calls, [])

    def test_upload_file_single_and_chunked_via_jupyter_contents(self):
        import base64 as _b64

        raw = b"\x00\x01hello-upload\xff\n"
        path = "my dir/data.bin"
        row = {"name": "data.bin", "path": path, "type": "file"}
        self.respond = lambda req: httpx.Response(201, json=dict(row, content=TOKEN))
        res = self.client.put(self.root + "/files/upload", params={"path": path}, content=raw)
        self.assertEqual(res.status_code, 200)
        self.assertEqual(res.json(), row)
        self.assertEqual(str(self.calls[-1].url), UPSTREAM + "api/contents/my%20dir/data.bin")
        sent = json.loads(self.calls[-1].content)
        self.assertEqual(sent, {"type": "file", "format": "base64", "content": _b64.b64encode(raw).decode("ascii")})

        # Empty 0-byte file
        empty_row = {"name": "empty.txt", "path": "empty.txt", "type": "file"}
        self.respond = lambda req: httpx.Response(201, json=empty_row)
        res_empty = self.client.put(self.root + "/files/upload", params={"path": "empty.txt"}, content=b"")
        self.assertEqual(res_empty.status_code, 200)
        self.assertEqual(json.loads(self.calls[-1].content)["content"], "")

        # Chunked upload (1, 2, -1) including .ipynb returning type "notebook"
        nb_row = {"name": "demo.ipynb", "path": "demo.ipynb", "type": "notebook"}
        self.respond = lambda req: httpx.Response(200, json=nb_row)
        for chunk_idx, payload in [(1, b"part1"), (2, b"part2"), (-1, b"part3")]:
            res_c = self.client.put(
                self.root + "/files/upload",
                params={"path": "demo.ipynb", "chunk": chunk_idx},
                content=payload,
            )
            self.assertEqual(res_c.status_code, 200)
            self.assertEqual(res_c.json(), nb_row)
            sent_c = json.loads(self.calls[-1].content)
            self.assertEqual(sent_c["chunk"], chunk_idx)
            self.assertEqual(_b64.b64decode(sent_c["content"]), payload)

        # Reject unsafe paths, invalid chunks, and oversized chunks before hitting upstream
        calls_before = len(self.calls)
        for bad_path in ["/x", "..", "a/../b", "a//b", "a/", "x?token=y"]:
            self.assertEqual(self.client.put(self.root + "/files/upload", params={"path": bad_path}, content=b"x").status_code, 422)
        for bad_chunk in [0, -2]:
            self.assertEqual(self.client.put(self.root + "/files/upload", params={"path": "a.txt", "chunk": bad_chunk}, content=b"x").status_code, 422)
        too_big = b"x" * (6 * 1024 * 1024 + 1)
        self.assertEqual(self.client.put(self.root + "/files/upload", params={"path": "big.bin"}, content=too_big).status_code, 413)
        self.assertEqual(len(self.calls), calls_before)

    def test_redirection_and_upstream_errors_are_sanitized(self):
        for status, expected in [(307, 502), (401, 401), (403, 403), (404, 404), (500, 502)]:
            with self.subTest(status=status):
                self.respond = lambda req: httpx.Response(status, headers={"Location": "https://elsewhere.invalid/?token=" + TOKEN}, text=TOKEN)
                before = len(self.calls)
                res = self.client.post(self.root + "/terminals")
                self.assertEqual(res.status_code, expected)
                self.assertEqual(len(self.calls), before + 1)
                self.assertNotIn(TOKEN, res.text)
                self.assertNotIn("location", res.headers)
        def timeout(req):
            raise httpx.ReadTimeout(TOKEN, request=req)
        self.respond = timeout
        res = self.client.get(self.root + "/terminals")
        self.assertEqual(res.status_code, 504)
        self.assertNotIn(TOKEN, res.text)

    def test_open_redirects_to_registered_file_without_login_or_extra_slash(self):
        suffix = "lab/workspaces/demo/tree/my%20file.ipynb"
        row = self.module.manager.create_lab("m", self.module.LabInput(
            display_name="docs", jupyter_url=UPSTREAM + suffix + "?token=" + TOKEN))
        view = self.module.manager.lab_view(row)
        fresh = self.client_for(ORIGIN, ("127.0.0.1", 1235))
        fresh.headers.clear()
        self.assertTrue(view["launch_url"] == view["open_url"])
        launch = fresh.get(view["open_url"])
        self.assertEqual(launch.status_code, 307)
        self.assertTrue(launch.headers["location"] == view["embed_url"] == view["proxy_url"] + suffix)
        self.assertFalse(self.calls)
        self.respond = lambda req: httpx.Response(200, text="workspace")
        self.assertEqual(fresh.get(launch.headers["location"]).text, "workspace")
        self.assertTrue(str(self.calls[0].url) == UPSTREAM + suffix)
        self.assertTrue(self.calls[0].headers.get("authorization") == "token " + TOKEN)

    def test_same_origin_requires_explicit_exact_base_trust(self):
        with patch.object(self.module.manager, "trusted_bases", frozenset({UPSTREAM + "gpu/"})):
            view = self.module.manager.lab_view(self.db.lab(self.lab_id))
            self.assertIsNone(view["embed_url"])
            self.assertIsNone(view["proxy_url"])
            path = f"/jupyter/{self.lab_id}/lab"
            for url in [view["open_url"], path]:
                res = self.client.get(url)
                self.assertEqual(res.status_code, 403)
                self.assertNotIn("location", res.headers)
            with patch.object(JupyterClient, "proxy_socket") as connect, self.assertRaises(WebSocketDisconnect):
                with self.client.websocket_connect(ORIGIN.replace("http", "ws", 1) + path):
                    pass
            connect.assert_not_called()
            self.assertFalse(self.calls)

    def test_native_proxy_only_embeds_for_manager_origin(self):
        path = f"/jupyter/{self.lab_id}/lab"
        del self.client.headers["origin"]
        for site in ("same-site", "cross-site"):
            for mode, dest in (("navigate", "iframe"), ("no-cors", "script")):
                with self.subTest(site=site, dest=dest):
                    res = self.client.get(path, headers={"Sec-Fetch-Site": site, "Sec-Fetch-Mode": mode,
                                                         "Sec-Fetch-Dest": dest})
                    self.assertEqual(res.status_code, 403)
        self.assertFalse(self.calls)
        for site, dest in (("same-origin", "iframe"), ("none", "document"), ("cross-site", "document")):
            with self.subTest(site=site, dest=dest):
                res = self.client.get(path, headers={"Sec-Fetch-Site": site, "Sec-Fetch-Mode": "navigate",
                                                     "Sec-Fetch-Dest": dest})
                self.assertEqual(res.status_code, 200)
        self.assertEqual(len(self.calls), 3)

    def test_native_proxy_preserves_stricter_upstream_frame_policy(self):
        path = f"/jupyter/{self.lab_id}/lab"
        for headers, expected in [({}, "'self'"), ({"x-frame-options": "DENY"}, "'none'"),
                                  ({"content-security-policy": "frame-ancestors 'none'; object-src 'none'"}, "'self'")]:
            with self.subTest(headers=headers):
                self.respond = lambda req: httpx.Response(200, headers=headers)
                res = self.client.get(path)
                self.assertEqual(res.status_code, 200)
                self.assertEqual(res.headers["cross-origin-resource-policy"], "same-origin")
                policies = res.headers.get_list("content-security-policy")
                self.assertIn(f"frame-ancestors {expected}", policies)
                for key, value in headers.items():
                    self.assertIn(value, res.headers.get_list(key))

    def test_native_proxy_never_returns_upstream_credentials_or_damaged_files(self):
        path = f"/jupyter/{self.lab_id}/files/result.bin"
        for status, headers, body, expected in [
            (200, {}, b"file-" + TOKEN.encode(), 502),
            (200, {"content-type": "application/json"}, json.dumps({"value": TOKEN}).encode(), 502),
            (200, {"content-disposition": "attachment; filename=" + TOKEN}, b"abc", 502),
            (200, {"x-private": TOKEN, "refresh": "0;url=/elsewhere"}, b"abc", 200),
            (307, {"location": UPSTREAM + "lab?next=" + TOKEN}, b"", 502),
            (302, {"location": UPSTREAM + TOKEN}, b"", 502),
            (307, {"location": UPSTREAM + "%2e%2e/other"}, b"", 502),
            (307, {"location": UPSTREAM + "lab"}, TOKEN.encode(), 307),
            (401, {"www-authenticate": TOKEN}, b"private diagnostic", 401),
            (500, {"x-error": TOKEN}, TOKEN.encode(), 502),
        ]:
            with self.subTest(status=status, expected=expected):
                self.respond = lambda req: httpx.Response(status, headers=headers, content=body)
                res = self.client.get(path)
                self.assertEqual(res.status_code, expected)
                self.assertFalse(TOKEN.encode() in res.content or b"private diagnostic" in res.content)
                self.assertFalse(any(TOKEN in value for value in res.headers.values()))
                self.assertTrue({"refresh", "www-authenticate", "x-private"}.isdisjoint(res.headers))
        body = b'\xff\x00<a href="/user/team/lab">file bytes</a>'
        self.respond = lambda req: httpx.Response(200, content=body, headers={"content-type": "text/html"})
        self.assertEqual(self.client.get(path).content, body)

    def test_native_proxy_applies_limits_during_reads(self):
        class Stream(httpx.AsyncByteStream):
            async def __aiter__(self):
                yield gzip.compress(b"a" * 4096)
                raise AssertionError("read past the limit")

        path = f"/jupyter/{self.lab_id}/api/test"
        with patch("jlab_manager.proxy.MAX_REQUEST", 64), patch("jlab_manager.proxy.MAX_RESPONSE", 64):
            self.assertEqual(self.client.post(path, content=b"a" * 65).status_code, 413)
            self.assertFalse(self.calls)
            self.respond = lambda req: httpx.Response(200, headers={"content-encoding": "gzip"}, stream=Stream())
            self.assertEqual(self.client.get(path).status_code, 502)

    def test_native_socket_failed_handshake_is_generic(self):
        with patch.object(JupyterClient, "proxy_socket", side_effect=OSError(TOKEN)):
            with self.assertRaises(WebSocketDisconnect) as exc:
                with self.client.websocket_connect(ORIGIN.replace("http", "ws", 1) + f"/jupyter/{self.lab_id}/events"):
                    pass
            self.assertEqual(exc.exception.code, 1011)
            self.assertFalse(exc.exception.reason)

    def test_same_origin_lab_proxy_authenticates_and_rewrites_html(self):
        proxy = f"/jupyter/{self.lab_id}/"
        html_body = (
            '<html data-jupyter-api-token="' + TOKEN + '">'
            '<script id="jupyter-config-data" type="application/json">'
            + json.dumps({"baseUrl": "/user/team/", "wsUrl": "wss://lab.invalid/user/team/",
                          "token": TOKEN, "fullStaticUrl": UPSTREAM + "static/app.js",
                          "fullMathjaxUrl": "https://elsewhere.invalid/app.js",
                          "appUrl": "/lab", "preferredPath": "/"}) + '</script>'
            '<a href="/user/team/lab/tree/demo?token=' + TOKEN + '">open</a>'
            '</html>'
        ).encode()

        def respond(request):
            self.assertEqual(request.method, "GET")
            self.assertTrue(str(request.url) == UPSTREAM)
            self.assertTrue(request.headers.get("authorization") == "token " + TOKEN)
            self.assertEqual(request.headers["host"], "lab.invalid")
            self.assertTrue({"cookie", "origin", "referer", "x-jlab-manager-proxy-key"}.isdisjoint(request.headers))
            return httpx.Response(
                200,
                content=gzip.compress(html_body),
                headers={
                    "content-type": "text/html; charset=utf-8",
                    "set-cookie": "jupyter=leak-" + TOKEN,
                    "content-encoding": "gzip",
                },
            )

        self.respond = respond
        response = self.client.get(proxy, headers={"Cookie": "manager=fixture", "Referer": ORIGIN + "/",
                                                   "Authorization": "Bearer unrelated-browser-credential",
                                                   "X-JLab-Manager-Proxy-Key": "fixture-gateway-header"})
        self.assertEqual(response.status_code, 200)
        self.assertFalse(TOKEN.encode() in response.content, "credential in document")
        page = json.loads(response.text.partition('application/json">')[2].partition('</script>')[0])
        self.assertTrue(page["token"] == "")
        self.assertEqual((page["baseUrl"], page["wsUrl"], page["appUrl"], page["preferredPath"]),
                         (proxy, "", "/lab", "/"))
        self.assertNotIn("data-jupyter-api-token", response.text)
        self.assertIn(f"/jupyter/{self.lab_id}/", response.text)
        self.assertIn(f"/jupyter/{self.lab_id}/static/app.js", response.text)
        self.assertIn("https://elsewhere.invalid/app.js", response.text)
        self.assertNotIn("set-cookie", response.headers)
        self.assertNotIn("content-encoding", response.headers)
        self.assertEqual(response.headers["referrer-policy"], "no-referrer")

    def test_same_origin_lab_proxy_rewrites_internal_redirect_and_rejects_external(self):
        def redirect(request):
            self.assertEqual(str(request.url), UPSTREAM + "lab/")
            return httpx.Response(
                307,
                headers={"Location": "/user/team/lab/?next=1&token=" + TOKEN},
            )

        self.respond = redirect
        response = self.client.get(f"/jupyter/{self.lab_id}/lab/")
        self.assertEqual(response.status_code, 307)
        self.assertEqual(response.headers["location"], f"/jupyter/{self.lab_id}/lab/?next=1")
        self.assertNotIn(TOKEN, response.headers["location"])

        self.respond = lambda request: httpx.Response(
            307, headers={"Location": "https://elsewhere.invalid/?token=" + TOKEN}
        )
        response = self.client.get(f"/jupyter/{self.lab_id}/lab/")
        self.assertEqual(response.status_code, 502)
        self.assertNotIn(TOKEN, response.text)
        self.assertNotIn("location", response.headers)

    def test_same_origin_lab_proxy_rejects_tokens_and_traversal(self):
        self.respond = lambda request: httpx.Response(200, text="unexpected")
        for url in [
            f"/jupyter/{self.lab_id}/api/kernels?token={TOKEN}",
            f"/jupyter/{self.lab_id}/%2e%2e/api/status",
            f"/jupyter/{self.lab_id}/api/%252fstatus",
        ]:
            with self.subTest(url=url):
                response = self.client.get(url)
                self.assertEqual(response.status_code, 400)
        self.assertEqual(self.calls, [])

    def test_same_origin_lab_proxy_supports_named_server_base(self):
        named = self.module.manager.create_lab(
            "m",
            self.module.LabInput(
                display_name="named",
                jupyter_url="https://lab.invalid/user/team/gpu/lab",
            ),
        )

        def respond(request):
            self.assertEqual(str(request.url), "https://lab.invalid/user/team/gpu/api/status")
            self.assertNotIn("authorization", request.headers)
            return httpx.Response(200, json={"ok": True})

        self.respond = respond
        response = self.client.get(f"/jupyter/{named['id']}/api/status")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json(), {"ok": True})
        self.assertEqual(
            self.module.manager.lab_view(named)["embed_url"],
            f"/jupyter/{named['id']}/lab",
        )

    def test_same_origin_lab_proxy_forwards_binary_kernel_frames(self):
        received = []

        class Socket:
            async def __aenter__(self):
                self.queue = asyncio.Queue()
                return self

            async def __aexit__(self, *exc):
                pass

            async def send(self, frame):
                received.append(frame)
                await self.queue.put(b"binary-response")

            def __aiter__(self):
                return self

            async def __anext__(self):
                return await self.queue.get()

        socket = Socket()
        socket.subprotocol = "v1.kernel.websocket.jupyter.org"
        with patch("jlab_manager.jupyter.FixedEndpointConnect", return_value=socket) as connect:
            path = "api/kernels/kernel%20one/channels?session_id=s1"
            url = ORIGIN.replace("http", "ws", 1) + f"/jupyter/{self.lab_id}/" + path
            with self.client.websocket_connect(url, subprotocols=[socket.subprotocol]) as session:
                self.assertEqual(session.accepted_subprotocol, socket.subprotocol)
                session.send_bytes(b"binary-request")
                self.assertEqual(session.receive_bytes(), b"binary-response")
            args, kwargs = connect.call_args
            self.assertTrue(args == (UPSTREAM.replace("https", "wss", 1) + path,))
            self.assertTrue(kwargs["additional_headers"] == {"Authorization": "token " + TOKEN})
            self.assertEqual(kwargs["subprotocols"], [socket.subprotocol])
            self.assertIsNone(kwargs["proxy"])
        self.assertEqual(received, [b"binary-request"])

    def test_same_origin_lab_proxy_websocket_rejects_token_query(self):
        with patch.object(JupyterClient, "proxy_socket") as connect:
            url = ORIGIN.replace("http", "ws", 1) + f"/jupyter/{self.lab_id}/api/kernels/kid/channels?token={TOKEN}"
            with self.assertRaises(WebSocketDisconnect):
                with self.client.websocket_connect(url):
                    pass
            connect.assert_not_called()

    def test_default_trusts_registered_labs_unless_restricted(self):
        with patch.dict(os.environ, {"JLAB_MANAGER_TRUSTED_LAB_BASES": ""}):
            open_mgr = self.module.Manager(self.db, SecretBox("fixture-key"))
            self.assertIsNone(open_mgr.trusted_bases)
            self.assertIsNotNone(open_mgr.lab_view(self.db.lab(self.lab_id))["proxy_url"])
        with patch.dict(os.environ, {"JLAB_MANAGER_TRUSTED_LAB_BASES": "none"}):
            closed_mgr = self.module.Manager(self.db, SecretBox("fixture-key"))
            self.assertEqual(closed_mgr.trusted_bases, frozenset())
            self.assertIsNone(closed_mgr.lab_view(self.db.lab(self.lab_id))["proxy_url"])

    def test_kernelspecs_proxy_rewrites_root_relative_logos(self):
        self.respond = lambda req: httpx.Response(200, json={
            "default": "python3",
            "kernelspecs": {
                "python3": {
                    "name": "python3",
                    "resources": {"logo-svg": "/user/team/kernelspecs/python3/logo-svg.svg"},
                }
            },
        })
        res = self.client.get(f"/jupyter/{self.lab_id}/api/kernelspecs")
        self.assertEqual(res.status_code, 200)
        logo = res.json()["kernelspecs"]["python3"]["resources"]["logo-svg"]
        self.assertEqual(logo, f"/jupyter/{self.lab_id}/kernelspecs/python3/logo-svg.svg")

    def test_terminal_proxy_ws_redacts_token_without_disconnect_loop(self):
        class TermSocket:
            subprotocol = None
            async def __aenter__(self):
                return self
            async def __aexit__(self, *exc):
                pass
            def __aiter__(self):
                return self._frames()
            async def _frames(self):
                yield f'["stdout","url?token={TOKEN}\\r\\n"]'

        with patch("jlab_manager.jupyter.FixedEndpointConnect", return_value=TermSocket()):
            ws_url = ORIGIN.replace("http", "ws", 1) + f"/jupyter/{self.lab_id}/terminals/websocket/167"
            with self.client.websocket_connect(ws_url) as session:
                msg = session.receive_text()
                self.assertNotIn(TOKEN, msg)
                self.assertIn("[REDACTED]", msg)

    def test_probe_falls_back_to_api_endpoint_for_jupyter_server_2_version(self):
        def respond(request):
            if request.url.path.endswith("/api"):
                return httpx.Response(200, json={"version": "2.21.0"})
            return httpx.Response(200, json={})
        result = asyncio.run(probe(UPSTREAM, TOKEN, transport=httpx.MockTransport(respond)))
        self.assertEqual(result.status, "online")
        self.assertEqual(result.version, "2.21.0")

    def test_workspace_terminals_prioritizes_open_lab_terminals(self):
        def respond(request):
            if request.url.path.endswith("/api/terminals"):
                return httpx.Response(200, json=[
                    {"name": "1", "last_activity": "2026-09-17T02:00:00Z"},
                    {"name": "130", "last_activity": "2026-12-09T09:00:00Z"},
                    {"name": "165", "last_activity": "2026-12-09T10:00:00Z"},
                ])
            if request.url.path.endswith("/lab/api/workspaces"):
                return httpx.Response(200, json={
                    "workspaces": {
                        "values": [
                            {
                                "metadata": {"id": "auto-S", "last_modified": "2026-09-11T09:00:00Z"},
                                "data": {
                                    "layout-restorer:data": {
                                        "main": {"dock": {"type": "tab-area", "widgets": ["terminal:1"]}}
                                    },
                                    "terminal:1": {"data": {"name": "1"}},
                                },
                            },
                            {
                                "metadata": {"id": "default", "last_modified": "2026-12-09T10:00:00Z"},
                                "data": {
                                    "layout-restorer:data": {
                                        "main": {
                                            "current": "terminal:165",
                                            "dock": {"type": "tab-area", "widgets": ["terminal:165", "terminal:130"]},
                                        }
                                    }
                                },
                            },
                        ]
                    }
                })
            return httpx.Response(404)

        self.respond = respond
        res = self.client.get(self.root + "/terminals", params={"include_workspace": "1"})
        self.assertEqual(res.status_code, 200)
        body = res.json()
        self.assertTrue(body["has_workspace"])
        self.assertEqual(body["current"], "165")
        self.assertEqual([i["name"] for i in body["items"]], ["165", "130", "1"])
        self.assertEqual([i["open_in_lab"] for i in body["items"]], [True, True, False])

    def test_file_content_read_and_save_contract(self):
        def respond(request):
            if request.method == "GET":
                return httpx.Response(200, json={
                    "type": "file", "format": "text", "writable": True,
                    "last_modified": "2026-12-09T10:00:00Z", "content": "print(42)\n",
                })
            body = json.loads(request.content)
            self.assertEqual(body, {"type": "file", "format": "text", "content": "print(99)\n"})
            return httpx.Response(200, json={"writable": True, "last_modified": "2026-12-09T10:01:00Z"})

        self.respond = respond
        read = self.client.get(self.root + "/content", params={"path": "experiments/train.py"})
        self.assertEqual(read.status_code, 200)
        self.assertEqual(read.json()["content"], "print(42)\n")
        saved = self.client.put(self.root + "/content", json={"path": "experiments/train.py", "content": "print(99)\n"})
        self.assertEqual(saved.status_code, 200)

    def test_rename_lab_does_not_reset_status_or_reprobe(self):
        self.db.execute("UPDATE labs SET status = 'online' WHERE id = ?", (self.lab_id,))
        self.calls.clear()
        with patch.object(self.module, "reprobe_lab") as reprobe:
            res = self.client.patch(self.root, json={"display_name": "Renamed GPU Lab"})
        self.assertEqual(res.status_code, 200)
        self.assertEqual(res.json()["display_name"], "Renamed GPU Lab")
        self.assertEqual(res.json()["status"], "online")
        reprobe.assert_not_called()
        self.assertEqual(self.calls, [])

    def test_endpoint_change_drops_old_token(self):
        same = self.client.patch(self.root, json={"jupyter_url": UPSTREAM + "lab/tree/demo"})
        self.assertEqual(same.status_code, 200)
        self.assertEqual(same.json()["base_url"], UPSTREAM)
        self.assertNotIn(TOKEN, same.text)
        self.assertTrue(all(req.headers.get("authorization") == "token " + TOKEN for req in self.calls))
        for dest in ["https://lab.invalid/other/lab", "http://different.invalid/lab"]:
            self.client.patch(self.root, json={"token": TOKEN})
            self.calls.clear()
            res = self.client.patch(self.root, json={"jupyter_url": dest})
            self.assertEqual(res.status_code, 200)
            self.client.get(self.root + "/terminals")
            self.assertGreater(len(self.calls), 1)
            self.assertTrue(all("authorization" not in req.headers for req in self.calls))

    def test_invalid_first_registration_has_no_partial_machine_or_secret_echo(self):
        payload = {"display_name": "new", "lab": {"display_name": "one", "jupyter_url": "https://lab.invalid/%2e%2e/lab?token=" + TOKEN}}
        res = self.client.post("/api/v1/machines", json=payload)
        self.assertEqual(res.status_code, 422)
        self.assertNotIn(TOKEN, res.text)
        self.assertEqual(len(self.db.machines()), 1)
        self.assertEqual(self.calls, [])

    def test_direct_machine_creation_returns_pending_lab_and_queues_probe(self):
        payload = {
            "display_name": "new machine",
            "host": "new.invalid",
            "note": "fixture",
            "lab": {
                "display_name": "new lab",
                "jupyter_url": "https://new.invalid/lab?token=direct-secret",
            },
        }
        with patch.object(self.module, "run_registration_probe", new_callable=AsyncMock) as probe:
            response = self.client.post("/api/v1/machines", json=payload)

        self.assertEqual(response.status_code, 201)
        self.assertNotIn("direct-secret", response.text)
        body = response.json()
        self.assertEqual(body["display_name"], "new machine")
        self.assertEqual(len(body["labs"]), 1)
        lab = body["labs"][0]
        self.assertEqual(lab["observed"]["state"], "pending")
        self.assertEqual(body["machine_count"], 1)
        self.assertEqual(body["gpu_count"], 0)
        probe.assert_awaited_once_with(self.module.manager, lab["id"])
        self.assertEqual(self.calls, [])
        stored = self.db.lab(lab["id"])
        self.assertIsNotNone(stored)
        self.assertEqual(
            stored["probe_generation"],
            self.db.connection.execute(
                "SELECT probe_generation FROM lab_observations WHERE lab_id = ?",
                (lab["id"],),
            ).fetchone()["probe_generation"],
        )

    def test_direct_lab_creation_returns_pending_lab_and_queues_probe(self):
        payload = {
            "display_name": "second lab",
            "jupyter_url": "https://lab.invalid/second/lab?token=lab-secret",
        }
        with patch.object(self.module, "run_registration_probe", new_callable=AsyncMock) as probe:
            response = self.client.post("/api/v1/machines/m/labs", json=payload)

        self.assertEqual(response.status_code, 201)
        self.assertNotIn("lab-secret", response.text)
        body = response.json()
        self.assertEqual(body["machine_id"], "m")
        self.assertEqual(body["observed"]["state"], "pending")
        probe.assert_awaited_once_with(self.module.manager, body["id"])
        self.assertEqual(self.calls, [])

    def test_direct_machine_creation_rejects_manual_hardware_fields_without_writing(self):
        payload = {
            "display_name": "should fail",
            "machine_count": 4,
            "gpu_count": 32,
            "lab": {
                "display_name": "new lab",
                "jupyter_url": "https://new.invalid/lab",
            },
        }
        response = self.client.post("/api/v1/machines", json=payload)
        self.assertEqual(response.status_code, 422)
        self.assertNotIn("should fail", response.text)
        self.assertEqual(len(self.db.machines()), 1)
        self.assertEqual(self.calls, [])

    def test_direct_machine_creation_rejects_invalid_token_without_writing(self):
        payload = {
            "display_name": "should fail",
            "lab": {
                "display_name": "new lab",
                "jupyter_url": "https://new.invalid/lab",
                "token": "bad\nsecret",
            },
        }
        response = self.client.post("/api/v1/machines", json=payload)
        self.assertEqual(response.status_code, 422)
        self.assertNotIn("bad", response.text)
        self.assertEqual(len(self.db.machines()), 1)
        self.assertEqual(self.calls, [])

    def test_direct_machine_creation_rolls_back_machine_when_lab_insert_fails(self):
        payload = {
            "display_name": "atomic machine",
            "lab": {
                "display_name": "atomic lab",
                "jupyter_url": "https://atomic.invalid/lab",
            },
        }
        original = self.module.manager._insert_lab
        with patch.object(
            self.module.manager,
            "_insert_lab",
            side_effect=sqlite3.IntegrityError("fixture failure"),
        ):
            response = self.client.post("/api/v1/machines", json=payload)
        self.assertEqual(response.status_code, 503)
        self.assertEqual(len(self.db.machines()), 1)
        self.assertEqual(self.db.connection.execute("SELECT COUNT(*) FROM machine_aliases").fetchone()[0], 0)
        self.assertEqual(self.db.connection.execute("SELECT COUNT(*) FROM labs").fetchone()[0], 1)
        self.assertEqual(self.calls, [])
        self.assertIsNotNone(original)

    def test_url_only_registration_route_persists_credential_without_echoing_it(self):
        url = "https://register.invalid/user/alice/lab?token=route-secret"
        response = self.client.post("/api/v1/register", json={"jupyter_url": url})
        self.assertEqual(response.status_code, 200)
        self.assertNotIn("route-secret", response.text)
        body = response.json()
        self.assertIn("machine", body)
        self.assertIn("lab_id", body)
        self.assertEqual(len(self.db.machines()), 2)
        lab = self.db.lab(body["lab_id"])
        self.assertIsNotNone(lab)
        self.assertEqual(self.module.manager.secrets.open(lab["token_ciphertext"]), "route-secret")

        before = len(self.db.machines())
        rejected = self.client.post("/api/v1/register", json={"jupyter_url": url, "extra": "rejected"})
        self.assertEqual(rejected.status_code, 422)
        self.assertNotIn("route-secret", rejected.text)
        self.assertEqual(len(self.db.machines()), before)

    def test_url_registration_can_target_current_machine(self):
        payload = {
            "jupyter_url": "https://another.invalid/user/alice/lab?token=context-secret",
            "machine_id": "m",
        }
        with patch("jlab_manager.registration.run_registration_probe", new_callable=AsyncMock) as probe:
            response = self.client.post("/api/v1/register", json=payload)

        self.assertEqual(response.status_code, 200)
        self.assertNotIn("context-secret", response.text)
        body = response.json()
        self.assertEqual(body["machine"]["id"], "m")
        self.assertEqual(self.db.lab(body["lab_id"])["machine_id"], "m")
        probe.assert_awaited_once_with(self.module.manager, body["lab_id"])

    def test_url_registration_rejects_missing_machine_without_writing(self):
        payload = {
            "jupyter_url": "https://missing.invalid/lab?token=missing-secret",
            "machine_id": "does-not-exist",
        }
        before = len(self.db.labs("m"))
        response = self.client.post("/api/v1/register", json=payload)

        self.assertEqual(response.status_code, 404)
        self.assertNotIn("missing-secret", response.text)
        self.assertEqual(len(self.db.machines()), 1)
        self.assertEqual(len(self.db.labs("m")), before)
        self.assertEqual(self.calls, [])

    def test_preferences_follow_lab_ownership_and_deletion(self):
        self.assertEqual(
            self.client.put("/api/v1/preferences", json={"lab_id": self.lab_id}).json(),
            {"machine_id": "m", "lab_id": self.lab_id, "term_scrollback": 5000},
        )
        self.assertEqual(
            self.client.put("/api/v1/preferences", json={"term_scrollback": 10000}).json(),
            {"machine_id": "m", "lab_id": self.lab_id, "term_scrollback": 10000},
        )
        other = self.db.execute(
            "INSERT INTO machines(id,display_name,created_at,updated_at) VALUES ('other','other','','')"
        )
        self.assertEqual(other.rowcount, 1)
        response = self.client.put("/api/v1/preferences", json={"machine_id": "other", "lab_id": self.lab_id})
        self.assertEqual(response.status_code, 400)
        response = self.client.put("/api/v1/preferences", json={"machine_id": ""})
        self.assertEqual(response.status_code, 422)

        response = self.client.delete(self.root)
        self.assertEqual(response.status_code, 204)
        self.assertEqual(self.client.get("/api/v1/preferences").json(), {"machine_id": "m", "lab_id": None, "term_scrollback": 10000})
        response = self.client.delete("/api/v1/machines/m")
        self.assertEqual(response.status_code, 204)
        self.assertEqual(self.client.get("/api/v1/preferences").json(), {"machine_id": None, "lab_id": None, "term_scrollback": 10000})

    def test_all_writes_require_manager_origin(self):
        writes = [("POST", "/api/v1/machines"), ("PATCH", "/api/v1/machines/m"), ("DELETE", "/api/v1/machines/m"),
                  ("POST", "/api/v1/machines/m/labs"), ("PATCH", self.root), ("DELETE", self.root),
                  ("POST", self.root + "/probe"), ("POST", self.root + "/terminals"),
                  ("POST", self.root + "/terminals/batch-delete"),
                  ("PUT", self.root + "/terminals/1/alias"),
                  ("POST", self.root + "/files"), ("PUT", self.root + "/files/upload?path=a.txt"), ("PUT", "/api/v1/preferences"),
                  ("PUT", "/api/v1/machines/order"),
                  ("PUT", "/api/v1/workspace"),
                  ("POST", "/api/v1/presets"), ("PATCH", "/api/v1/presets/p1"), ("DELETE", "/api/v1/presets/p1")]
        del self.client.headers["origin"]
        for method, url in writes:
            with self.subTest(method=method, url=url):
                for headers in [{}, {"Origin": "null"}, {"Origin": "https://foreign.invalid"},
                                {"Origin": "http://127.0.0.1:4321"}]:
                    self.assertEqual(self.client.request(method, url, headers=headers).status_code, 403)
        self.assertIsNotNone(self.db.lab(self.lab_id))
        self.assertEqual(self.calls, [])

    def test_api_requires_loopback_peer_and_host(self):
        for origin, peer in [(ORIGIN, "192.0.2.10"), ("http://rebound.invalid", "127.0.0.1")]:
            client = self.client_for(origin, (peer, 1234))
            for url in ["/api/health", "/api/v1/export", self.root + "/terminals", self.root + "/open"]:
                self.assertEqual(client.get(url, headers={"x-forwarded-for": "127.0.0.1"}).status_code, 403)
                self.assertEqual(client.get(url).status_code, 403)
        self.assertEqual(self.calls, [])

    def test_authenticated_reverse_proxy_is_explicit(self):
        origin = "https://desk.invalid"
        with patch.dict(os.environ, {"JLAB_MANAGER_PUBLIC_ORIGIN": origin, "JLAB_MANAGER_PROXY_SECRET": "test-proxy-key"}):
            local = self.client_for(origin, ("127.0.0.1", 1234))
            remote = self.client_for(origin, ("192.0.2.25", 1234))
            self.assertEqual(local.get("/api/v1/export").status_code, 403)
            headers = {"X-JLab-Manager-Proxy-Key": "test-proxy-key"}
            self.assertEqual(remote.get("/api/v1/export", headers=headers).status_code, 403)
            self.assertEqual(local.get("/api/v1/export", headers=headers).status_code, 200)
            self.assertEqual(local.put("/api/v1/preferences", json={}, headers=dict(headers, Origin="https://foreign.invalid")).status_code, 403)

    def test_direct_https_from_allowed_client_never_challenges(self):
        with patch.dict(os.environ, DIRECT):
            remote = self.client_for(DIRECT_ORIGIN, ("192.0.2.25", 1234))
            del remote.headers["origin"]  # like opening the site from the address bar
            self.assertNotIn("authorization", remote.headers)
            for path, expected in [("/", 200), ("/app.js", 200), ("/api/v1/bootstrap", 200),
                                   (self.root + "/open", 307), (f"/jupyter/{self.lab_id}/lab", 200)]:
                response = remote.get(path)
                self.assertEqual(response.status_code, expected, path)
                self.assertNotIn("WWW-Authenticate", response.headers)
            self.assertEqual(remote.put("/api/v1/preferences", json={}).status_code, 403)
            self.assertEqual(remote.put("/api/v1/preferences", json={}, headers={"Origin": DIRECT_ORIGIN}).status_code, 200)
            self.respond = lambda _: httpx.Response(200, json=[])
            self.assertEqual(remote.get(self.root + "/terminals").json(), [])
            self.assertEqual(self.calls[-1].headers["authorization"], "token " + TOKEN)
            v6 = self.client_for(DIRECT_ORIGIN, ("2001:0db8:0:0:0:0:0:25", 1234))
            self.assertEqual(v6.get("/").status_code, 200)

    def test_direct_https_checks_actual_peer_transport_and_origin(self):
        with patch.dict(os.environ, DIRECT):
            for ip in ["192.0.2.26", "2001:db8::26", "127.0.0.1"]:
                remote = self.client_for(DIRECT_ORIGIN, (ip, 1234))
                for path in ["/", "/app.js", "/api/v1/export", self.root + "/open", self.root + "/terminals",
                             f"/jupyter/{self.lab_id}/lab"]:
                    for headers in [{}, {"X-Forwarded-For": "192.0.2.25"}, {"Authorization": "Basic stale"}]:
                        response = remote.get(path, headers=headers)
                        self.assertEqual(response.status_code, 403)
                        self.assertNotIn("WWW-Authenticate", response.headers)
            remote = self.client_for(DIRECT_ORIGIN, ("192.0.2.25", 1234))
            for headers in [{"Host": "other.invalid"}, {"X-Forwarded-For": "192.0.2.25"}, {"Origin": "https://other.invalid"}]:
                self.assertEqual(remote.get("/api/v1/export", headers=headers).status_code, 403)
            self.assertEqual(remote.get(DIRECT_ORIGIN.replace("https:", "http:") + "/api/health").status_code, 403)
            self.assertEqual(self.calls, [])

    def test_direct_websockets_check_real_client_ip_and_origin(self):
        with patch.dict(os.environ, DIRECT):
            with patch.object(JupyterClient, "proxy_socket") as native, patch.object(JupyterClient, "terminal_socket") as term:
                for ip, headers in [("192.0.2.26", {"Origin": DIRECT_ORIGIN}), ("192.0.2.25", {}),
                                    ("192.0.2.25", {"Origin": "https://other.invalid"})]:
                    remote = self.client_for(DIRECT_ORIGIN, (ip, 1234))
                    del remote.headers["origin"]
                    for path in [self.root + "/terminals/1/ws", f"/jupyter/{self.lab_id}/api/kernels/1/channels"]:
                        with self.assertRaises(WebSocketDisconnect) as error:
                            with remote.websocket_connect(DIRECT_ORIGIN.replace("https:", "wss:") + path, headers=headers):
                                pass
                        self.assertEqual(error.exception.code, 1008)
                native.assert_not_called()
                term.assert_not_called()

    def test_open_direct_serves_remote_clients_with_origin_checks(self):
        self.module.app.state.allow_remote = True
        origin = "http://10.0.0.86:8086"
        remote = self.client_for(origin, ("192.0.2.40", 1234))
        del remote.headers["origin"]  # like opening the site from the address bar
        for path, expected in [("/", 200), ("/app.js", 200), ("/api/v1/bootstrap", 200),
                               (self.root + "/open", 307), (f"/jupyter/{self.lab_id}/lab", 200)]:
            self.assertEqual(remote.get(path).status_code, expected, path)
        self.respond = lambda _: httpx.Response(200, json=[])
        self.assertEqual(remote.get(self.root + "/terminals").json(), [])
        self.assertEqual(self.calls[-1].headers["authorization"], "token " + TOKEN)
        # Mobile VPNs / enterprise HTTP gateways attach X-Forwarded-* / X-Real-IP / Forwarded headers:
        # in --host 0.0.0.0 (allow_remote) mode they are ignored as identity rather than blocked with 403,
        # while cross-site Origin writes are still strictly blocked.
        mobile_gw_headers = {
            "X-Forwarded-For": "172.18.9.4",
            "X-Real-IP": "172.18.9.4",
            "X-Forwarded-Proto": "https",
        }
        self.assertEqual(remote.get("/", headers=mobile_gw_headers).status_code, 200)
        self.assertEqual(remote.get("/api/v1/bootstrap", headers=mobile_gw_headers).status_code, 200)
        self.assertEqual(remote.get("/api/health", headers={"Forwarded": "for=172.18.9.4;proto=http"}).status_code, 200)
        self.assertEqual(
            remote.put(
                "/api/v1/preferences",
                json={},
                headers={**mobile_gw_headers, "Origin": "https://10.0.0.86:8086"},
            ).status_code,
            200,
        )
        self.assertEqual(
            remote.put(
                "/api/v1/preferences",
                json={},
                headers={**mobile_gw_headers, "Origin": "https://foreign.invalid"},
            ).status_code,
            403,
        )
        # WebVPN / intranet gateway that sets X-Forwarded-Host, X-Original-Host, Forwarded, or rewrites Host
        # while the mobile browser asserts Sec-Fetch-Site: same-origin:
        webvpn_headers = {
            "X-Forwarded-For": "172.18.9.4",
            "X-Forwarded-Proto": "https",
            "X-Forwarded-Host": "mobile-gw.internal:8443",
        }
        self.assertEqual(
            remote.put(
                "/api/v1/preferences",
                json={},
                headers={**webvpn_headers, "Origin": "https://mobile-gw.internal:8443"},
            ).status_code,
            200,
        )
        self.assertEqual(
            remote.put(
                "/api/v1/preferences",
                json={},
                headers={"Forwarded": 'for=172.18.9.4;host="gw-rfc.internal:8443";proto=https', "Origin": "https://GW-RFC.internal:8443"},
            ).status_code,
            200,
        )
        self.assertEqual(
            remote.put(
                "/api/v1/preferences",
                json={},
                headers={"Origin": "https://rewritten-mobile-gw.internal", "Sec-Fetch-Site": "same-origin"},
            ).status_code,
            200,
        )
        self.assertEqual(
            remote.put(
                "/api/v1/preferences",
                json={},
                headers={"Origin": "https://evil.invalid", "Sec-Fetch-Site": "cross-site"},
            ).status_code,
            403,
        )
        # Writes still need a same-origin Origin header.
        self.assertEqual(remote.put("/api/v1/preferences", json={}).status_code, 403)
        self.assertEqual(remote.put("/api/v1/preferences", json={}, headers={"Origin": "http://foreign.invalid"}).status_code, 403)
        self.assertEqual(remote.put("/api/v1/preferences", json={}, headers={"Origin": origin}).status_code, 200)
        # A hostname Host works as well as an IP literal.
        host = self.client_for("http://gajl.example.invalid:8086", ("192.0.2.40", 1234))
        self.assertEqual(host.get("/api/health").status_code, 200)

    def test_open_direct_websockets_require_matching_origin(self):
        self.module.app.state.allow_remote = True
        origin = "http://10.0.0.86:8086"
        with patch.object(JupyterClient, "proxy_socket") as native, patch.object(JupyterClient, "terminal_socket") as term:
            for headers in [{}, {"Origin": "http://other.invalid"}, {"Origin": "https://evil.invalid", "Sec-Fetch-Site": "cross-site"}]:
                remote = self.client_for(origin, ("192.0.2.40", 1234))
                del remote.headers["origin"]
                for path in [self.root + "/terminals/1/ws", f"/jupyter/{self.lab_id}/api/kernels/1/channels"]:
                    with self.assertRaises(WebSocketDisconnect) as error:
                        with remote.websocket_connect(origin.replace("http:", "ws:") + path, headers=headers):
                            pass
                    self.assertEqual(error.exception.code, 1008)
            native.assert_not_called()
            term.assert_not_called()

            # Mobile gateway WebSocket where Host was rewritten to backend IP:port while browser guarantees Sec-Fetch-Site: same-origin
            ws_remote = self.client_for(origin, ("192.0.2.40", 1234))
            del ws_remote.headers["origin"]
            class _MobileSocket:
                async def __aenter__(self):
                    self._done = False
                    return self
                async def __aexit__(self, *exc):
                    return False
                async def send(self, text):
                    pass
                def __aiter__(self):
                    return self
                async def __anext__(self):
                    if self._done:
                        raise StopAsyncIteration
                    self._done = True
                    return '["stdout","ok"]'
            term.return_value = _MobileSocket()
            with ws_remote.websocket_connect(
                origin.replace("http:", "ws:") + self.root + "/terminals/1/ws",
                headers={"Origin": "https://mobile-proxy.internal", "Sec-Fetch-Site": "same-origin"},
            ) as ws:
                self.assertEqual(ws.receive_text(), '["stdout","ok"]')

    def test_direct_cli_binds_plain_http_without_tls(self):
        from contextlib import redirect_stderr
        from io import StringIO
        argv = ["jlab-manager", "--host", "0.0.0.0", "--port", "8086"]
        stderr = StringIO()
        with patch("uvicorn.run") as run, redirect_stderr(stderr):
            with patch.dict(os.environ, {"JLAB_MANAGER_TLS_CERT": "", "JLAB_MANAGER_TLS_KEY": ""}), patch("sys.argv", argv):
                self.module.main()
        kwargs = run.call_args.kwargs
        self.assertEqual(kwargs["host"], "0.0.0.0")
        self.assertEqual(kwargs["port"], 8086)
        self.assertFalse(kwargs["ssl_certfile"])
        self.assertFalse(kwargs["ssl_keyfile"])
        self.assertFalse(kwargs["proxy_headers"])
        self.assertIs(self.module.app.state.allow_remote, True)
        self.assertIn("without JLX authentication", stderr.getvalue())

    def test_direct_cli_rejects_unsafe_or_incomplete_configs(self):
        from contextlib import redirect_stderr
        from io import StringIO
        argv = ["jlab-manager", "--host", "0.0.0.0", "--port", "8086"]
        tls = ["--ssl-certfile", "site.pem", "--ssl-keyfile", "site.key"]
        with patch("uvicorn.run") as run, redirect_stderr(StringIO()):
            for env, extra in [(DIRECT, []), (DIRECT, tls[:2]),
                               (dict(DIRECT, JLAB_MANAGER_PUBLIC_ORIGIN=""), tls),
                               (dict(DIRECT, JLAB_MANAGER_PUBLIC_ORIGIN="http://desk.invalid:8086"), tls),
                               (dict(DIRECT, JLAB_MANAGER_PROXY_SECRET="proxy"), tls),
                               (dict(DIRECT, JLAB_MANAGER_ALLOWED_CLIENT_IPS="", JLAB_MANAGER_PASSWORD="legacy-only"), tls),
                               *((dict(DIRECT, JLAB_MANAGER_ALLOWED_CLIENT_IPS=value), tls)
                                 for value in ["", "*", "192.0.2.0/24", "host.invalid", "0.0.0.0", "::"])]:
                with patch.dict(os.environ, dict({"JLAB_MANAGER_TLS_CERT": "", "JLAB_MANAGER_TLS_KEY": ""}, **env)), patch("sys.argv", argv + extra):
                    with self.assertRaises(SystemExit):
                        self.module.main()
            run.assert_not_called()
            with patch.dict(os.environ, DIRECT), patch("sys.argv", argv + tls):
                self.module.main()
            self.assertEqual(run.call_args.kwargs["host"], "0.0.0.0")
            self.assertEqual(run.call_args.kwargs["ssl_certfile"], "site.pem")
            self.assertFalse(run.call_args.kwargs["proxy_headers"])
            self.assertIs(self.module.app.state.allow_remote, False)

    def test_probe_missing_terminals(self):
        def respond(request):
            self.assertEqual(request.headers["authorization"], "token " + TOKEN)
            return httpx.Response(404 if request.url.path.endswith("/terminals") else 200, json={})
        result = asyncio.run(probe(UPSTREAM, TOKEN, transport=httpx.MockTransport(respond)))
        self.assertEqual(result.status, "online")
        self.assertEqual(result.capabilities, {"status": True, "kernels": True, "contents": True, "terminals": False})

    def test_terminal_websocket_forwards_text_and_closes(self):
        received = []
        closed = []
        class Socket:
            async def __aenter__(self):
                self.queue = asyncio.Queue()
                return self
            async def __aexit__(self, *exc):
                closed.append(True)
            async def send(self, text):
                received.append(text)
                await self.queue.put('["stdout","output"]')
            def __aiter__(self):
                return self
            async def __anext__(self):
                return await self.queue.get()

        url = ORIGIN.replace("http", "ws", 1) + self.root + "/terminals/alpha/ws"
        with patch("jlab_manager.jupyter.FixedEndpointConnect", return_value=Socket()) as connect:
            with self.client.websocket_connect(url) as session:
                session.send_text('["ping"]')
                self.assertEqual(session.receive_text(), '["pong"]')
                session.send_text('["stdin","input"]')
                self.assertEqual(session.receive_text(), '["stdout","output"]')
            self.assertEqual(received, ['["stdin","input"]'])
            self.assertEqual(closed, [True])
            args, kwargs = connect.call_args
            self.assertEqual(args, ("wss://lab.invalid/user/team/terminals/websocket/alpha",))
            self.assertEqual(kwargs["additional_headers"], {"Authorization": "token " + TOKEN})
            self.assertIsNone(kwargs["proxy"])
            self.assertEqual(kwargs["open_timeout"], 15)
            self.assertEqual(kwargs["ping_interval"], 25)
            self.assertEqual(kwargs["ping_timeout"], 60)

    def test_websocket_requires_origin_safe_name_and_no_query(self):
        del self.client.headers["origin"]
        url = ORIGIN.replace("http", "ws", 1) + self.root + "/terminals/1/ws"
        with patch.object(JupyterClient, "terminal_socket") as connect:
            for target, headers in [(url, {}), (url, {"Origin": "https://foreign.invalid"}),
                                    (url + "?token=fixture", {"Origin": ORIGIN}),
                                    (url.replace("/1/ws", "/%252e%252e/ws"), {"Origin": ORIGIN})]:
                with self.subTest(target=target, headers=headers), self.assertRaises(WebSocketDisconnect):
                    with self.client.websocket_connect(target, headers=headers):
                        pass
            connect.assert_not_called()

    def test_websocket_redirect_stops_before_second_handshake(self):
        dest = "wss://lab.invalid/user/team/terminals/websocket/1"
        redirect = InvalidStatus(Response(307, "Redirect", Headers({"Location": "wss://other.invalid/"})))
        class Connection:
            class transport:
                @staticmethod
                def abort():
                    pass
            async def handshake(self, *_):
                raise redirect
        async def run():
            with patch.object(FixedEndpointConnect, "create_connection", return_value=Connection()) as create:
                with self.assertRaises(InvalidStatus):
                    await FixedEndpointConnect(dest, proxy=None, additional_headers={"Authorization": "token " + TOKEN})
                create.assert_awaited_once()
        asyncio.run(run())

    def test_layout_presets_crud_and_validation(self):
        payload = {
            "name": "  训练评估loop1  ",
            "layout": "left-1-right-3",
            "splits": {"x": 54.6, "y1": 33.3, "y2": 66.7},
            "windows": [
                {"lab_id": self.lab_id, "kind": "terminal", "target": "1"},
                {"lab_id": self.lab_id, "kind": "terminal", "target": "3"},
                {"lab_id": "lab-other", "kind": "terminal", "target": "5"},
                {"lab_id": "lab-other", "kind": "file", "target": "experiments/eval.py"},
            ],
        }
        created = self.client.post("/api/v1/presets", json=payload)
        self.assertEqual(created.status_code, 201)
        preset = created.json()
        self.assertEqual(preset["name"], "训练评估loop1")
        self.assertEqual(preset["layout"], "left-1-right-3")
        self.assertEqual(preset["splits"], {"x": 54.6, "y1": 33.3, "y2": 66.7})
        self.assertEqual(len(preset["windows"]), 4)

        listed = self.client.get("/api/v1/presets").json()
        self.assertEqual([p["id"] for p in listed["presets"]], [preset["id"]])
        boot = self.client.get("/api/v1/bootstrap").json()
        self.assertEqual([p["name"] for p in boot["presets"]], ["训练评估loop1"])
        exported = self.client.get("/api/v1/export").json()
        self.assertEqual([p["id"] for p in exported["presets"]], [preset["id"]])

        updated = self.client.patch(
            f"/api/v1/presets/{preset['id']}",
            json={
                "name": "训练评估loop2",
                "layout": "cols-3",
                "splits": {"x1": 33.3, "x2": 66.7},
                "windows": [
                    {
                        "slot": 0,
                        "active": 1,
                        "tabs": [
                            {"lab_id": self.lab_id, "kind": "terminal", "target": "1"},
                            {"lab_id": self.lab_id, "kind": "terminal", "target": "2"},
                            {"lab_id": "lab-other", "kind": "terminal", "target": "3"},
                        ],
                    },
                    {"slot": 1, "active": 0, "tabs": [{"lab_id": "lab-other", "kind": "terminal", "target": "4"}]},
                    {"slot": 2, "active": 0, "tabs": [{"lab_id": self.lab_id, "kind": "file", "target": "train.py"}]},
                ],
            },
        )
        self.assertEqual(updated.status_code, 200)
        self.assertEqual(updated.json()["name"], "训练评估loop2")
        self.assertEqual(updated.json()["layout"], "cols-3")
        self.assertEqual(len(updated.json()["windows"][0]["tabs"]), 3)
        self.assertEqual(updated.json()["windows"][0]["active"], 1)

        # Invalid inputs must be rejected with 422 without leaking tokens or writing partial state
        for invalid in [
            {"name": "   ", "layout": "quad", "windows": payload["windows"][:1]},
            {"name": "bad-layout", "layout": "free-canvas", "windows": payload["windows"][:1]},
            {"name": "bad-split", "layout": "cols-2", "splits": {"x": 99.0}, "windows": payload["windows"][:1]},
            {"name": "bad-term", "layout": "single", "windows": [{"lab_id": self.lab_id, "kind": "terminal", "target": "../secret"}]},
            {"name": "bad-file", "layout": "single", "windows": [{"lab_id": self.lab_id, "kind": "file", "target": "../etc/passwd"}]},
            {"name": "empty-wins", "layout": "single", "windows": []},
        ]:
            with self.subTest(invalid=invalid["name"]):
                self.assertEqual(self.client.post("/api/v1/presets", json=invalid).status_code, 422)

        self.assertEqual(self.client.patch("/api/v1/presets/missing", json={"name": "x"}).status_code, 404)
        self.assertEqual(self.client.delete("/api/v1/presets/missing").status_code, 404)

        deleted = self.client.delete(f"/api/v1/presets/{preset['id']}")
        self.assertEqual(deleted.status_code, 204)
        self.assertEqual(self.client.get("/api/v1/presets").json()["presets"], [])

    def test_terminal_aliases_and_live_workspace_persistence(self):
        alias_res = self.client.put(self.root + "/terminals/165/alias", json={"alias": "  训练主控  "})
        self.assertEqual(alias_res.status_code, 200)
        self.assertEqual(alias_res.json(), {"lab_id": self.lab_id, "name": "165", "alias": "训练主控"})
        self.assertEqual(self.client.put(self.root + "/terminals/%2e%2e/alias", json={"alias": "x"}).status_code, 422)

        ws_payload = {
            "layout": "cols-2",
            "active_pane": 1,
            "active_desktop_id": "desk_2",
            "splits": {"x": 58.5},
            "windows": [
                {"slot": 0, "active": 0, "pinned": True, "tabs": [{"lab_id": self.lab_id, "kind": "terminal", "target": "165"}]},
                {"slot": 1, "active": 0, "pinned": False, "tabs": [{"lab_id": self.lab_id, "kind": "file", "target": "train.py"}]},
            ],
            "desktops": [
                {"id": "desk_1", "name": "桌面 1", "layout": "single", "active_pane": 0, "splits": {}, "windows": []},
                {
                    "id": "desk_2",
                    "name": "训练桌面",
                    "layout": "cols-2",
                    "active_pane": 1,
                    "splits": {"x": 58.5},
                    "windows": [
                        {"slot": 0, "active": 0, "pinned": True, "tabs": [{"lab_id": self.lab_id, "kind": "terminal", "target": "165"}]},
                    ],
                },
            ],
        }
        saved_ws = self.client.put("/api/v1/workspace", json=ws_payload)
        self.assertEqual(saved_ws.status_code, 200)
        self.assertEqual(saved_ws.json()["layout"], "cols-2")
        self.assertEqual(saved_ws.json()["active_pane"], 1)
        self.assertEqual(saved_ws.json()["active_desktop_id"], "desk_2")
        self.assertEqual(len(saved_ws.json()["desktops"]), 2)
        self.assertEqual(saved_ws.json()["desktops"][1]["name"], "训练桌面")
        self.assertTrue(saved_ws.json()["windows"][0]["pinned"])

        boot = self.client.get("/api/v1/bootstrap").json()
        self.assertEqual(boot["term_aliases"], {f"{self.lab_id}:165": "训练主控"})
        self.assertEqual(boot["workspace"]["layout"], "cols-2")
        self.assertEqual(len(boot["workspace"]["windows"]), 2)

        # Clearing alias & closing all windows persists empty state cleanly
        self.assertEqual(self.client.put(self.root + "/terminals/165/alias", json={"alias": ""}).status_code, 200)
        self.assertEqual(self.client.put("/api/v1/workspace", json={"layout": "single", "windows": []}).status_code, 200)
        boot2 = self.client.get("/api/v1/bootstrap").json()
        self.assertEqual(boot2["term_aliases"], {})
        self.assertEqual(boot2["workspace"]["windows"], [])

    def test_terminal_aliases_cleared_when_recreated_or_deleted(self):
        # Jupyter can reuse a deleted numeric terminal name; a new terminal must start without the old alias.
        self.assertEqual(
            self.client.put(self.root + "/terminals/165/alias", json={"alias": "gpt 数据分析"}).status_code,
            200,
        )
        self.respond = lambda req: httpx.Response(201, json={"name": "165"})
        created = self.client.post(self.root + "/terminals")
        self.assertEqual(created.status_code, 201)
        self.assertEqual(created.json(), {"name": "165"})
        self.assertEqual(self.client.get("/api/v1/bootstrap").json()["term_aliases"], {})

        for name in ("2", "3", "4"):
            self.assertEqual(
                self.client.put(self.root + f"/terminals/{name}/alias", json={"alias": f"alias-{name}"}).status_code,
                200,
            )

        def batch_respond(req: httpx.Request) -> httpx.Response:
            if req.method == "DELETE" and req.url.path.endswith("/api/terminals/2"):
                return httpx.Response(204)
            if req.method == "DELETE" and req.url.path.endswith("/api/terminals/3"):
                return httpx.Response(204)
            if req.method == "DELETE" and req.url.path.endswith("/api/terminals/4"):
                return httpx.Response(400)
            return httpx.Response(404, json={})

        self.respond = batch_respond
        res = self.client.post(self.root + "/terminals/batch-delete", json={"names": ["2", "3", "4"]})
        self.assertEqual(res.status_code, 200)
        self.assertEqual(sorted(res.json()["deleted"]), ["2", "3"])
        self.assertEqual(res.json()["failed"], ["4"])
        boot = self.client.get("/api/v1/bootstrap").json()
        self.assertEqual(boot["term_aliases"], {f"{self.lab_id}:4": "alias-4"})

        self.respond = lambda req: httpx.Response(204)
        self.assertEqual(self.client.delete(self.root + "/terminals/4").status_code, 204)
        self.assertEqual(self.client.get("/api/v1/bootstrap").json()["term_aliases"], {})

    def test_initial_terminal_frame_compaction_preserves_dec_modes(self):
        from jlab_manager import proxy
        huge_body = "\x1b[?1049h\x1b[?1000h\x1b[?1006h\x1b[?25l" + ("old-line-" * 20000) + "\x1b[?25h\n" + ("recent\n" * 1000)
        raw = json.dumps(["stdout", huge_body])
        compacted_raw = proxy.compact_initial_terminal_frame(raw, limit=16384)
        self.assertLess(len(compacted_raw), 24000)
        parsed = json.loads(compacted_raw)
        self.assertEqual(parsed[0], "stdout")
        self.assertIn("\x1b[?1049h", parsed[1])
        self.assertIn("\x1b[?1006h", parsed[1])
        self.assertTrue(parsed[1].endswith("recent\n"))

        # Long-running tmux session where initial \x1b[?1049h rolled off Terminado's 1000-chunk ring buffer
        evicted_1049_tmux = "\x1b[?1006h\x1b[?1000h\x1b[?1002h" + ("tmux-line\r\n" * 600) + "\x1b[24;1H ❐ train 0:bash*"
        restored_raw = proxy.compact_initial_terminal_frame(json.dumps(["stdout", evicted_1049_tmux]))
        restored_text = json.loads(restored_raw)[1]
        self.assertIn("\x1b[?1049h", restored_text)
        self.assertIn("\x1b[?1000h", restored_text)

        # Normal-screen TUI (e.g. agy inline mode): drop dead history before last \x1b[2J\x1b[3J while keeping active DEC modes
        inline_redraws = (
            "\x1b[?2004h"
            + ("dead-redraw-1\n" * 400)
            + "\x1b[2J\x1b[3J\x1b[H"
            + ("dead-redraw-2\n" * 400)
            + "\x1b[2J\x1b[3J\x1b[H"
            + "live-latest\n"
        )
        stripped_raw = proxy.compact_initial_terminal_frame(json.dumps(["stdout", inline_redraws]))
        stripped_text = json.loads(stripped_raw)[1]
        self.assertNotIn("dead-redraw-1", stripped_text)
        self.assertNotIn("dead-redraw-2", stripped_text)
        self.assertIn("\x1b[?2004h", stripped_text)
        self.assertTrue(stripped_text.endswith("\x1b[2J\x1b[3J\x1b[Hlive-latest\n"))

        # Line cap follows user's frontend scrollback preference while preserving active DEC modes
        many_lines = "\x1b[?2004h" + "".join(f"line-{i}\n" for i in range(6000))
        capped_raw = proxy.compact_initial_terminal_frame(json.dumps(["stdout", many_lines]), max_lines=500)
        capped_text = json.loads(capped_raw)[1]
        self.assertIn("\x1b[?2004h", capped_text)
        self.assertNotIn("line-0\n", capped_text)
        self.assertIn("line-5500\n", capped_text)
        self.assertIn("line-5999\n", capped_text)
        self.assertLessEqual(capped_text.count("\n"), 500)

        # Spinner-heavy streams (many cursor-up + newline redraws, few net rows) must NOT be falsely truncated
        spinner_stream = (
            "early-chat-line\n"
            + "".join(f"msg-{i}\n" for i in range(100))
            + "\r\x1b[3A\x1b[Kspinner\n\n\n" * 600
        )
        spinner_raw = json.dumps(["stdout", spinner_stream])
        self.assertEqual(
            proxy.compact_initial_terminal_frame(spinner_raw, max_lines=500),
            spinner_raw,
        )

        # When virtual rows genuinely exceed max_lines AND a cursor-up touches the cut boundary,
        # trimming never splits inside a cursor-up redraw block
        mixed_stream = (
            "".join(f"old-{i}\n" for i in range(1000))
            + "\x1b[5Aoverwrite-near-cut\n\n\n\n\n"
            + "".join(f"keep-{i}\n" for i in range(400))
        )
        mixed_text = json.loads(
            proxy.compact_initial_terminal_frame(json.dumps(["stdout", mixed_stream]), max_lines=402)
        )[1]
        self.assertNotIn("old-0\n", mixed_text)
        self.assertNotIn("\x1b[5A", mixed_text)
        self.assertIn("keep-399\n", mixed_text)

        # Consecutive in-place spinner redraws collapse losslessly (keeping longer prior text if next frame is shorter)
        agy_spin = (
            "header\n\n\n"
            + "\x1b[?25l\r\x1b[2A⣷  \x1b[90mLoading\x1b[m\n\n\x1b[8D\x1b[?25h"
            + "\x1b[?25l\r\x1b[2A⣯  \x1b[90mLoading..\x1b[m\n\n\x1b[10D\x1b[?25h"
            + "\x1b[?25l\r\x1b[2A⣟  \x1b[90mLoading...\x1b[m\n\n\x1b[11D\x1b[?25h"
            + "\x1b[?25l\r\x1b[2A⡿ \n\n\x1b[?25h"
            + "\x1b[?25l\r\x1b[2A⢿ \n\n\x1b[?25h"
            + "\x1b[?25l\r\x1b[2A⣾ \n\n\x1b[?25h"
        )
        agy_raw = json.dumps(["stdout", agy_spin])  # ensure_ascii=True like Terminado
        agy_out_raw = proxy.compact_initial_terminal_frame(agy_raw, max_lines=500)
        agy_out = json.loads(agy_out_raw)[1]
        self.assertLess(len(agy_out_raw), len(agy_raw))
        self.assertIn("Loading...", agy_out)
        self.assertNotIn("Loading..", agy_out.replace("Loading...", ""))
        self.assertIn("⣾ ", agy_out)
        self.assertNotIn("⡿ ", agy_out)
        self.assertNotIn("⢿ ", agy_out)

        # Non-ASCII ensure_ascii=True JSON from Terminado is compacted to UTF-8 even without line truncation
        cn_raw = json.dumps(["stdout", "中文输出测试─" * 200])
        cn_out = proxy.compact_initial_terminal_frame(cn_raw, max_lines=500)
        self.assertLess(len(cn_out), len(cn_raw))
        self.assertEqual(json.loads(cn_out)[1], "中文输出测试─" * 200)

    def test_static_assets_use_gzip_and_cache_headers_without_touching_jupyter_proxy(self):
        with TestClient(self.module.app, base_url=ORIGIN, client=("127.0.0.1", 1234)) as gz_client:
            vendor_res = gz_client.get("/vendor/xterm.js", headers={"Accept-Encoding": "gzip"})
            self.assertEqual(vendor_res.status_code, 200)
            self.assertEqual(vendor_res.headers.get("content-encoding"), "gzip")
            self.assertIn("max-age=86400", vendor_res.headers.get("cache-control", ""))

            app_res = gz_client.get("/app.js", headers={"Accept-Encoding": "gzip"})
            self.assertEqual(app_res.status_code, 200)
            self.assertEqual(app_res.headers.get("content-encoding"), "gzip")
            self.assertEqual(app_res.headers.get("cache-control"), "no-store, no-cache")

    def test_native_open_redirects_to_full_upstream_url_with_token(self):
        boot = self.client.get("/api/v1/bootstrap")
        self.assertEqual(boot.status_code, 200)
        self.assertNotIn(TOKEN, boot.text)
        lab_view = boot.json()["machines"][0]["labs"][0]
        self.assertEqual(lab_view["native_url"], f"/api/v1/labs/{self.lab_id}/native")

        res = self.client.get(self.root + "/native", follow_redirects=False)
        self.assertEqual(res.status_code, 307)
        self.assertEqual(res.headers.get("referrer-policy"), "no-referrer")
        self.assertEqual(res.headers.get("cache-control"), "no-store")
        location = res.headers["location"]
        self.assertTrue(location.startswith(UPSTREAM))
        self.assertIn(f"token={TOKEN}", location)

        tree_res = self.client.get(self.root + "/native", params={"path": "experiments/run 1.ipynb"}, follow_redirects=False)
        self.assertEqual(tree_res.status_code, 307)
        self.assertEqual(
            tree_res.headers["location"],
            f"{UPSTREAM}lab/tree/experiments/run%201.ipynb?token={TOKEN}",
        )

        bad_res = self.client.get(self.root + "/native", params={"path": "../etc/passwd"}, follow_redirects=False)
        self.assertEqual(bad_res.status_code, 400)

    def test_machine_order_persists_across_bootstrap_and_new_registrations(self):
        with patch("jlab_manager.registration.run_registration_probe", new_callable=AsyncMock):
            r2 = self.client.post("/api/v1/register", json={"jupyter_url": "https://m2.invalid:8888/lab?token=tok2"}).json()
            r3 = self.client.post("/api/v1/register", json={"jupyter_url": "https://m3.invalid:8888/lab?token=tok3"}).json()
        m2_id = r2["machine"]["id"]
        m3_id = r3["machine"]["id"]

        initial_ids = [m["id"] for m in self.client.get("/api/v1/bootstrap").json()["machines"]]
        self.assertEqual(initial_ids, ["m", m2_id, m3_id])

        reorder_res = self.client.put("/api/v1/machines/order", json={"machine_ids": [m3_id, "m", m2_id]})
        self.assertEqual(reorder_res.status_code, 200)
        self.assertEqual(reorder_res.json()["machine_ids"], [m3_id, "m", m2_id])

        self.assertEqual(
            [m["id"] for m in self.client.get("/api/v1/bootstrap").json()["machines"]],
            [m3_id, "m", m2_id],
        )
        self.assertEqual(
            [m["id"] for m in self.client.get("/api/v1/machines").json()["machines"]],
            [m3_id, "m", m2_id],
        )

        with patch("jlab_manager.registration.run_registration_probe", new_callable=AsyncMock):
            r4 = self.client.post("/api/v1/register", json={"jupyter_url": "https://m4.invalid:8888/lab?token=tok4"}).json()
        m4_id = r4["machine"]["id"]
        self.assertEqual(
            [m["id"] for m in self.client.get("/api/v1/bootstrap").json()["machines"]],
            [m3_id, "m", m2_id, m4_id],
        )

    def test_cached_terminals_persist_in_sqlite_for_offline_residual_sidebar(self):
        def handler(request: httpx.Request) -> httpx.Response:
            if request.method == "GET" and request.url.path.endswith("/api/terminals"):
                return httpx.Response(200, json=[
                    {"name": "1", "last_activity": "2026-12-10T01:00:00Z"},
                    {"name": "3", "last_activity": "2026-12-10T02:00:00Z"},
                ])
            if request.method == "POST" and request.url.path.endswith("/api/terminals"):
                return httpx.Response(201, json={"name": "8"})
            if request.method == "DELETE" and request.url.path.endswith("/api/terminals/3"):
                return httpx.Response(204)
            return httpx.Response(404, json={})

        self.respond = handler
        res = self.client.get(self.root + "/terminals")
        self.assertEqual(res.status_code, 200)

        created = self.client.post(self.root + "/terminals")
        self.assertEqual(created.status_code, 201)

        boot = self.client.get("/api/v1/bootstrap").json()
        cached = boot["machines"][0]["labs"][0]["cached_terminals"]
        self.assertEqual([item["name"] for item in cached], ["1", "3", "8"])

        deleted = self.client.delete(self.root + "/terminals/3")
        self.assertEqual(deleted.status_code, 204)
        boot_after = self.client.get("/api/v1/bootstrap").json()
        cached_after = boot_after["machines"][0]["labs"][0]["cached_terminals"]
        self.assertEqual([item["name"] for item in cached_after], ["1", "8"])

    def test_http_terminal_fallback_bridge_relays_redacts_and_closes(self):
        received = []
        closed = []

        class _BridgeSocket:
            async def __aenter__(self):
                self.queue = asyncio.Queue()
                await self.queue.put(json.dumps(["stdout", f"hello token={TOKEN}\r\n"]))
                return self

            async def __aexit__(self, *exc):
                closed.append(True)

            async def send(self, text):
                received.append(text)
                if json.loads(text) == ["stdin", "pwd\r"]:
                    await self.queue.put('["stdout","/workspace\\r\\n"]')

            def __aiter__(self):
                return self

            async def __anext__(self):
                return await self.queue.get()

        http_base = self.root + "/terminals/alpha/http"
        with patch("jlab_manager.jupyter.FixedEndpointConnect", return_value=_BridgeSocket()):
            with TestClient(
                self.module.app,
                base_url=ORIGIN,
                client=("127.0.0.1", 1234),
                headers={"Origin": ORIGIN},
                follow_redirects=False,
            ) as live_client:
                opened = live_client.post(http_base)
                self.assertEqual(opened.status_code, 201)
                sid = opened.json()["sid"]
                self.assertTrue(sid)

                first = live_client.get(f"{http_base}/{sid}", params={"wait": "1"})
                self.assertEqual(first.status_code, 200)
                self.assertNotIn(TOKEN, first.text)
                self.assertIn("hello", first.text)
                self.assertFalse(first.json()["closed"])

                self.assertEqual(live_client.post(f"{http_base}/{sid}", json={"frame": ["bad", "x"]}).status_code, 422)
                self.assertEqual(live_client.post(f"{http_base}/{sid}", json={"frame": ["set_size", 30, 100, 500, 800]}).status_code, 204)
                self.assertEqual(live_client.post(f"{http_base}/{sid}", json={"frame": ["stdin", "pwd\r"]}).status_code, 204)

                second = live_client.get(f"{http_base}/{sid}", params={"wait": "1"})
                self.assertEqual(second.status_code, 200)
                self.assertIn("/workspace", second.text)
                self.assertEqual(received, ['["set_size", 30, 100, 500, 800]', '["stdin", "pwd\\r"]'])

                self.assertEqual(live_client.delete(f"{http_base}/{sid}").status_code, 204)
                self.assertEqual(live_client.get(f"{http_base}/{sid}", params={"wait": "0"}).status_code, 404)
                self.assertEqual(closed, [True])

    def test_select_orphaned_pty_pids_only_targets_dead_shell_ptys(self):
        from jlab_manager.jupyter import _select_orphaned_pty_pids

        jpid = 1000
        protected = {2000, 1999}
        pts_holders = {
            # Live terminal: has direct child bash (ppid=jpid, state=S) -> untouched
            "/dev/pts/10": [
                (1010, jpid, "S", "bash"),
                (1011, 1010, "S", "runuser"),
                (900, 1, "S", "tmux: server"),
            ],
            # Stuck terminal: direct bash already dead, only orphaned runuser + bash remain
            "/dev/pts/20": [
                (3001, 1, "S", "runuser"),
                (3002, 3001, "S", "bash"),
            ],
            # Stuck terminal with zombie direct shell + protected ancestor + tmux server
            "/dev/pts/30": [
                (1020, jpid, "Z", "bash"),
                (3003, 1, "S", "su"),
                (2000, 1999, "S", "python"),
                (900, 1, "S", "tmux"),
            ],
        }
        selected = _select_orphaned_pty_pids(jpid, pts_holders, protected)
        self.assertEqual(selected, {1020, 3001, 3002, 3003})

    def test_delete_terminal_reaps_local_orphaned_ptys_when_stuck(self):
        state = {"alive": ["1", "12"], "reap_calls": 0}

        def handler(request: httpx.Request) -> httpx.Response:
            if request.method == "DELETE" and request.url.path.endswith("/api/terminals/12"):
                # Simulate terminado returning 204 while terminal 12 stays stuck until orphan PTY is reaped
                return httpx.Response(204)
            if request.method == "GET" and request.url.path.endswith("/api/terminals"):
                return httpx.Response(200, json=[{"name": n} for n in state["alive"]])
            return httpx.Response(404, json={})

        def fake_reap(base_url: str) -> int:
            state["reap_calls"] += 1
            state["alive"] = [n for n in state["alive"] if n != "12"]
            return 2

        self.respond = handler
        with (
            patch("jlab_manager.app.is_local_jupyter_url", return_value=True),
            patch("jlab_manager.app.reap_local_orphaned_jupyter_ptys", side_effect=fake_reap),
        ):
            res = self.client.delete(self.root + "/terminals/12")
            self.assertEqual(res.status_code, 204)
        self.assertEqual(state["reap_calls"], 1)
        self.assertEqual(state["alive"], ["1"])

    def test_batch_delete_reaps_local_orphaned_ptys_and_reports_still_stuck(self):
        state = {"alive": ["1", "2", "12"], "reap_calls": 0}

        def handler(request: httpx.Request) -> httpx.Response:
            if request.method == "DELETE" and "/api/terminals/" in request.url.path:
                return httpx.Response(204)
            if request.method == "GET" and request.url.path.endswith("/api/terminals"):
                return httpx.Response(200, json=[{"name": n} for n in state["alive"]])
            return httpx.Response(404, json={})

        def fake_reap(base_url: str) -> int:
            state["reap_calls"] += 1
            # Reap frees "12", while "2" stays stuck to verify accurate failed accounting
            state["alive"] = ["1", "2"]
            return 2

        self.respond = handler
        with (
            patch("jlab_manager.app.is_local_jupyter_url", return_value=True),
            patch("jlab_manager.app.reap_local_orphaned_jupyter_ptys", side_effect=fake_reap),
            patch("jlab_manager.app.asyncio.sleep", new_callable=AsyncMock),
        ):
            res = self.client.post(self.root + "/terminals/batch-delete", json={"names": ["2", "12"]})
            self.assertEqual(res.status_code, 200)
            body = res.json()
        self.assertEqual(state["reap_calls"], 1)
        self.assertEqual(body["deleted"], ["12"])
        self.assertEqual(body["failed"], ["2"])
        self.assertEqual(body["deleted_count"], 1)
        self.assertEqual(body["failed_count"], 1)

    def test_terminal_order_persists_across_bootstrap_and_cleans_on_delete(self):
        # Verify PUT /terminals/order persists in SQLite and appears on bootstrap/machines
        res = self.client.put(self.root + "/terminals/order", json={"names": ["7", "3", "165", "3"]})
        self.assertEqual(res.status_code, 200)
        self.assertEqual(res.json(), {"lab_id": self.lab_id, "names": ["7", "3", "165"]})

        boot = self.client.get("/api/v1/bootstrap").json()
        self.assertEqual(boot["machines"][0]["labs"][0]["terminal_order"], ["7", "3", "165"])

        # Reject invalid path traversal names
        bad = self.client.put(self.root + "/terminals/order", json={"names": ["../bad"]})
        self.assertEqual(bad.status_code, 422)

        # Deleting terminal "3" also cleans it out of terminal_order
        self.respond = lambda req: httpx.Response(204)
        self.assertEqual(self.client.delete(self.root + "/terminals/3").status_code, 204)
        boot_after = self.client.get("/api/v1/bootstrap").json()
        self.assertEqual(boot_after["machines"][0]["labs"][0]["terminal_order"], ["7", "165"])

    def test_workspace_terminals_order_is_stable_and_not_scrambled_by_last_activity(self):
        def handler(request: httpx.Request) -> httpx.Response:
            if request.url.path.endswith("/api/terminals"):
                # Deliberately volatile last_activity order (10 newest, 2 oldest)
                return httpx.Response(200, json=[
                    {"name": "10", "last_activity": "2026-12-10T09:00:00Z"},
                    {"name": "2", "last_activity": "2026-12-10T01:00:00Z"},
                    {"name": "1", "last_activity": "2026-12-10T05:00:00Z"},
                ])
            if request.url.path.endswith("/lab/api/workspaces"):
                return httpx.Response(200, json={
                    "workspaces": {
                        "values": [{
                            "metadata": {"id": "default", "last_modified": "2026-12-10T09:00:00Z"},
                            "data": {"layout-restorer:data": {"main": {"dock": {"type": "tab-area", "widgets": ["terminal:1"]}}}},
                        }]
                    }
                })
            return httpx.Response(404, json={})

        self.respond = handler
        res = self.client.get(self.root + "/terminals", params={"include_workspace": "1"})
        self.assertEqual(res.status_code, 200)
        # open_in_lab ("1") first, then remaining sorted deterministically by natural name ("2", "10"), NOT last_activity
        self.assertEqual([item["name"] for item in res.json()["items"]], ["1", "2", "10"])

    def test_compact_initial_terminal_frame_requires_mouse_mode_before_inferring_alt_screen(self):
        from jlab_manager import proxy

        tui_body = "".join(f"\x1b[{r};1Hline {r} " + ("x" * 200) for r in range(1, 300))
        # Without any mouse mode (neither in buffer nor fallback), never fabricate 1049h alone
        # (alt-screen without mouse mode causes xterm.js alternateScroll to turn wheel into Up/Down keys).
        without_mouse = json.loads(proxy.compact_initial_terminal_frame(json.dumps(["stdout", tui_body])))
        self.assertEqual(without_mouse[0], "stdout")
        self.assertNotIn("\x1b[?1049h", without_mouse[1])

        # With tracked fallback mouse modes, restore 1049h and mouse modes together and cap to INITIAL_TUI_LIMIT.
        with_fallback = json.loads(
            proxy.compact_initial_terminal_frame(
                json.dumps(["stdout", tui_body]),
                fallback_mouse_modes={"1000": "h", "1006": "h"},
            )
        )
        self.assertEqual(with_fallback[0], "stdout")
        self.assertIn("\x1b[?1049h", with_fallback[1])
        self.assertIn("\x1b[?1000h", with_fallback[1])
        self.assertIn("\x1b[?1006h", with_fallback[1])
        self.assertLessEqual(len(with_fallback[1]), proxy.INITIAL_TUI_LIMIT + 1024)

    def test_http_terminal_caps_initial_plain_stdout_to_tui_limit(self):
        from jlab_manager import proxy

        class _HugeLogSocket:
            async def __aenter__(self):
                self.queue = asyncio.Queue()
                await self.queue.put(json.dumps(["stdout", "log line\r\n" * 150000]))
                return self

            async def __aexit__(self, *exc):
                pass

            async def send(self, text):
                pass

            def __aiter__(self):
                return self

            async def __anext__(self):
                return await self.queue.get()

        http_base = self.root + "/terminals/bot/http"
        with patch("jlab_manager.jupyter.FixedEndpointConnect", return_value=_HugeLogSocket()):
            with TestClient(
                self.module.app,
                base_url=ORIGIN,
                client=("127.0.0.1", 1234),
                headers={"Origin": ORIGIN},
                follow_redirects=False,
            ) as live_client:
                sid = live_client.post(http_base).json()["sid"]
                res = live_client.get(f"{http_base}/{sid}", params={"wait": "1"})
                self.assertEqual(res.status_code, 200)
                frames = res.json()["frames"]
                self.assertEqual(len(frames), 1)
                self.assertGreater(len(json.loads(frames[0])[1]), proxy.INITIAL_TUI_LIMIT)
                self.assertLessEqual(len(json.loads(frames[0])[1]), proxy.INITIAL_HTTP_STDOUT_LIMIT + 1024)
                live_client.delete(f"{http_base}/{sid}")

    def test_http_terminal_accepts_batched_uplink_frames_and_rejects_invalid_entries(self):
        sent: list[str] = []

        class _BatchSocket:
            async def __aenter__(self):
                self.queue = asyncio.Queue()
                return self

            async def __aexit__(self, *exc):
                pass

            async def send(self, text):
                sent.append(text)

            def __aiter__(self):
                return self

            async def __anext__(self):
                return await self.queue.get()

        http_base = self.root + "/terminals/batch1/http"
        with patch("jlab_manager.jupyter.FixedEndpointConnect", return_value=_BatchSocket()):
            with TestClient(
                self.module.app,
                base_url=ORIGIN,
                client=("127.0.0.1", 1234),
                headers={"Origin": ORIGIN},
                follow_redirects=False,
            ) as live_client:
                sid = live_client.post(http_base).json()["sid"]
                ok = live_client.post(
                    f"{http_base}/{sid}",
                    json={"frames": [["stdin", "\x1b[<64;5;5M\x1b[<64;5;5M"], ["set_size", 32, 68, 420, 360]]},
                )
                self.assertEqual(ok.status_code, 204)
                bad = live_client.post(f"{http_base}/{sid}", json={"frames": [["unknown", "x"]]})
                self.assertEqual(bad.status_code, 422)
                both = live_client.post(f"{http_base}/{sid}", json={"frame": ["stdin", "a"], "frames": [["stdin", "b"]]})
                self.assertEqual(both.status_code, 422)
                live_client.delete(f"{http_base}/{sid}")
        self.assertEqual(
            sent,
            [
                json.dumps(["stdin", "\x1b[<64;5;5M\x1b[<64;5;5M"], ensure_ascii=False),
                json.dumps(["set_size", 32, 68, 420, 360], ensure_ascii=False),
            ],
        )

    def test_terminal_remote_size_and_evicted_mouse_modes_passively_restored_for_locked_mobile(self):
        from jlab_manager import proxy

        class _BridgeSocket:
            async def __aenter__(self):
                self.queue = asyncio.Queue()
                return self

            async def __aexit__(self, *exc):
                pass

            async def send(self, text):
                pass

            def __aiter__(self):
                return self

            async def __anext__(self):
                return await self.queue.get()

        self.module._LAST_TERM_SIZES.clear()
        empty = self.client.get(self.root + "/terminals/alpha/size")
        self.assertEqual(empty.status_code, 200)
        self.assertEqual(empty.json(), {"rows": None, "cols": None})

        http_base = self.root + "/terminals/alpha/http"
        with patch("jlab_manager.jupyter.FixedEndpointConnect", return_value=_BridgeSocket()):
            with TestClient(
                self.module.app,
                base_url=ORIGIN,
                client=("127.0.0.1", 1234),
                headers={"Origin": ORIGIN},
                follow_redirects=False,
            ) as live_client:
                sid = live_client.post(http_base).json()["sid"]
                self.assertEqual(
                    live_client.post(f"{http_base}/{sid}", json={"frame": ["set_size", 42, 148, 700, 1200]}).status_code,
                    204,
                )
                self.assertEqual(live_client.get(self.root + "/terminals/alpha/size").json(), {"rows": 42, "cols": 148})
                opened2 = live_client.post(http_base)
                self.assertEqual(opened2.json().get("remote_size"), {"rows": 42, "cols": 148})
                live_client.delete(f"{http_base}/{sid}")
                live_client.delete(f"{http_base}/{opened2.json()['sid']}")

        modes: dict[str, str] = {}
        proxy.update_terminal_mouse_modes(modes, json.dumps(["stdout", "\x1b[?1000h\x1b[?1002h\x1b[?1006h"]))
        tui_body = "".join(f"\x1b[{r};1Hline {r} " + ("x" * 200) for r in range(1, 300))
        compacted = json.loads(
            proxy.compact_initial_terminal_frame(json.dumps(["stdout", tui_body]), fallback_mouse_modes=modes)
        )
        self.assertIn("\x1b[?1049h", compacted[1])
        self.assertIn("\x1b[?1000h", compacted[1])
        self.assertIn("\x1b[?1006h", compacted[1])
        plain_compacted = json.loads(
            proxy.compact_initial_terminal_frame(json.dumps(["stdout", "plain log\r\n" * 4000]), fallback_mouse_modes=modes)
        )
        self.assertNotIn("\x1b[?1000h", plain_compacted[1])

    def test_remote_size_changes_broadcast_realtime_to_http_and_ws_sessions(self):
        class _IdleBridgeSocket:
            async def __aenter__(self):
                self.queue = asyncio.Queue()
                return self

            async def __aexit__(self, *exc):
                pass

            async def send(self, text):
                pass

            def __aiter__(self):
                return self

            async def __anext__(self):
                return await self.queue.get()

        self.module._LAST_TERM_SIZES.clear()
        http_base = self.root + "/terminals/sync1/http"
        ws_url = ORIGIN.replace("http", "ws", 1) + self.root + "/terminals/sync1/ws"
        with patch("jlab_manager.jupyter.FixedEndpointConnect", side_effect=lambda *a, **kw: _IdleBridgeSocket()):
            with TestClient(
                self.module.app,
                base_url=ORIGIN,
                client=("127.0.0.1", 1234),
                headers={"Origin": ORIGIN},
                follow_redirects=False,
            ) as live_client:
                mobile_sid = live_client.post(http_base).json()["sid"]
                desktop_sid = live_client.post(http_base).json()["sid"]
                self.assertEqual(
                    live_client.post(f"{http_base}/{desktop_sid}", json={"frame": ["set_size", 46, 168, 760, 1400]}).status_code,
                    204,
                )
                polled = live_client.get(f"{http_base}/{mobile_sid}", params={"wait": "0.2"}).json()
                self.assertEqual(polled["frames"], [json.dumps(["remote_size", 46, 168])])
                self.assertEqual(polled["remote_size"], {"rows": 46, "cols": 168})

                # Duplicate identical set_size must not spam remote_size frames.
                self.assertEqual(
                    live_client.post(f"{http_base}/{desktop_sid}", json={"frame": ["set_size", 46, 168, 760, 1400]}).status_code,
                    204,
                )
                polled_dup = live_client.get(f"{http_base}/{mobile_sid}", params={"wait": "0.05"}).json()
                self.assertEqual(polled_dup["frames"], [])
                self.assertEqual(polled_dup["remote_size"], {"rows": 46, "cols": 168})

                with live_client.websocket_connect(ws_url) as ws:
                    # Newly connected WS immediately receives the current remote_size.
                    self.assertEqual(json.loads(ws.receive_text()), ["remote_size", 46, 168])
                    # Desktop resize broadcasts to both WS and HTTP sessions in real time.
                    self.assertEqual(
                        live_client.post(f"{http_base}/{desktop_sid}", json={"frame": ["set_size", 38, 132, 640, 1100]}).status_code,
                        204,
                    )
                    self.assertEqual(json.loads(ws.receive_text()), ["remote_size", 38, 132])

                polled2 = live_client.get(f"{http_base}/{mobile_sid}", params={"wait": "0.2"}).json()
                self.assertEqual(polled2["frames"], [json.dumps(["remote_size", 38, 132])])
                self.assertEqual(polled2["remote_size"], {"rows": 38, "cols": 132})
                live_client.delete(f"{http_base}/{mobile_sid}")
                live_client.delete(f"{http_base}/{desktop_sid}")

    def test_terminal_mouse_modes_persist_and_restore_for_second_client_without_preopen_buffer(self):
        class _MouseOnceThenEmptySocket:
            calls = 0

            async def __aenter__(self):
                type(self).calls += 1
                self.queue = asyncio.Queue()
                if type(self).calls == 1:
                    await self.queue.put(json.dumps(["stdout", "\x1b[?1049h\x1b[?1000h\x1b[?1002h\x1b[?1006hready"]))
                return self

            async def __aexit__(self, *exc):
                pass

            async def send(self, text):
                pass

            def __aiter__(self):
                return self

            async def __anext__(self):
                return await self.queue.get()

        self.module._LAST_TERM_SIZES.clear()
        self.module._LAST_TERM_MOUSE_MODES.clear()
        http_base = self.root + "/terminals/tmux1/http"
        with patch("jlab_manager.jupyter.FixedEndpointConnect", side_effect=lambda *a, **kw: _MouseOnceThenEmptySocket()):
            with TestClient(
                self.module.app,
                base_url=ORIGIN,
                client=("127.0.0.1", 1234),
                headers={"Origin": ORIGIN},
                follow_redirects=False,
            ) as live_client:
                sid1 = live_client.post(http_base).json()["sid"]
                polled1 = live_client.get(f"{http_base}/{sid1}", params={"wait": "0.3"}).json()
                self.assertTrue(any("1000h" in f for f in polled1["frames"]))

                # Simulate process restart reloading runtime state from SQLite.
                self.module._LAST_TERM_MOUSE_MODES.clear()
                self.module._load_persisted_terminal_runtime_states()
                self.assertEqual(
                    self.module._LAST_TERM_MOUSE_MODES.get((self.lab_id, "tmux1")),
                    {"1000": "h", "1002": "h", "1006": "h"},
                )

                # Second client connects while Terminado emits zero preopen_buffer:
                # backend immediately restores alt+mouse modes so mobile can scroll tmux history.
                sid2 = live_client.post(http_base).json()["sid"]
                polled2 = live_client.get(f"{http_base}/{sid2}", params={"wait": "0.3"}).json()
                self.assertTrue(polled2["frames"])
                first_text = json.loads(polled2["frames"][0])[1]
                self.assertIn("\x1b[?1049h", first_text)
                self.assertIn("\x1b[?1000h", first_text)
                self.assertIn("\x1b[?1006h", first_text)
                live_client.delete(f"{http_base}/{sid1}")
                live_client.delete(f"{http_base}/{sid2}")

    def test_shared_http_poll_multiplexes_sessions_keepalive_and_missing_isolation(self):
        sockets: list[Any] = []

        class _MultiSocket:
            def __init__(self, label: str):
                self.label = label
                self.queue: asyncio.Queue[str] = asyncio.Queue()

            async def __aenter__(self):
                sockets.append(self)
                await self.queue.put(json.dumps(["stdout", f"hello-{self.label}"]))
                return self

            async def __aexit__(self, *exc):
                pass

            async def send(self, text):
                pass

            def __aiter__(self):
                return self

            async def __anext__(self):
                return await self.queue.get()

        self.module._LAST_TERM_SIZES.clear()
        self.module._LAST_TERM_MOUSE_MODES.clear()
        labels = iter(["a", "b"])
        with patch("jlab_manager.jupyter.FixedEndpointConnect", side_effect=lambda *a, **kw: _MultiSocket(next(labels))):
            with TestClient(
                self.module.app,
                base_url=ORIGIN,
                client=("127.0.0.1", 1234),
                headers={"Origin": ORIGIN},
                follow_redirects=False,
            ) as live_client:
                sid_a = live_client.post(self.root + "/terminals/tA/http").json()["sid"]
                sid_b = live_client.post(self.root + "/terminals/tB/http").json()["sid"]
                live_client.post(
                    f"{self.root}/terminals/tA/http/{sid_a}",
                    json={"frame": ["set_size", 44, 150, 720, 1280]},
                )
                res = live_client.get(
                    "/api/v1/terminals/http/poll",
                    params={"sids": f"{sid_a},{sid_b}", "wait": "0.3"},
                )
                self.assertEqual(res.status_code, 200)
                sessions = res.json()["sessions"]
                self.assertIn(sid_a, sessions)
                self.assertIn(sid_b, sessions)
                self.assertTrue(any("hello-a" in f for f in sessions[sid_a]["frames"]))
                self.assertTrue(any("hello-b" in f for f in sessions[sid_b]["frames"]))
                self.assertEqual(sessions[sid_a]["remote_size"], {"rows": 44, "cols": 150})
                self.assertFalse(sessions[sid_a]["closed"])
                self.assertFalse(sessions[sid_b]["closed"])

                # Closing or missing one sid reports missing=True without breaking the healthy sid.
                live_client.delete(f"{self.root}/terminals/tB/http/{sid_b}")
                res2 = live_client.get(
                    "/api/v1/terminals/http/poll",
                    params={"sids": f"{sid_a},{sid_b}", "wait": "0.2"},
                )
                self.assertEqual(res2.status_code, 200)
                sessions2 = res2.json()["sessions"]
                self.assertTrue(sessions2[sid_b].get("missing"))
                self.assertTrue(sessions2[sid_b].get("closed"))
                self.assertFalse(sessions2[sid_a].get("closed"))

                # Reject invalid sids cleanly.
                bad = live_client.get("/api/v1/terminals/http/poll", params={"sids": "../bad"})
                self.assertEqual(bad.status_code, 422)
                live_client.delete(f"{self.root}/terminals/tA/http/{sid_a}")

    def test_folded_and_marked_terminals_persist_and_cleanup(self):
        # Save folded & marked lists and verify bootstrap returns them for cross-device sync
        res = self.client.put(self.root + "/terminals/folded", json={"names": ["1", "2", "1"]})
        self.assertEqual(res.status_code, 200)
        self.assertEqual(res.json()["names"], ["1", "2"])

        res = self.client.put(self.root + "/terminals/marked", json={"names": ["2", "3"]})
        self.assertEqual(res.status_code, 200)
        self.assertEqual(res.json()["names"], ["2", "3"])

        boot = self.client.get("/api/v1/bootstrap").json()
        lab_view = boot["machines"][0]["labs"][0]
        self.assertEqual(lab_view["folded_terminals"], ["1", "2"])
        self.assertEqual(lab_view["marked_terminals"], ["2", "3"])

        # Reject invalid terminal names
        self.assertEqual(self.client.put(self.root + "/terminals/folded", json={"names": ["../bad"]}).status_code, 422)
        self.assertEqual(self.client.put(self.root + "/terminals/marked", json={"names": ["../bad"]}).status_code, 422)

        # Single delete cleans both folded and marked
        self.respond = lambda req: httpx.Response(204)
        self.assertEqual(self.client.delete(self.root + "/terminals/2").status_code, 204)
        self.assertEqual(self.db.folded_terminals(self.db.lab(self.lab_id)), ["1"])
        self.assertEqual(self.db.marked_terminals(self.db.lab(self.lab_id)), ["3"])

        # Recreating a terminal with a reused name clears stale folded/marked flags
        self.respond = lambda req: httpx.Response(200, json={"name": "1"})
        self.assertEqual(self.client.post(self.root + "/terminals").status_code, 201)
        self.assertEqual(self.db.folded_terminals(self.db.lab(self.lab_id)), [])

        # Batch delete cleans remaining folded/marked names
        self.client.put(self.root + "/terminals/folded", json={"names": ["4", "5"]})
        self.respond = lambda req: httpx.Response(204)
        batch = self.client.post(self.root + "/terminals/batch-delete", json={"names": ["3", "4"]})
        self.assertEqual(batch.status_code, 200)
        self.assertEqual(self.db.folded_terminals(self.db.lab(self.lab_id)), ["5"])
        self.assertEqual(self.db.marked_terminals(self.db.lab(self.lab_id)), [])
