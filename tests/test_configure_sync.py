from __future__ import annotations

import asyncio
import importlib
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

import httpx
from fastapi.testclient import TestClient

from jlab_manager.configure_sync import (
    ConfigureSyncService,
    _GIT_HELPER_PY,
    _sanitize_error,
    compute_configure_summary,
)
from jlab_manager.db import Database
from jlab_manager.security import SecretBox

ORIGIN = "http://127.0.0.1:8765"


class ConfigureSyncTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory()
        self.db = Database(Path(self.temp.name) / "manager.sqlite3")
        self.secrets = SecretBox(b"configure-sync-test-secret-key")
        self.module = importlib.import_module("jlab_manager.app")
        self.old_manager = self.module.manager
        self.old_cfg = self.module.configure_sync
        transport = httpx.MockTransport(lambda _: httpx.Response(200, json={}))
        self.module.manager = self.module.Manager(self.db, self.secrets, transport=transport)
        self.module.configure_sync = ConfigureSyncService()

        for mid, name, url in [
            ("m_a", "node-a", "https://node-a.invalid:8888/"),
            ("m_b", "node-b", "https://node-b.invalid:8888/"),
            ("m_c", "node-c", "https://node-c.invalid:8888/"),
        ]:
            self.db.execute(
                "INSERT INTO machines(id,display_name,host,created_at,updated_at) VALUES (?,?,?, '', '')",
                (mid, name, f"{name}.invalid"),
            )
            self.db.execute(
                "INSERT INTO labs(id,machine_id,display_name,lab_url,base_url,token_ciphertext,status,"
                "capabilities,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?, '', '')",
                (
                    f"lab_{mid}",
                    mid,
                    name,
                    url + "lab",
                    url,
                    self.secrets.seal("tok-" + mid),
                    "online",
                    '{"kernels":true,"terminals":true}',
                ),
            )

        self.client = TestClient(
            self.module.app,
            base_url=ORIGIN,
            client=("127.0.0.1", 1234),
            headers={"Origin": ORIGIN},
            follow_redirects=False,
        )

    def tearDown(self) -> None:
        self.client.close()
        self.module.manager = self.old_manager
        self.module.configure_sync = self.old_cfg
        self.db.connection.close()
        self.temp.cleanup()

    def test_compute_summary_labels_latest_old_dirty_uninitialized_and_offline(self) -> None:
        summary = compute_configure_summary([
            {
                "machine_id": "m1", "display_name": "m1", "reachable": True, "offline": False,
                "dir_exists": True, "has_install_script": True, "has_git": True,
                "git_commit": "aaaaaaa1111", "git_short": "aaaaaaa", "commit_time": 1000,
                "dirty": False, "dirty_files": [], "dirty_mtime": None,
            },
            {
                "machine_id": "m2", "display_name": "m2", "reachable": True, "offline": False,
                "dir_exists": True, "has_install_script": True, "has_git": True,
                "git_commit": "bbbbbbb2222", "git_short": "bbbbbbb", "commit_time": 2000,
                "dirty": False, "dirty_files": [], "dirty_mtime": None,
            },
            {
                "machine_id": "m3", "display_name": "m3", "reachable": True, "offline": False,
                "dir_exists": True, "has_install_script": True, "has_git": True,
                "git_commit": "bbbbbbb2222", "git_short": "bbbbbbb", "commit_time": 2000,
                "dirty": True, "dirty_files": ["install_env.sh"], "dirty_mtime": 3000.0,
            },
            {
                "machine_id": "m4", "display_name": "m4", "reachable": True, "offline": False,
                "dir_exists": True, "has_install_script": True, "has_git": False,
                "git_commit": None, "git_short": None, "commit_time": None,
                "dirty": False, "dirty_files": [], "dirty_mtime": None,
            },
            {
                "machine_id": "m5", "display_name": "m5", "reachable": False, "offline": True,
                "dir_exists": False, "has_install_script": False, "has_git": False,
                "git_commit": None, "git_short": None, "commit_time": None,
                "dirty": False, "dirty_files": [], "dirty_mtime": None,
            },
        ])
        by_id = {m["machine_id"]: m for m in summary["machines"]}
        self.assertEqual(summary["latest_short"], "bbbbbbb")
        self.assertEqual(summary["recommended_source_id"], "m3")
        self.assertEqual(by_id["m1"]["state"], "old")
        self.assertEqual(by_id["m2"]["state"], "latest")
        self.assertEqual(by_id["m3"]["state"], "dirty")
        self.assertEqual(by_id["m4"]["state"], "uninitialized")
        self.assertEqual(by_id["m5"]["state"], "offline")

    def test_sanitize_error_drops_sensitive_lines(self) -> None:
        cleaned = _sanitize_error("http_proxy=http://secret:123\nAuthorization: token abc\ntar extract failed: disk full")
        self.assertNotIn("proxy", cleaned.lower())
        self.assertNotIn("token", cleaned.lower())
        self.assertIn("disk full", cleaned)

    def test_status_conflict_detection_and_broadcast_sync_lifecycle(self) -> None:
        host_states = {
            "node-a.invalid": {
                "ok": True, "home": "/home/demo", "dir_exists": True,
                "has_install_script": True, "has_git": True,
                "git_commit": "2222222aaaa", "git_short": "2222222", "commit_time": 2000,
                "commit_subject": "latest", "dirty": True, "dirty_files": ["shell/bash_config.sh"],
                "dirty_mtime": 2500.0,
            },
            "node-b.invalid": {
                "ok": True, "home": "/home/demo", "dir_exists": True,
                "has_install_script": True, "has_git": True,
                "git_commit": "1111111aaaa", "git_short": "1111111", "commit_time": 1000,
                "commit_subject": "old", "dirty": False, "dirty_files": [], "dirty_mtime": None,
            },
            "node-c.invalid": {
                "ok": True, "home": "/home/demo", "dir_exists": True,
                "has_install_script": True, "has_git": True,
                "git_commit": "1111111aaaa", "git_short": "1111111", "commit_time": 1000,
                "commit_subject": "old", "dirty": True, "dirty_files": ["bot/run.py"], "dirty_mtime": 2200.0,
            },
        }

        async def fake_run_kernel_json(client, code, timeout=25.0):
            host = httpx.URL(client.base).host
            if "bos upload failed" in code:
                # Source prepare + upload
                host_states[host].update({
                    "git_commit": "3333333cccc",
                    "git_short": "3333333",
                    "commit_time": 3000,
                    "dirty": False,
                    "dirty_files": [],
                    "dirty_mtime": None,
                })
                return {**host_states[host], "committed": True, "tar_md5": "deadbeef" * 4}
            if "bos download failed" in code:
                # Target pull + install
                host_states[host].update({
                    "git_commit": "3333333cccc",
                    "git_short": "3333333",
                    "commit_time": 3000,
                    "dirty": False,
                    "dirty_files": [],
                    "dirty_mtime": None,
                })
                return {**host_states[host], "backup_path": "/home/demo/.tmp/bk" if '"backup_dirty": true' in code else None}
            return dict(host_states[host])

        with patch("jlab_manager.configure_sync.run_kernel_json", side_effect=fake_run_kernel_json), \
             patch.dict("os.environ", {"JLAB_MANAGER_CONFIGURE_BOS_URI": "bos://example-bucket/env/configure.tar"}):
            st = self.client.get("/api/v1/configure/status", params={"refresh": "1"})
            self.assertEqual(st.status_code, 200)
            body = st.json()
            self.assertEqual(body["recommended_source_id"], "m_a")
            by_id = {m["machine_id"]: m for m in body["machines"]}
            self.assertEqual(by_id["m_a"]["state"], "dirty")
            self.assertEqual(by_id["m_b"]["state"], "old")
            self.assertEqual(by_id["m_c"]["state"], "dirty")

            # Broadcast with conflict_policy=ask detects m_c dirty conflict before touching anything.
            conflict = self.client.post(
                "/api/v1/configure/sync",
                json={
                    "source_machine_id": "m_a",
                    "target_machine_ids": ["m_b", "m_c"],
                    "mode": "broadcast",
                    "conflict_policy": "ask",
                },
            )
            self.assertEqual(conflict.status_code, 200)
            self.assertEqual(conflict.json()["status"], "conflict")
            self.assertEqual([c["machine_id"] for c in conflict.json()["conflicts"]], ["m_c"])

            # Confirm with skip -> m_b installs, m_c skipped.
            started = self.client.post(
                "/api/v1/configure/sync",
                json={
                    "source_machine_id": "m_a",
                    "target_machine_ids": ["m_b", "m_c"],
                    "mode": "broadcast",
                    "conflict_policy": "skip",
                },
            )
            self.assertEqual(started.status_code, 200)
            self.assertEqual(started.json()["status"], "started")
            job_id = started.json()["job_id"]

            final_job = None
            for _ in range(30):
                res = self.client.get(f"/api/v1/configure/jobs/{job_id}")
                self.assertEqual(res.status_code, 200)
                final_job = res.json()
                if final_job["phase"] in ("done", "failed"):
                    break
                time.sleep(0.02)
            self.assertIsNotNone(final_job)
            self.assertEqual(final_job["phase"], "done")
            self.assertEqual(final_job["source"]["git_short"], "3333333")
            self.assertEqual(final_job["targets"]["m_b"]["state"], "success")
            self.assertEqual(final_job["targets"]["m_c"]["state"], "skipped")

            # P2P to m_c with backup_overwrite succeeds and marks m_c latest.
            p2p = self.client.post(
                "/api/v1/configure/sync",
                json={
                    "source_machine_id": "m_a",
                    "target_machine_ids": ["m_c"],
                    "mode": "p2p",
                    "conflict_policy": "backup_overwrite",
                },
            )
            self.assertEqual(p2p.status_code, 200)
            p2p_id = p2p.json()["job_id"]
            p2p_job = None
            for _ in range(30):
                p2p_job = self.client.get(f"/api/v1/configure/jobs/{p2p_id}").json()
                if p2p_job["phase"] in ("done", "failed"):
                    break
                time.sleep(0.02)
            self.assertEqual(p2p_job["phase"], "done")
            self.assertEqual(p2p_job["targets"]["m_c"]["state"], "success")
            self.assertIn("备份", p2p_job["targets"]["m_c"]["message"])

            # Cross-origin writes remain blocked.
            bad_origin = self.client.post(
                "/api/v1/configure/sync",
                json={"source_machine_id": "m_a", "target_machine_ids": ["m_b"], "mode": "p2p"},
                headers={"Origin": "https://evil.invalid"},
            )
            self.assertEqual(bad_origin.status_code, 403)

    def test_tar_pack_and_extract_exclude_gitignore_but_keep_offline_installers(self) -> None:
        import subprocess

        ns: dict = {}
        exec(_GIT_HELPER_PY, ns)
        collect = ns["collect_gitignore_tar_excludes"]
        ensure_excludes = ns["ensure_local_excludes"]
        run_tar = ns["run_tar_with_excludes"]

        with tempfile.TemporaryDirectory() as td:
            home = Path(td)
            cfg = home / "configure"
            (cfg / "bot").mkdir(parents=True)
            (cfg / "java8" / "bin").mkdir(parents=True)
            (cfg / "java8" / "install").mkdir(parents=True)
            (cfg / "miniconda").mkdir(parents=True)

            (cfg / ".gitignore").write_text(
                "java_home.sh\njava8/*\n!java8/install/\n!java8/install/**\n"
                "bot/sessions.json\nbot/bot.log\nbot/bot.pid\n",
                encoding="utf-8",
            )
            (cfg / "bot" / "bot.mjs").write_text("v2-bot", encoding="utf-8")
            (cfg / "bot" / "sessions.json").write_text('{"session":"src"}', encoding="utf-8")
            (cfg / "bot" / "bot.log").write_text("log", encoding="utf-8")
            (cfg / "java_home.sh").write_text("export JAVA_HOME=/x", encoding="utf-8")
            (cfg / "java8" / "bin" / "java").write_text("bin", encoding="utf-8")
            (cfg / "java8" / "install" / "jdk.tgz").write_text("jdk-pkg", encoding="utf-8")
            (cfg / "miniconda" / "mc.sh").write_text("mc-pkg", encoding="utf-8")

            subprocess.run(["git", "-C", str(cfg), "init"], check=True, capture_output=True)
            ensure_excludes(str(cfg))
            subprocess.run(["git", "-C", str(cfg), "add", ".gitignore", "bot/bot.mjs"], check=True, capture_output=True)
            subprocess.run(
                ["git", "-C", str(cfg), "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-m", "init"],
                check=True,
                capture_output=True,
            )

            excludes = collect(str(cfg))
            self.assertIn("configure/bot/sessions.json", excludes)
            self.assertIn("configure/bot/bot.log", excludes)
            self.assertIn("configure/java_home.sh", excludes)
            self.assertIn("configure/java8/bin", excludes)
            self.assertFalse(any("miniconda" in e or "java8/install" in e for e in excludes))

            packed = home / "packed.tar"
            r = run_tar(["-cf", str(packed), "-C", str(home), "configure"], excludes, str(home))
            self.assertEqual(r.returncode, 0, r.stderr)
            entries = subprocess.run(["tar", "-tf", str(packed)], check=True, capture_output=True, text=True).stdout.splitlines()
            self.assertIn("configure/bot/bot.mjs", entries)
            self.assertIn("configure/miniconda/mc.sh", entries)
            self.assertIn("configure/java8/install/jdk.tgz", entries)
            self.assertNotIn("configure/bot/sessions.json", entries)
            self.assertNotIn("configure/bot/bot.log", entries)
            self.assertNotIn("configure/java_home.sh", entries)
            self.assertNotIn("configure/java8/bin/java", entries)

            # Even if an older tar still contained bot/sessions.json, extracting into a target
            # whose .gitignore ignores bot/sessions.json must preserve the target's local session.
            legacy_tar = home / "legacy.tar"
            subprocess.run(["tar", "cf", str(legacy_tar), "-C", str(home), "configure"], check=True, capture_output=True)

            (cfg / "bot" / "bot.mjs").write_text("v1-old", encoding="utf-8")
            (cfg / "bot" / "sessions.json").write_text('{"session":"target-live"}', encoding="utf-8")

            ext = run_tar(["-xf", str(legacy_tar), "-C", str(home)], collect(str(cfg)), str(home))
            self.assertEqual(ext.returncode, 0, ext.stderr)
            self.assertEqual((cfg / "bot" / "bot.mjs").read_text(encoding="utf-8"), "v2-bot")
            self.assertEqual((cfg / "bot" / "sessions.json").read_text(encoding="utf-8"), '{"session":"target-live"}')


class KernelHandshakeRecoveryTests(unittest.IsolatedAsyncioTestCase):
    async def test_run_kernel_json_recreates_kernel_after_handshake_timeout(self) -> None:
        from jlab_manager import configure_sync as cs

        created: list[str] = []
        deleted: list[str] = []

        class FakeStream:
            async def __aenter__(self):
                return self

            async def __aexit__(self, *args):
                return False

        class FakeHttp:
            async def __aenter__(self):
                return self

            async def __aexit__(self, *args):
                return False

            def stream(self, method: str, url: str):
                if method == "DELETE":
                    deleted.append(url.rsplit("/", 1)[-1])
                return FakeStream()

        class FakeClient:
            base = "http://127.0.0.1:8888/"
            headers: dict[str, str] = {}

            def http(self):
                return FakeHttp()

        class FakeWs:
            def __init__(self, uri: str):
                self.uri = uri

            async def __aenter__(self):
                return self

            async def __aexit__(self, *args):
                return False

        async def fake_model(_client, method, path, expected, limit):
            return {"default": "python3", "kernelspecs": {"python3": {"spec": {"language": "python"}}}}

        async def fake_create(_client, _name):
            kid = f"kern-{len(created) + 1}"
            created.append(kid)
            return kid

        async def fake_exchange(ws, session, request, content, max_output=524288):
            if request == "kernel_info":
                if "kern-1" in ws.uri:
                    raise asyncio.TimeoutError()
                return {"language_info": {"name": "python"}}, ""
            return {"status": "ok"}, '__JLX_CFG_JSON__:{"ok": true, "v": 42}\n'

        with (
            patch.object(cs, "_model", side_effect=fake_model),
            patch.object(cs, "_create", side_effect=fake_create),
            patch.object(cs, "FixedEndpointConnect", side_effect=lambda uri, **kw: FakeWs(uri)),
            patch.object(cs, "_kernel_exchange", side_effect=fake_exchange),
            patch.object(cs, "_HANDSHAKE_STEP_TIMEOUT", 0.05),
        ):
            res = await cs.run_kernel_json(FakeClient(), "print(1)", timeout=5.0)

        self.assertEqual(res, {"ok": True, "v": 42})
        self.assertEqual(created, ["kern-1", "kern-2"])
        self.assertEqual(deleted, ["kern-1", "kern-2"])
