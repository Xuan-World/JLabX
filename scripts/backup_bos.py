#!/usr/bin/env python3
"""Online SQLite hot-backup and restore for JLabX (jlab-manager) via BOS (bcecmd).

Usage:
  JLAB_MANAGER_BOS_BACKUP_PREFIX=bos://your-bucket/jlx/backup python3 scripts/backup_bos.py backup [--force]
  python3 scripts/backup_bos.py restore --source bos://your-bucket/jlx/backup/latest.tar.gz
"""

from __future__ import annotations

import argparse
import datetime as dt
import fcntl
import hashlib
import json
import os
import re
import shutil
import socket
import sqlite3
import subprocess
import sys
import tarfile
import tempfile
from pathlib import Path

DEFAULT_BOS_PREFIX = ""
DEFAULT_CONCURRENCY = 512
DEFAULT_KEEP_HISTORY = 168  # 7 days of hourly snapshots
HISTORY_NAME_RE = re.compile(r"^backup-\d{8}-\d{6}\.tar\.gz$")


def normalize_bos_uri(uri: str) -> str:
    """Normalize bos://bucket/path or bos:/bucket/path to bcecmd's bos:/bucket/path."""
    s = uri.strip().rstrip("/")
    if s.startswith("bos://"):
        return "bos:/" + s[len("bos://"):]
    if s.startswith("bos:/"):
        return s
    return "bos:/" + s.lstrip("/")


def resolve_data_dir(explicit: str | None) -> Path:
    if explicit:
        return Path(explicit).expanduser()
    env_data = os.getenv("JLAB_MANAGER_DATA")
    if env_data:
        return Path(env_data).expanduser().parent
    return Path("~/.local/share/jlab-manager").expanduser()


def resolve_bcecmd(explicit: str | None) -> str:
    if explicit:
        return explicit
    found = shutil.which("bcecmd")
    if found:
        return found
    fallback = Path("~/configure/bos/linux-bcecmd-latest/bcecmd").expanduser()
    if fallback.is_file():
        return str(fallback)
    raise FileNotFoundError("bcecmd not found in PATH or ~/configure/bos/linux-bcecmd-latest/bcecmd")


def run_bcecmd(bcecmd: str, args: list[str]) -> str:
    cmd = [bcecmd, *args]
    res = subprocess.run(cmd, capture_output=True, text=True)
    if res.returncode != 0:
        msg = (res.stderr or res.stdout or "").strip()
        raise RuntimeError(f"bcecmd failed ({res.returncode}): {' '.join(cmd)}\n{msg}")
    return res.stdout


def hot_backup_sqlite(src_db: Path, dst_db: Path) -> dict[str, int]:
    """Create a consistent single-file snapshot of a live WAL SQLite database."""
    if not src_db.is_file():
        raise FileNotFoundError(f"SQLite database not found: {src_db}")
    src = sqlite3.connect(f"file:{src_db}?mode=ro", uri=True, timeout=30)
    dst = sqlite3.connect(str(dst_db), timeout=30)
    try:
        src.backup(dst)
        dst.commit()
        check = dst.execute("PRAGMA integrity_check").fetchone()
        if not check or str(check[0]).lower() != "ok":
            raise RuntimeError(f"SQLite backup integrity_check failed: {check}")
        counts: dict[str, int] = {}
        for table in ("machines", "labs", "terminal_aliases", "layout_presets"):
            try:
                row = dst.execute(f"SELECT COUNT(*) FROM {table}").fetchone()
                counts[table] = int(row[0]) if row else 0
            except sqlite3.Error:
                pass
        return counts
    finally:
        dst.close()
        src.close()


def sha256_files(paths: list[Path]) -> str:
    h = hashlib.sha256()
    for p in paths:
        h.update(p.name.encode("utf-8"))
        h.update(b"\0")
        if p.is_file():
            with p.open("rb") as f:
                for chunk in iter(lambda: f.read(65536), b""):
                    h.update(chunk)
        h.update(b"\0")
    return h.hexdigest()


def prune_bos_history(bcecmd: str, history_prefix: str, keep: int) -> int:
    if keep <= 0:
        return 0
    out = run_bcecmd(bcecmd, ["bos", "ls", f"{history_prefix}/"])
    names: list[str] = []
    for line in out.splitlines():
        parts = line.strip().split()
        if not parts:
            continue
        name = parts[-1].rsplit("/", 1)[-1]
        if HISTORY_NAME_RE.match(name):
            names.append(name)
    names.sort()
    to_delete = names[:-keep] if len(names) > keep else []
    for name in to_delete:
        run_bcecmd(bcecmd, ["bos", "rm", f"{history_prefix}/{name}", "--yes"])
    return len(to_delete)


def cmd_backup(args: argparse.Namespace) -> int:
    data_dir = resolve_data_dir(args.data_dir)
    db_path = data_dir / "manager.sqlite3"
    secret_path = Path(os.getenv("JLAB_MANAGER_SECRET_FILE", str(data_dir / "secret.key"))).expanduser()
    if not (args.bos_prefix or "").strip():
        raise ValueError("BOS backup prefix is required via --bos-prefix or JLAB_MANAGER_BOS_BACKUP_PREFIX")
    bos_prefix = normalize_bos_uri(args.bos_prefix)
    bcecmd = resolve_bcecmd(args.bcecmd)

    data_dir.mkdir(parents=True, exist_ok=True)
    lock_path = data_dir / ".backup_bos.lock"
    stamp_path = data_dir / ".last_backup_sha256"

    with lock_path.open("w") as lock_file:
        try:
            fcntl.flock(lock_file.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            print(f"[{dt.datetime.now().isoformat(timespec='seconds')}] backup already running, skipping")
            return 0

        now_local = dt.datetime.now().astimezone()
        ts_slug = now_local.strftime("%Y%m%d-%H%M%S")

        with tempfile.TemporaryDirectory(prefix="jlab-bos-backup-") as tmp:
            tmp_dir = Path(tmp)
            snap_db = tmp_dir / "manager.sqlite3"
            counts = hot_backup_sqlite(db_path, snap_db)

            hash_inputs = [snap_db]
            if secret_path.is_file():
                snap_secret = tmp_dir / "secret.key"
                shutil.copy2(secret_path, snap_secret)
                os.chmod(snap_secret, 0o600)
                hash_inputs.append(snap_secret)
            else:
                snap_secret = None

            digest = sha256_files(hash_inputs)
            prev_digest = stamp_path.read_text(encoding="utf-8").strip() if stamp_path.is_file() else ""
            if not args.force and prev_digest == digest:
                print(f"[{now_local.isoformat(timespec='seconds')}] unchanged (sha256={digest[:12]}), skipped")
                return 0

            meta = {
                "created_at": now_local.isoformat(timespec="seconds"),
                "hostname": socket.gethostname(),
                "sha256": digest,
                "db_bytes": snap_db.stat().st_size,
                "has_secret_key": snap_secret is not None,
                "counts": counts,
            }
            meta_path = tmp_dir / "meta.json"
            meta_path.write_text(json.dumps(meta, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

            archive_path = tmp_dir / f"backup-{ts_slug}.tar.gz"
            with tarfile.open(archive_path, "w:gz") as tar:
                tar.add(snap_db, arcname="manager.sqlite3")
                if snap_secret is not None:
                    tar.add(snap_secret, arcname="secret.key")
                tar.add(meta_path, arcname="meta.json")

            cp_flags = ["--yes", "--disable-bar", "--concurrency", str(args.concurrency)]
            history_uri = f"{bos_prefix}/history/backup-{ts_slug}.tar.gz"
            latest_uri = f"{bos_prefix}/latest.tar.gz"

            run_bcecmd(bcecmd, ["bos", "cp", str(archive_path), history_uri, *cp_flags])
            run_bcecmd(bcecmd, ["bos", "cp", str(archive_path), latest_uri, *cp_flags])
            stamp_path.write_text(digest + "\n", encoding="utf-8")

            pruned = prune_bos_history(bcecmd, f"{bos_prefix}/history", args.keep_history)
            size_kb = archive_path.stat().st_size / 1024.0
            print(
                f"[{now_local.isoformat(timespec='seconds')}] uploaded {size_kb:.1f}KB "
                f"(sha256={digest[:12]}, counts={counts}, pruned={pruned}) -> {latest_uri}"
            )
    return 0


def cmd_restore(args: argparse.Namespace) -> int:
    data_dir = resolve_data_dir(args.data_dir)
    db_path = data_dir / "manager.sqlite3"
    secret_path = Path(os.getenv("JLAB_MANAGER_SECRET_FILE", str(data_dir / "secret.key"))).expanduser()
    bcecmd = resolve_bcecmd(args.bcecmd)

    if not args.source and not (args.bos_prefix or "").strip():
        raise ValueError("Specify --source or set --bos-prefix / JLAB_MANAGER_BOS_BACKUP_PREFIX")
    source_uri = normalize_bos_uri(args.source) if args.source else f"{normalize_bos_uri(args.bos_prefix)}/latest.tar.gz"
    cp_flags = ["--yes", "--disable-bar", "--concurrency", str(args.concurrency)]

    with tempfile.TemporaryDirectory(prefix="jlab-bos-restore-") as tmp:
        tmp_dir = Path(tmp)
        archive_path = tmp_dir / "restore.tar.gz"
        run_bcecmd(bcecmd, ["bos", "cp", source_uri, str(archive_path), *cp_flags])

        extract_dir = tmp_dir / "extracted"
        extract_dir.mkdir()
        with tarfile.open(archive_path, "r:gz") as tar:
            for member in tar.getmembers():
                if member.name not in {"manager.sqlite3", "secret.key", "meta.json"} or not member.isfile():
                    continue
                tar.extract(member, extract_dir)

        restored_db = extract_dir / "manager.sqlite3"
        if not restored_db.is_file():
            raise RuntimeError(f"Archive {source_uri} does not contain manager.sqlite3")

        conn = sqlite3.connect(str(restored_db), timeout=30)
        try:
            check = conn.execute("PRAGMA integrity_check").fetchone()
            if not check or str(check[0]).lower() != "ok":
                raise RuntimeError(f"Restored DB failed integrity_check: {check}")
        finally:
            conn.close()

        data_dir.mkdir(parents=True, exist_ok=True)
        ts_slug = dt.datetime.now().strftime("%Y%m%d-%H%M%S")
        if db_path.exists():
            shutil.copy2(db_path, data_dir / f"manager.sqlite3.pre-restore-{ts_slug}.bak")
        if secret_path.exists():
            bak_secret = data_dir / f"secret.key.pre-restore-{ts_slug}.bak"
            shutil.copy2(secret_path, bak_secret)
            os.chmod(bak_secret, 0o600)

        for suffix in ("-wal", "-shm"):
            sidecar = Path(str(db_path) + suffix)
            if sidecar.exists():
                sidecar.unlink()

        shutil.copy2(restored_db, db_path)
        os.chmod(db_path, 0o600)

        restored_secret = extract_dir / "secret.key"
        if restored_secret.is_file():
            shutil.copy2(restored_secret, secret_path)
            os.chmod(secret_path, 0o600)

        meta_path = extract_dir / "meta.json"
        meta = json.loads(meta_path.read_text(encoding="utf-8")) if meta_path.is_file() else {}
        print(f"Restored {source_uri} -> {data_dir}")
        if meta:
            print(f"Snapshot meta: {json.dumps(meta, ensure_ascii=False)}")
        print("Restart jlab-manager to load the restored database.")
    return 0


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description="Hot-backup / restore jlab-manager SQLite + secret.key on BOS.")
    p.add_argument("--data-dir", default=None, help="Directory holding manager.sqlite3 (default: ~/.local/share/jlab-manager)")
    p.add_argument(
        "--bos-prefix",
        default=os.getenv("JLAB_MANAGER_BOS_BACKUP_PREFIX") or os.getenv("JLAB_MANAGER_BACKUP_BOS_PREFIX") or DEFAULT_BOS_PREFIX,
    )
    p.add_argument("--bcecmd", default=None, help="Path to bcecmd executable")
    p.add_argument("--concurrency", type=int, default=DEFAULT_CONCURRENCY, help="bcecmd --concurrency value (default: 512)")

    sub = p.add_subparsers(dest="command", required=True)
    b = sub.add_parser("backup", help="Create consistent SQLite snapshot and upload to BOS")
    b.add_argument("--force", action="store_true", help="Upload even if snapshot SHA256 matches last backup")
    b.add_argument("--keep-history", type=int, default=DEFAULT_KEEP_HISTORY, help="Number of historical snapshots to retain")
    b.set_defaults(func=cmd_backup)

    r = sub.add_parser("restore", help="Download snapshot from BOS and restore locally")
    r.add_argument("--source", default=None, help="Specific BOS tar.gz URI (defaults to <bos-prefix>/latest.tar.gz)")
    r.set_defaults(func=cmd_restore)
    return p


def main() -> int:
    parser = build_parser()
    args = parser.parse_args()
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
