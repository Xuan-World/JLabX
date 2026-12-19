from __future__ import annotations

import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

from fastapi.testclient import TestClient

from jlab_manager import app as app_module
from jlab_manager.gpu_idle_proxy import _normalize_discovered_url, _rewrite_dashboard_html


def _sample_gpu_state() -> dict:
    return {
        "timestamp": 1765480000.0,
        "mode": "external",
        "reason": "观察中",
        "dry_run": False,
        "rules": {"increase_below": 60, "decrease_above": 90},
        "sample_stale_seconds": 90,
        "nodes": [
            {
                "node": "10.0.0.24",
                "age": 1.2,
                "error": None,
                "pdc": {"alive": False, "instances": []},
                "pdc_control": {"state": "observing", "owned": False},
                "gpus": [
                    {
                        "index": 0,
                        "util": 88,
                        "memory_used": 65536,
                        "memory_total": 81559,
                        "stale": False,
                        "processes": [{"pid": 123, "name": "python", "memory_used": 65000, "owner": "external"}],
                    }
                ],
            }
        ],
        "history": [
            {"timestamp": 1765479940.0, "average": 72.0, "interval": 60, "mode": "external"},
            {"timestamp": 1765480000.0, "average": 88.0, "interval": 10, "mode": "external"},
        ],
        "node_history": {"10.0.0.24": [[1765479940.0, 72.0], [1765480000.0, 88.0]]},
        "markers": [],
    }


class GpuIdleProxyTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        root = Path(self.tmp.name)
        db = app_module.Database(root / "manager.sqlite3")
        box = app_module.SecretBox(b"gpu-idle-proxy-test-key-material")
        self.orig_manager = app_module.manager
        self.orig_proxy = app_module.gpu_idle_proxy
        app_module.manager = app_module.Manager(db, box)
        app_module.gpu_idle_proxy = app_module.GpuIdleProxyService(client_factory=lambda lid: app_module.resource_client(lid))
        self.addCleanup(self._restore)
        self.client = TestClient(
            app_module.app,
            base_url="http://127.0.0.1:8765",
            client=("127.0.0.1", 1234),
            headers={"Origin": "http://127.0.0.1:8765"},
        )

    def _restore(self) -> None:
        app_module.manager = self.orig_manager
        app_module.gpu_idle_proxy = self.orig_proxy

    def _seed_machine(self, *, name: str, host: str, gpu_count: int) -> str:
        m_id = app_module.make_id("machine")
        l_id = app_module.make_id("lab")
        ts = app_module.now()
        cipher = app_module.manager.secrets.seal("tok")
        with app_module.manager.db.transaction() as conn:
            conn.execute(
                "INSERT INTO machines(id,display_name,host,machine_count,gpu_count,note,sort_order,created_at,updated_at) "
                "VALUES (?,?,?,?,?,?,?,?,?)",
                (m_id, name, host, 1, 0, "", 1, ts, ts),
            )
            conn.execute(
                "INSERT INTO labs(id,machine_id,display_name,lab_url,base_url,token_ciphertext,status,capabilities,jupyter_version,last_checked,last_error,probe_generation,created_at,updated_at) "
                "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (l_id, m_id, host, f"http://{host}:8888/lab", f"http://{host}:8888/", cipher, "online", '{"terminals":true,"contents":true}', "2.21.1", ts, None, "g1", ts, ts),
            )
            conn.execute(
                "INSERT INTO lab_observations(lab_id,state,checked_at,hostname,ip,node_count,gpu_count,probe_generation) "
                "VALUES (?,?,?,?,?,?,?,?)",
                (l_id, "partial", ts, f"{name}.local", host, 1, gpu_count, "g1"),
            )
        return m_id

    def test_cpu_machine_returns_no_gpu_mounted(self) -> None:
        m_id = self._seed_machine(name="host-a", host="10.0.0.16", gpu_count=0)
        with patch.object(app_module.gpu_idle_proxy, "_fetch_state", new_callable=AsyncMock) as fetch_mock:
            res = self.client.get(f"/api/v1/machines/{m_id}/gpu-idle")
        self.assertEqual(res.status_code, 200)
        data = res.json()
        self.assertFalse(data["has_gpu"])
        self.assertFalse(data["available"])
        self.assertEqual(data["reason"], "无GPU挂载")
        self.assertIsNone(data["snapshot"])
        fetch_mock.assert_not_awaited()

    def test_gpu_machine_discovers_8787_and_returns_upstream_snapshot_verbatim(self) -> None:
        m_id = self._seed_machine(name="1-gpu", host="10.0.0.24", gpu_count=8)
        sample = _sample_gpu_state()
        with patch.object(app_module.gpu_idle_proxy, "_fetch_state", new=AsyncMock(return_value=sample)):
            res = self.client.get(f"/api/v1/machines/{m_id}/gpu-idle")
        self.assertEqual(res.status_code, 200)
        body = res.json()
        self.assertTrue(body["has_gpu"])
        self.assertTrue(body["available"])
        self.assertEqual(body["dashboard_url"], f"/gpu-idle/{m_id}/")
        self.assertEqual(body["direct_url"], "http://10.0.0.24:8787")
        self.assertEqual(body["snapshot"], sample)

    def test_normalize_discovered_url_maps_loopback_and_blocks_external_ssrf(self) -> None:
        self.assertEqual(
            _normalize_discovered_url("http://127.0.0.1:8789", None, "10.0.0.24"),
            "http://10.0.0.24:8789",
        )
        self.assertIsNone(_normalize_discovered_url("http://example.com:8787", None, "10.0.0.24"))
        self.assertIsNone(_normalize_discovered_url("https://10.0.0.24:8787", None, "10.0.0.24"))

    def test_dashboard_html_rewrite_and_proxy_redirect(self) -> None:
        m_id = self._seed_machine(name="gpu-host", host="10.0.0.24", gpu_count=8)
        redir = self.client.get(f"/gpu-idle/{m_id}", follow_redirects=False)
        self.assertEqual(redir.status_code, 307)
        self.assertEqual(redir.headers["location"], f"/gpu-idle/{m_id}/")

        disallowed = self.client.get(f"/gpu-idle/{m_id}/etc/passwd")
        self.assertEqual(disallowed.status_code, 404)

        rewritten = _rewrite_dashboard_html('new EventSource("/api/events");fetch("/api/control",{method:"POST"})')
        self.assertIn('new EventSource("api/events")', rewritten)
        self.assertIn('fetch("api/control"', rewritten)

    def test_hardware_query_reads_mpi_hostfile_and_defaults_single_node(self) -> None:
        from jlab_manager import hardware

        with tempfile.TemporaryDirectory() as tmp:
            hf = Path(tmp) / "hostfile"
            hf.write_text("10.0.0.101 slots=1\n10.0.0.102 slots=1\n10.0.0.103 slots=1\n10.0.0.104 slots=1\n")
            mpirun_wrap = Path(tmp) / "mpirun"
            mpirun_wrap.write_text(f"#!/bin/bash\nexec /usr/local/openmpi/bin/orterun --hostfile {hf} $*\n")
            mpirun_wrap.chmod(0o755)
            ns = {}
            env = {"PATH": f"{tmp}:/usr/bin:/bin"}
            with patch.dict(os.environ, env, clear=True), patch("builtins.print") as mock_print:
                exec(compile(hardware._QUERY, "<hardware_query>", "exec"), ns, ns)
            out = json.loads(mock_print.call_args.args[0])
            self.assertEqual(out["node_count"], 4)

            # Verify multi-node GPU multiplication when local host exposes GPUs.
            patched_query = hardware._QUERY.replace("local_gpus = host_gpus()", "local_gpus = 8")
            ns_gpu = {}
            with patch.dict(os.environ, env, clear=True), patch("builtins.print") as mock_print_gpu:
                exec(compile(patched_query, "<hardware_query>", "exec"), ns_gpu, ns_gpu)
            out_gpu = json.loads(mock_print_gpu.call_args.args[0])
            self.assertEqual(out_gpu["node_count"], 4)
            self.assertEqual(out_gpu["gpu_count"], 32)

            ns2 = {}
            with patch.dict(os.environ, {"PATH": "/usr/bin:/bin"}, clear=True), patch("builtins.print") as mock_print2:
                exec(compile(hardware._QUERY, "<hardware_query>", "exec"), ns2, ns2)
            out2 = json.loads(mock_print2.call_args.args[0])
            self.assertGreaterEqual(out2["node_count"], 1)
