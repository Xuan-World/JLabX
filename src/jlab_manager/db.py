from __future__ import annotations

import json
import sqlite3
import threading
import uuid
from contextlib import contextmanager
from uuid import uuid4
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterator


def now() -> str:
    return datetime.now(timezone.utc).isoformat()


def make_id(prefix: str) -> str:
    return f"{prefix}_{uuid.uuid4().hex[:12]}"


def make_generation() -> str:
    return uuid4().hex


class Database:
    def __init__(self, path: str | Path) -> None:
        self.path = str(path)
        if self.path != ":memory:":
            Path(self.path).parent.mkdir(parents=True, exist_ok=True)
        self.connection = sqlite3.connect(self.path, check_same_thread=False, timeout=30)
        self.connection.row_factory = sqlite3.Row
        self._lock = threading.RLock()
        self.connection.execute("PRAGMA foreign_keys = ON")
        self.connection.execute("PRAGMA journal_mode = WAL")
        self.setup()

    def setup(self) -> None:
        self.connection.executescript(
            """
            CREATE TABLE IF NOT EXISTS machines (
                id TEXT PRIMARY KEY,
                display_name TEXT NOT NULL,
                host TEXT NOT NULL DEFAULT '',
                machine_count INTEGER NOT NULL DEFAULT 1,
                gpu_count INTEGER NOT NULL DEFAULT 0,
                note TEXT NOT NULL DEFAULT '',
                sort_order INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS labs (
                id TEXT PRIMARY KEY,
                machine_id TEXT NOT NULL REFERENCES machines(id) ON DELETE CASCADE,
                display_name TEXT NOT NULL,
                lab_url TEXT NOT NULL,
                base_url TEXT NOT NULL,
                token_ciphertext TEXT,
                status TEXT NOT NULL DEFAULT 'unverified',
                capabilities TEXT NOT NULL DEFAULT '{}',
                jupyter_version TEXT,
                last_checked TEXT,
                last_error TEXT,
                probe_generation TEXT NOT NULL DEFAULT '',
                cached_terminals TEXT NOT NULL DEFAULT '[]',
                terminal_order TEXT NOT NULL DEFAULT '[]',
                folded_terminals TEXT NOT NULL DEFAULT '[]',
                marked_terminals TEXT NOT NULL DEFAULT '[]',
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS labs_base_url_idx ON labs(base_url);
            CREATE TABLE IF NOT EXISTS lab_observations (
                lab_id TEXT PRIMARY KEY REFERENCES labs(id) ON DELETE CASCADE,
                state TEXT NOT NULL DEFAULT 'unverified',
                checked_at TEXT,
                hostname TEXT,
                ip TEXT,
                node_count INTEGER,
                gpu_count INTEGER,
                probe_generation TEXT NOT NULL DEFAULT ''
            );
            CREATE TABLE IF NOT EXISTS machine_aliases (
                machine_id TEXT PRIMARY KEY REFERENCES machines(id) ON DELETE CASCADE,
                explicit INTEGER NOT NULL DEFAULT 0
            );
            CREATE TABLE IF NOT EXISTS preferences (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                machine_id TEXT,
                lab_id TEXT,
                term_scrollback TEXT NOT NULL DEFAULT '5000',
                updated_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS layout_presets (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                layout TEXT NOT NULL,
                splits TEXT NOT NULL DEFAULT '{}',
                windows TEXT NOT NULL DEFAULT '[]',
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS terminal_aliases (
                lab_id TEXT NOT NULL REFERENCES labs(id) ON DELETE CASCADE,
                name TEXT NOT NULL,
                alias TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                PRIMARY KEY (lab_id, name)
            );
            CREATE TABLE IF NOT EXISTS terminal_runtime_state (
                lab_id TEXT NOT NULL REFERENCES labs(id) ON DELETE CASCADE,
                name TEXT NOT NULL,
                rows INTEGER,
                cols INTEGER,
                mouse_modes TEXT NOT NULL DEFAULT '{}',
                updated_at TEXT NOT NULL,
                PRIMARY KEY (lab_id, name)
            );
            CREATE TABLE IF NOT EXISTS workspace_state (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                layout TEXT NOT NULL DEFAULT 'single',
                active_pane INTEGER NOT NULL DEFAULT 0,
                active_preset_id TEXT,
                active_desktop_id TEXT NOT NULL DEFAULT '',
                splits TEXT NOT NULL DEFAULT '{}',
                windows TEXT NOT NULL DEFAULT '[]',
                desktops TEXT NOT NULL DEFAULT '[]',
                updated_at TEXT NOT NULL
            );
            """
        )
        for table, column, default_sql in (
            ("machines", "sort_order", "0"),
            ("labs", "probe_generation", "''"),
            ("labs", "cached_terminals", "'[]'"),
            ("labs", "terminal_order", "'[]'"),
            ("labs", "folded_terminals", "'[]'"),
            ("labs", "marked_terminals", "'[]'"),
            ("lab_observations", "probe_generation", "''"),
            ("preferences", "term_scrollback", "'5000'"),
            ("workspace_state", "active_desktop_id", "''"),
            ("workspace_state", "desktops", "'[]'"),
        ):
            columns = {
                row[1] for row in self.connection.execute(f"PRAGMA table_info({table})")
            }
            if column not in columns:
                self.connection.execute(
                    f"ALTER TABLE {table} ADD COLUMN {column} TEXT NOT NULL DEFAULT {default_sql}"
                )
        self.connection.execute("PRAGMA user_version = 2")
        self.connection.commit()

    def close(self) -> None:
        with self._lock:
            self.connection.close()

    @contextmanager
    def transaction(self) -> Iterator[sqlite3.Connection]:
        """Run a short write transaction while serializing this connection."""
        with self._lock:
            self.connection.execute("BEGIN IMMEDIATE")
            try:
                yield self.connection
            except BaseException:
                self.connection.rollback()
                raise
            else:
                self.connection.commit()

    def execute(self, query: str, params: tuple[Any, ...] = ()) -> sqlite3.Cursor:
        with self._lock:
            cursor = self.connection.execute(query, params)
            self.connection.commit()
            return cursor

    def machine(self, machine_id: str) -> sqlite3.Row | None:
        with self._lock:
            return self.connection.execute("SELECT * FROM machines WHERE id = ?", (machine_id,)).fetchone()

    def machines(self) -> list[sqlite3.Row]:
        with self._lock:
            return list(self.connection.execute("SELECT * FROM machines ORDER BY sort_order, created_at, id"))

    def labs(self, machine_id: str) -> list[sqlite3.Row]:
        with self._lock:
            return list(self.connection.execute("SELECT * FROM labs WHERE machine_id = ? ORDER BY created_at", (machine_id,)))

    def lab(self, lab_id: str) -> sqlite3.Row | None:
        with self._lock:
            return self.connection.execute("SELECT * FROM labs WHERE id = ?", (lab_id,)).fetchone()

    def labs_by_base(self, base_url: str) -> list[sqlite3.Row]:
        with self._lock:
            return list(self.connection.execute(
                "SELECT * FROM labs WHERE base_url = ? ORDER BY created_at, id", (base_url,)))

    def machine_for_host(self, host: str) -> sqlite3.Row | None:
        with self._lock:
            return self.connection.execute(
                "SELECT * FROM machines WHERE lower(host) = lower(?) ORDER BY created_at, id LIMIT 1",
                (host,),
            ).fetchone()

    def preference(self) -> sqlite3.Row | None:
        with self._lock:
            return self.connection.execute("SELECT * FROM preferences WHERE id = 1").fetchone()

    def presets(self) -> list[sqlite3.Row]:
        with self._lock:
            return list(self.connection.execute("SELECT * FROM layout_presets ORDER BY created_at, id"))

    def preset(self, preset_id: str) -> sqlite3.Row | None:
        with self._lock:
            return self.connection.execute("SELECT * FROM layout_presets WHERE id = ?", (preset_id,)).fetchone()

    def terminal_aliases(self) -> dict[str, str]:
        with self._lock:
            rows = self.connection.execute("SELECT lab_id, name, alias FROM terminal_aliases").fetchall()
        return {f"{row['lab_id']}:{row['name']}": row["alias"] for row in rows if row["alias"]}

    def set_terminal_alias(self, lab_id: str, name: str, alias: str) -> None:
        clean = alias.strip()
        if not clean:
            self.execute("DELETE FROM terminal_aliases WHERE lab_id = ? AND name = ?", (lab_id, name))
            return
        self.execute(
            "INSERT INTO terminal_aliases(lab_id, name, alias, updated_at) VALUES(?,?,?,?) "
            "ON CONFLICT(lab_id, name) DO UPDATE SET alias = excluded.alias, updated_at = excluded.updated_at",
            (lab_id, name, clean, now()),
        )

    def remove_terminal_aliases(self, lab_id: str, names: set[str]) -> None:
        if not names:
            return
        with self.transaction() as connection:
            connection.executemany(
                "DELETE FROM terminal_aliases WHERE lab_id = ? AND name = ?",
                [(lab_id, name) for name in names],
            )

    @staticmethod
    def _decode_cached_terminals(raw: Any) -> list[dict[str, Any]]:
        if not isinstance(raw, str) or not raw:
            return []
        try:
            parsed = json.loads(raw)
        except ValueError:
            return []
        if not isinstance(parsed, list):
            return []
        cleaned: list[dict[str, Any]] = []
        seen: set[str] = set()
        for item in parsed:
            if not isinstance(item, dict):
                continue
            name = str(item.get("name") or "").strip()
            if not name or name in seen:
                continue
            seen.add(name)
            entry: dict[str, Any] = {"name": name}
            if "open_in_lab" in item:
                entry["open_in_lab"] = bool(item["open_in_lab"])
            if "is_current" in item:
                entry["is_current"] = bool(item["is_current"])
            if isinstance(item.get("last_activity"), str):
                entry["last_activity"] = item["last_activity"]
            cleaned.append(entry)
        return cleaned

    def cached_terminals(self, row: sqlite3.Row | dict[str, Any] | None) -> list[dict[str, Any]]:
        if row is None:
            return []
        keys = row.keys() if hasattr(row, "keys") else ()
        raw = row["cached_terminals"] if "cached_terminals" in keys else "[]"
        return self._decode_cached_terminals(raw)

    def set_cached_terminals(self, lab_id: str, items: list[Any]) -> None:
        normalized = self._decode_cached_terminals(json.dumps(items[:100], ensure_ascii=False))
        self.execute(
            "UPDATE labs SET cached_terminals = ? WHERE id = ?",
            (json.dumps(normalized, ensure_ascii=False), lab_id),
        )

    def add_cached_terminal(self, lab_id: str, name: str) -> None:
        clean = name.strip()
        if not clean:
            return
        row = self.lab(lab_id)
        if row is None:
            return
        items = self.cached_terminals(row)
        if not any(item["name"] == clean for item in items):
            items.append({"name": clean, "open_in_lab": True})
            self.set_cached_terminals(lab_id, items)

    def remove_cached_terminals(self, lab_id: str, names: set[str]) -> None:
        if not names:
            return
        row = self.lab(lab_id)
        if row is None:
            return
        items = [item for item in self.cached_terminals(row) if item["name"] not in names]
        self.set_cached_terminals(lab_id, items)

    @staticmethod
    def _decode_terminal_order(raw: Any) -> list[str]:
        if not isinstance(raw, str) or not raw:
            return []
        try:
            parsed = json.loads(raw)
        except ValueError:
            return []
        if not isinstance(parsed, list):
            return []
        cleaned: list[str] = []
        seen: set[str] = set()
        for item in parsed:
            if not isinstance(item, str):
                continue
            name = item.strip()
            if not name or name in seen:
                continue
            seen.add(name)
            cleaned.append(name)
        return cleaned

    def terminal_order(self, row: sqlite3.Row | dict[str, Any] | None) -> list[str]:
        if row is None:
            return []
        keys = row.keys() if hasattr(row, "keys") else ()
        raw = row["terminal_order"] if "terminal_order" in keys else "[]"
        return self._decode_terminal_order(raw)

    def set_terminal_order(self, lab_id: str, names: list[str]) -> list[str]:
        cleaned = self._decode_terminal_order(json.dumps(names[:500], ensure_ascii=False))
        self.execute(
            "UPDATE labs SET terminal_order = ? WHERE id = ?",
            (json.dumps(cleaned, ensure_ascii=False), lab_id),
        )
        return cleaned

    def remove_terminal_order_names(self, lab_id: str, names: set[str]) -> None:
        if not names:
            return
        row = self.lab(lab_id)
        if row is None:
            return
        existing = self.terminal_order(row)
        filtered = [name for name in existing if name not in names]
        if len(filtered) != len(existing):
            self.set_terminal_order(lab_id, filtered)

    def _terminal_name_list(self, row: sqlite3.Row | dict[str, Any] | None, column: str) -> list[str]:
        if row is None:
            return []
        keys = row.keys() if hasattr(row, "keys") else ()
        raw = row[column] if column in keys else "[]"
        return self._decode_terminal_order(raw)

    def _set_terminal_name_list(self, lab_id: str, column: str, names: list[str]) -> list[str]:
        cleaned = self._decode_terminal_order(json.dumps(names[:500], ensure_ascii=False))
        self.execute(
            f"UPDATE labs SET {column} = ? WHERE id = ?",
            (json.dumps(cleaned, ensure_ascii=False), lab_id),
        )
        return cleaned

    def _remove_terminal_name_list(self, lab_id: str, column: str, names: set[str]) -> None:
        if not names:
            return
        row = self.lab(lab_id)
        if row is None:
            return
        existing = self._terminal_name_list(row, column)
        filtered = [name for name in existing if name not in names]
        if len(filtered) != len(existing):
            self._set_terminal_name_list(lab_id, column, filtered)

    def folded_terminals(self, row: sqlite3.Row | dict[str, Any] | None) -> list[str]:
        return self._terminal_name_list(row, "folded_terminals")

    def set_folded_terminals(self, lab_id: str, names: list[str]) -> list[str]:
        return self._set_terminal_name_list(lab_id, "folded_terminals", names)

    def remove_folded_terminal_names(self, lab_id: str, names: set[str]) -> None:
        self._remove_terminal_name_list(lab_id, "folded_terminals", names)

    def marked_terminals(self, row: sqlite3.Row | dict[str, Any] | None) -> list[str]:
        return self._terminal_name_list(row, "marked_terminals")

    def set_marked_terminals(self, lab_id: str, names: list[str]) -> list[str]:
        return self._set_terminal_name_list(lab_id, "marked_terminals", names)

    def remove_marked_terminal_names(self, lab_id: str, names: set[str]) -> None:
        self._remove_terminal_name_list(lab_id, "marked_terminals", names)

    def workspace_state(self) -> sqlite3.Row | None:
        with self._lock:
            return self.connection.execute("SELECT * FROM workspace_state WHERE id = 1").fetchone()

    def machine_alias_is_explicit(self, machine_id: str) -> bool:
        with self._lock:
            row = self.connection.execute(
                "SELECT explicit FROM machine_aliases WHERE machine_id = ?", (machine_id,)).fetchone()
        # Rows created before automatic registration are user-owned aliases.
        return row is None or bool(row["explicit"])

    def mark_machine_alias_explicit(self, machine_id: str) -> None:
        self.execute(
            "INSERT INTO machine_aliases(machine_id, explicit) VALUES(?, 1) "
            "ON CONFLICT(machine_id) DO UPDATE SET explicit = 1",
            (machine_id,),
        )

    def machine_display_name(self, machine: sqlite3.Row) -> str:
        if self.machine_alias_is_explicit(machine["id"]):
            return machine["display_name"]
        with self._lock:
            rows = self.connection.execute(
                "SELECT DISTINCT hostname FROM lab_observations o "
                "JOIN labs l ON l.id = o.lab_id "
                "WHERE l.machine_id = ? AND o.state IN ('complete', 'partial') "
                "AND o.hostname IS NOT NULL AND trim(o.hostname) <> ''",
                (machine["id"],),
            ).fetchall()
        names = {row["hostname"] for row in rows}
        return next(iter(names)) if len(names) == 1 else machine["display_name"]

    def observation(self, lab_id: str) -> dict[str, Any]:
        with self._lock:
            row = self.connection.execute(
                "SELECT state, checked_at, hostname, ip, node_count, gpu_count "
                "FROM lab_observations WHERE lab_id = ?", (lab_id,)
            ).fetchone()
        if row is None:
            return {
                "state": "unverified", "checked_at": None, "hostname": None,
                "ip": None, "node_count": None, "gpu_count": None,
            }
        return dict(row)

    def begin_observation(self, lab_id: str) -> sqlite3.Row | None:
        """Start a probe and return its immutable endpoint/credential generation."""
        with self.transaction() as connection:
            row = connection.execute(
                "SELECT id, base_url, token_ciphertext FROM labs WHERE id = ?", (lab_id,)
            ).fetchone()
            if row is None:
                return None
            generation = make_generation()
            connection.execute(
                "UPDATE labs SET probe_generation = ?, updated_at = ? WHERE id = ?",
                (generation, now(), lab_id),
            )
            connection.execute(
                "INSERT INTO lab_observations(lab_id, state, checked_at, hostname, ip, node_count, gpu_count, probe_generation) "
                "VALUES(?, 'pending', NULL, NULL, NULL, NULL, NULL, ?) "
                "ON CONFLICT(lab_id) DO UPDATE SET state='pending', probe_generation=excluded.probe_generation",
                (lab_id, generation),
            )
            return connection.execute(
                "SELECT id, base_url, token_ciphertext, probe_generation FROM labs WHERE id = ?", (lab_id,)
            ).fetchone()

    def finish_observation(
        self,
        lab_id: str,
        expected_base_url: str,
        expected_token_ciphertext: str | None,
        expected_generation: str,
        state: str,
        checked_at: str,
        values: dict[str, Any] | None = None,
    ) -> bool:
        has_values = bool(values) and state != "unavailable"
        values = values or {}
        gpu_count = values.get("gpu_count")
        if has_values and gpu_count is None:
            gpu_count = 0
        with self.transaction() as connection:
            row = connection.execute(
                "SELECT base_url, token_ciphertext, probe_generation FROM labs WHERE id = ?", (lab_id,)
            ).fetchone()
            if row is None or row["base_url"] != expected_base_url or row["probe_generation"] != expected_generation or (
                row["token_ciphertext"] != expected_token_ciphertext
                and not (row["token_ciphertext"] is None and expected_token_ciphertext is None)
            ):
                return False
            if has_values:
                cursor = connection.execute(
                    "UPDATE lab_observations SET state=?, checked_at=?, "
                    "hostname=COALESCE(?, hostname), ip=COALESCE(?, ip), "
                    "node_count=COALESCE(?, node_count), gpu_count=COALESCE(?, gpu_count) "
                    "WHERE lab_id = ? AND probe_generation = ?",
                    (
                        state, checked_at, values.get("hostname"), values.get("ip"),
                        values.get("node_count"), gpu_count, lab_id, expected_generation,
                    ),
                )
            else:
                # Preserve previously observed hardware metadata if a transient reprobe fails or host is offline.
                cursor = connection.execute(
                    "UPDATE lab_observations SET "
                    "state=CASE WHEN hostname IS NOT NULL OR node_count IS NOT NULL THEN 'partial' ELSE ? END, "
                    "checked_at=? "
                    "WHERE lab_id = ? AND probe_generation = ?",
                    (state, checked_at, lab_id, expected_generation),
                )
            return cursor.rowcount == 1

    def terminal_runtime_states(self) -> list[dict[str, Any]]:
        with self._lock:
            rows = self.connection.execute(
                "SELECT lab_id, name, rows, cols, mouse_modes FROM terminal_runtime_state"
            ).fetchall()
        out: list[dict[str, Any]] = []
        for row in rows:
            try:
                modes = json.loads(row["mouse_modes"])
                if not isinstance(modes, dict):
                    modes = {}
            except (TypeError, ValueError):
                modes = {}
            out.append({
                "lab_id": row["lab_id"],
                "name": row["name"],
                "rows": row["rows"],
                "cols": row["cols"],
                "mouse_modes": {str(k): str(v) for k, v in modes.items() if v in ("h", "l")},
            })
        return out

    def save_terminal_runtime_state(
        self,
        lab_id: str,
        name: str,
        *,
        rows: int | None = None,
        cols: int | None = None,
        mouse_modes: dict[str, str] | None = None,
    ) -> None:
        with self.transaction() as connection:
            existing = connection.execute(
                "SELECT rows, cols, mouse_modes FROM terminal_runtime_state WHERE lab_id = ? AND name = ?",
                (lab_id, name),
            ).fetchone()
            next_rows = rows if rows is not None else (existing["rows"] if existing else None)
            next_cols = cols if cols is not None else (existing["cols"] if existing else None)
            if mouse_modes is not None:
                next_modes = json.dumps(mouse_modes, ensure_ascii=False)
            elif existing:
                next_modes = existing["mouse_modes"]
            else:
                next_modes = "{}"
            connection.execute(
                "INSERT INTO terminal_runtime_state(lab_id, name, rows, cols, mouse_modes, updated_at) "
                "VALUES(?,?,?,?,?,?) "
                "ON CONFLICT(lab_id, name) DO UPDATE SET "
                "rows=excluded.rows, cols=excluded.cols, mouse_modes=excluded.mouse_modes, updated_at=excluded.updated_at",
                (lab_id, name, next_rows, next_cols, next_modes, now()),
            )

    def delete_terminal_runtime_states(self, lab_id: str, names: set[str]) -> None:
        if not names:
            return
        with self.transaction() as connection:
            connection.executemany(
                "DELETE FROM terminal_runtime_state WHERE lab_id = ? AND name = ?",
                [(lab_id, name) for name in names],
            )


def decode_capabilities(raw: str) -> dict[str, Any]:
    try:
        value = json.loads(raw)
        return value if isinstance(value, dict) else {}
    except json.JSONDecodeError:
        return {}
