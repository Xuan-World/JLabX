from __future__ import annotations

import asyncio
import os
import unittest
from unittest.mock import patch

import httpx
from fastapi import BackgroundTasks, HTTPException

from jlab_manager.app import LabInput, Manager
from jlab_manager.db import Database, now
from jlab_manager.jupyter import ProbeResult
from jlab_manager.registration import RegisterInput, register_url, reprobe_lab, run_registration_probe
from jlab_manager.security import SecretBox


class RegistrationTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        self.db = Database(":memory:")
        self.addCleanup(self.db.close)
        self.requests: list[httpx.Request] = []

        def dispatch(request: httpx.Request) -> httpx.Response:
            self.requests.append(request)
            if request.url.path.endswith("/api/status"):
                return httpx.Response(200, json={"version": "4.1.0"})
            if request.url.path.endswith("/api/contents/"):
                return httpx.Response(200, json={})
            if request.url.path.endswith("/api/kernels"):
                return httpx.Response(200, json=[])
            if request.url.path.endswith("/api/terminals"):
                return httpx.Response(200, json=[])
            return httpx.Response(404, json={})

        self.manager = Manager(
            self.db,
            SecretBox("registration-test-secret"),
            httpx.MockTransport(dispatch),
        )

    async def _run_background(self, tasks: BackgroundTasks) -> None:
        for task in tasks.tasks:
            result = task.func(*task.args, **task.kwargs)
            if hasattr(result, "__await__"):
                await result

    async def test_invalid_url_is_rejected_before_any_write(self) -> None:
        with self.assertRaises(HTTPException) as raised:
            await register_url(
                self.manager,
                "https://lab.invalid/user/alice/lab?token=secret#fragment",
            )
        self.assertEqual(raised.exception.status_code, 422)
        self.assertEqual(self.db.machines(), [])
        self.assertEqual(self.db.labs("missing"), [])
        self.assertNotIn("secret", str(raised.exception.detail))

    async def test_register_attaches_new_lab_to_requested_machine(self) -> None:
        machine_id = "selected_machine"
        self.db.execute(
            "INSERT INTO machines(id, display_name, host, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
            (machine_id, "selected", "selected.invalid", now(), now()),
        )

        result = await register_url(
            self.manager,
            "https://different.invalid/user/alice/lab?token=selected-token",
            machine_id=machine_id,
        )

        self.assertEqual(result["machine"]["id"], machine_id)
        self.assertEqual(self.db.lab(result["lab_id"])["machine_id"], machine_id)
        self.assertEqual(len(self.db.machines()), 1)

    async def test_register_rejects_missing_requested_machine_without_writing(self) -> None:
        with self.assertRaises(HTTPException) as raised:
            await register_url(
                self.manager,
                "https://missing-machine.invalid/user/alice/lab",
                machine_id="does-not-exist",
            )

        self.assertEqual(raised.exception.status_code, 404)
        self.assertEqual(self.db.machines(), [])
        self.assertEqual(self.db.connection.execute("SELECT COUNT(*) FROM labs").fetchone()[0], 0)

    async def test_register_reuses_api_base_and_rotates_token(self) -> None:
        first = await register_url(
            self.manager,
            "https://lab.invalid/user/alice/lab?token=old-token",
        )
        first_lab_id = first["lab_id"]
        first_machine_id = first["machine"]["id"]
        first_row = self.db.lab(first_lab_id)
        self.assertIsNotNone(first_row)
        old_ciphertext = first_row["token_ciphertext"]

        second = await register_url(
            self.manager,
            "https://LAB.invalid/user/alice/lab?token=new-token",
        )
        self.assertEqual(second["lab_id"], first_lab_id)
        self.assertEqual(second["machine"]["id"], first_machine_id)
        self.assertEqual(len(self.db.machines()), 1)
        self.assertEqual(len(self.db.labs(first_machine_id)), 1)
        current = self.db.lab(first_lab_id)
        self.assertNotEqual(current["token_ciphertext"], old_ciphertext)
        self.assertEqual(self.manager.secrets.open(current["token_ciphertext"]), "new-token")

    async def test_jupyterhub_route_edge_cases_keep_user_and_named_server_scopes(self) -> None:
        user_named_lab = await register_url(self.manager, "https://hub.invalid/user/lab/lab")
        user_named_server = await register_url(self.manager, "https://hub.invalid/user/alice/gpu/lab")
        self.assertEqual(
            self.db.lab(user_named_lab["lab_id"])["base_url"],
            "https://hub.invalid/user/lab/",
        )
        self.assertEqual(
            self.db.lab(user_named_server["lab_id"])["base_url"],
            "https://hub.invalid/user/alice/gpu/",
        )

    async def test_distinct_jupyterhub_routes_share_machine_but_keep_labs(self) -> None:
        alice = await register_url(self.manager, "https://hub.invalid/user/alice/lab")
        bob = await register_url(self.manager, "https://hub.invalid/user/bob/lab")
        self.assertNotEqual(alice["lab_id"], bob["lab_id"])
        self.assertEqual(alice["machine"]["id"], bob["machine"]["id"])
        self.assertEqual(len(self.db.machines()), 1)
        self.assertEqual(len(self.db.labs(alice["machine"]["id"])), 2)
        self.assertEqual(
            {row["base_url"] for row in self.db.labs(alice["machine"]["id"])},
            {
                "https://hub.invalid/user/alice/",
                "https://hub.invalid/user/bob/",
            },
        )

    async def test_probe_and_hardware_observation_are_persisted_without_manual_defaults(self) -> None:
        tasks = BackgroundTasks()
        result = await register_url(
            self.manager,
            "https://node.invalid/user/alice/lab",
            tasks,
        )
        self.assertEqual(self.db.observation(result["lab_id"])["state"], "pending")

        async def discover(client):
            self.assertEqual(client.base, "https://node.invalid/user/alice/")
            return {
                "hostname": "compute-a",
                "ip": "192.0.2.10",
                "node_count": 2,
                "gpu_count": 8,
            }

        with patch("jlab_manager.registration.discover_hardware", discover):
            await self._run_background(tasks)

        observed = self.db.observation(result["lab_id"])
        self.assertEqual(observed["state"], "complete")
        self.assertEqual(observed["hostname"], "compute-a")
        self.assertEqual(observed["node_count"], 2)
        self.assertEqual(observed["gpu_count"], 8)
        self.assertIsNotNone(observed["checked_at"])
        machine = self.db.machine(result["machine"]["id"])
        self.assertEqual(machine["machine_count"], 1)
        self.assertEqual(machine["gpu_count"], 0)

    async def test_direct_lab_creation_initializes_pending_observation(self) -> None:
        machine_id = "machine_direct"
        self.db.execute(
            "INSERT INTO machines(id, display_name, host, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
            (machine_id, "direct", "direct.invalid", now(), now()),
        )
        row = self.manager.create_lab(
            machine_id,
            LabInput(
                display_name="direct-lab",
                jupyter_url="https://direct.invalid/lab?token=direct-token",
            ),
        )
        observation = self.db.connection.execute(
            "SELECT probe_generation, state FROM lab_observations WHERE lab_id = ?",
            (row["id"],),
        ).fetchone()
        self.assertIsNotNone(observation)
        self.assertEqual(row["probe_generation"], observation["probe_generation"])
        self.assertEqual(observation["state"], "pending")

    async def test_missing_gpu_is_normalized_to_zero(self) -> None:
        tasks = BackgroundTasks()
        result = await register_url(self.manager, "https://cpu.invalid/user/alice/lab", tasks)

        async def discover(client):
            return {"hostname": "cpu-a", "ip": "192.0.2.20", "node_count": 1}

        with patch("jlab_manager.registration.discover_hardware", discover):
            await self._run_background(tasks)

        observed = self.db.observation(result["lab_id"])
        self.assertEqual(observed["state"], "complete")
        self.assertEqual(observed["gpu_count"], 0)

    async def test_same_credentials_reprobe_cannot_overwrite_new_generation(self) -> None:
        initial = await register_url(
            self.manager,
            "https://reprobe-race.invalid/user/alice/lab?token=same-token",
        )
        started = asyncio.Event()
        release = asyncio.Event()

        async def blocked_probe(lab_id: str, *, snapshot=None):
            started.set()
            await release.wait()
            return self.manager.lab_view(self.db.lab(lab_id))

        with patch.object(self.manager, "probe_lab", blocked_probe):
            stale = asyncio.create_task(run_registration_probe(self.manager, initial["lab_id"]))
            await asyncio.wait_for(started.wait(), 1)
            current_tasks = BackgroundTasks()
            await reprobe_lab(self.manager, initial["lab_id"], current_tasks)
            release.set()
            await stale

        observed = self.db.observation(initial["lab_id"])
        self.assertEqual(observed["state"], "pending")
        self.assertEqual(len(current_tasks.tasks), 1)

    async def test_reprobe_returns_pending_and_does_not_echo_token(self) -> None:
        initial = await register_url(
            self.manager,
            "https://node.invalid/user/alice/lab?token=private-token",
        )
        tasks = BackgroundTasks()
        view = await reprobe_lab(self.manager, initial["lab_id"], tasks)
        self.assertEqual(self.db.observation(initial["lab_id"])["state"], "pending")
        self.assertNotIn("private-token", str(view))
        self.assertEqual(len(tasks.tasks), 1)

    async def test_failed_reprobe_preserves_previous_observation(self) -> None:
        tasks = BackgroundTasks()
        initial = await register_url(
            self.manager,
            "https://cpu-keep.invalid/user/alice/lab?token=keep-token",
            tasks,
        )

        async def discover_ok(client):
            return {"hostname": "host-a", "ip": "10.0.0.16", "node_count": 1, "gpu_count": 0}

        with patch("jlab_manager.registration.discover_hardware", discover_ok):
            await self._run_background(tasks)
        self.assertEqual(self.db.observation(initial["lab_id"])["node_count"], 1)
        self.assertEqual(self.db.observation(initial["lab_id"])["gpu_count"], 0)

        reprobe_tasks = BackgroundTasks()
        await reprobe_lab(self.manager, initial["lab_id"], reprobe_tasks)
        # During pending reprobe, previous observed metadata remains intact
        pending_obs = self.db.observation(initial["lab_id"])
        self.assertEqual(pending_obs["state"], "pending")
        self.assertEqual(pending_obs["node_count"], 1)
        self.assertEqual(pending_obs["gpu_count"], 0)

        # Even if hardware discovery times out / fails, previous values are preserved instead of wiped to None
        async def discover_fail(client):
            return {"hostname": None, "ip": None, "node_count": None, "gpu_count": None}

        with patch("jlab_manager.registration.discover_hardware", discover_fail):
            await self._run_background(reprobe_tasks)
        after_obs = self.db.observation(initial["lab_id"])
        self.assertEqual(after_obs["hostname"], "host-a")
        self.assertEqual(after_obs["ip"], "10.0.0.16")
        self.assertEqual(after_obs["node_count"], 1)
        self.assertEqual(after_obs["gpu_count"], 0)

    async def test_concurrent_identical_posts_create_one_lab(self) -> None:
        values = ["https://same.invalid/user/a/lab?token=token"] * 8
        results = await asyncio.gather(*(register_url(self.manager, value) for value in values))
        self.assertEqual({item["lab_id"] for item in results}, {results[0]["lab_id"]})
        self.assertEqual(len(self.db.machines()), 1)
        self.assertEqual(len(self.db.labs(results[0]["machine"]["id"])), 1)

    async def test_stale_probe_cannot_overwrite_new_credentials(self) -> None:
        old_tasks = BackgroundTasks()
        initial = await register_url(
            self.manager,
            "https://race.invalid/user/alice/lab?token=old-token",
            old_tasks,
        )
        started = asyncio.Event()
        release = asyncio.Event()

        async def blocked_probe(lab_id: str, *, snapshot=None):
            started.set()
            await release.wait()
            return self.manager.lab_view(self.db.lab(lab_id))

        with patch.object(self.manager, "probe_lab", blocked_probe):
            stale = asyncio.create_task(run_registration_probe(self.manager, initial["lab_id"]))
            await asyncio.wait_for(started.wait(), 1)
            new_tasks = BackgroundTasks()
            await register_url(
                self.manager,
                "https://RACE.invalid/user/alice/lab?token=new-token",
                new_tasks,
            )
            release.set()
            await stale

        current = self.db.lab(initial["lab_id"])
        self.assertIsNotNone(current)
        self.assertEqual(self.manager.secrets.open(current["token_ciphertext"]), "new-token")
        self.assertEqual(self.db.observation(initial["lab_id"])["state"], "pending")
        self.assertEqual(len(new_tasks.tasks), 1)

    async def test_deleted_lab_ignores_late_probe_result(self) -> None:
        tasks = BackgroundTasks()
        initial = await register_url(
            self.manager,
            "https://delete-race.invalid/user/alice/lab",
            tasks,
        )
        started = asyncio.Event()
        release = asyncio.Event()

        async def blocked_probe(lab_id: str, *, snapshot=None):
            started.set()
            await release.wait()
            return self.manager.lab_view(self.db.lab(lab_id))

        with patch.object(self.manager, "probe_lab", blocked_probe):
            stale = asyncio.create_task(run_registration_probe(self.manager, initial["lab_id"]))
            await asyncio.wait_for(started.wait(), 1)
            self.db.execute("DELETE FROM labs WHERE id = ?", (initial["lab_id"],))
            release.set()
            await stale

        self.assertIsNone(self.db.lab(initial["lab_id"]))
        self.assertEqual(self.db.observation(initial["lab_id"])["state"], "unverified")
        row = self.db.connection.execute(
            "SELECT 1 FROM lab_observations WHERE lab_id = ?", (initial["lab_id"],)
        ).fetchone()
        self.assertIsNone(row)


if __name__ == "__main__":
    unittest.main()
