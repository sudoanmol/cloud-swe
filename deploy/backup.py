#!/usr/bin/env python3
"""
Path: deploy/backup.py
Used by: deploy/cloud-swe-backup.service.
Purpose: Copies the server's databases while it runs, then sends the copies and the image files to the encrypted restic
repository. Standard library only, plus the restic command.

The chats' databases are copied before state.db, so a restored server knows of everything a restored chat did, and maybe
of a few seconds more. A message the chat hasn't seen is delivered with the next one. A command it has no memory of never
runs a second time: a tool call that gets its number fails, and the agent tries again. Only a chat created, or taken back
to an earlier message, in those seconds can't be opened: restore the backup before that one, or start it anew.
"""

import os
import sqlite3
import subprocess
from pathlib import Path

DATA = Path(os.environ["DATA_DIR"])
STAGE = Path(os.environ["STAGE_DIR"])


def changed_at(database: Path) -> int:
    """When the database last changed, in nanoseconds: its log holds what isn't in the file itself yet."""
    log = database.with_name(database.name + "-wal")
    return max(path.stat().st_mtime_ns for path in (database, log) if path.exists())


def copy(database: Path, target: Path) -> None:
    """One consistent copy, whatever the server writes meanwhile: all pages are read in a single transaction."""
    partial = target.with_name(target.name + ".partial")
    partial.unlink(missing_ok=True)
    seen = changed_at(database)
    # mode=rw never creates the file, so a chat deleted just now is an error instead of an empty database.
    source = sqlite3.connect(f"{database.as_uri()}?mode=rw", uri=True, timeout=60)
    copied = sqlite3.connect(partial)

    try:
        source.backup(copied)
    finally:
        copied.close()
        source.close()

    os.utime(partial, ns=(seen, seen))
    partial.replace(target)


def copy_chats() -> None:
    folder = STAGE / "sessions"
    folder.mkdir(parents=True, exist_ok=True)
    live = {path.name: path for path in (DATA / "sessions").glob("*.db")}

    # A deleted chat leaves the next backup too. Older snapshots keep it until they expire.
    for stale in folder.iterdir():
        if stale.name not in live:
            stale.unlink()

    for name, database in live.items():
        target = folder / name

        try:
            if not target.exists() or target.stat().st_mtime_ns != changed_at(database):
                copy(database, target)
        except (OSError, ValueError, sqlite3.OperationalError):
            # Deleted since it was listed. Any other failure is real.
            if database.exists():
                raise


def restic(*args: str) -> None:
    subprocess.run(["restic", *args, "--host", "cloud-swe", "--quiet"], check=True)


def create_repository() -> None:
    """The first backup creates the repository. restic exits with 10 when there is none, and with 1 for any other fault."""
    if subprocess.run(["restic", "cat", "config", "--quiet"], capture_output=True).returncode == 10:
        subprocess.run(["restic", "init", "--quiet"], check=True)


copy_chats()
copy(DATA / "state.db", STAGE / "state.db")
create_repository()
restic("backup", str(STAGE), str(DATA / "attachments"))
restic("forget", "--prune", "--group-by", "host", "--keep-hourly", "48", "--keep-daily", "30", "--keep-weekly", "12")
