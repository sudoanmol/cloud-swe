#!/usr/bin/env python3
"""
Copies the server's database while it runs, then sends the copy, the files of the chats and the keys of the tunnels to the
encrypted restic repository.
Standard library only, plus the restic command.
"""

import os
import sqlite3
import subprocess
from pathlib import Path

DATA = Path(os.environ["DATA_DIR"])
STAGE = Path(os.environ["STAGE_DIR"])


def copy(database: Path, target: Path) -> None:
    """One consistent copy, whatever the server writes meanwhile: all pages are read in a single transaction."""
    partial = target.with_name(target.name + ".partial")
    partial.unlink(missing_ok=True)
    # mode=rw never creates the file, so a missing database is an error instead of an empty backup.
    source = sqlite3.connect(f"{database.as_uri()}?mode=rw", uri=True, timeout=60)
    copied = sqlite3.connect(partial)

    try:
        source.backup(copied)
    finally:
        copied.close()
        source.close()

    partial.replace(target)


def restic(*args: str) -> None:
    subprocess.run(["restic", *args, "--host", "cloud-swe", "--quiet"], check=True)


def create_repository() -> None:
    """The first backup creates the repository. restic exits with 10 when there is none, and with 1 for any other fault."""
    if subprocess.run(["restic", "cat", "config", "--quiet"], capture_output=True).returncode == 10:
        subprocess.run(["restic", "init", "--quiet"], check=True)


STAGE.mkdir(exist_ok=True)
copy(DATA / "state.db", STAGE / "state.db")
create_repository()
# A server that has just been set up has no files yet, and restic fails on a folder that isn't there.
files = DATA / "attachments"
folders = [STAGE, *([files] if files.is_dir() else [])]

# Only a server with sandboxes in the cloud has these (cloud-swe-backup-tunnels.conf).
if keys := os.environ.get("CREDENTIALS_DIRECTORY"):
    folders.append(Path(keys))

restic("backup", *map(str, folders))
restic("forget", "--prune", "--group-by", "host", "--keep-hourly", "48", "--keep-daily", "30", "--keep-weekly", "12")
