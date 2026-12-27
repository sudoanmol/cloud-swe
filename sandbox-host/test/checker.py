"""Runs inside a sandbox. Programs that keep state on disk and in memory, and a check that none of it was lost, damaged
or done twice.

    checker.py start             begin a new set of programs, in a folder of its own
    checker.py check [--ended [n]]   print what is wrong, as a JSON list. --ended: the VM died, so no program need be
                                 alive, but the files that were flushed until `flushed` said n are there
    checker.py flushed           how many files are on the disk for good
    checker.py damage file|memory|counter|repeat   break one thing, to prove that `check` sees it
"""

import fcntl
import hashlib
import json
import os
import random
import re
import sqlite3
import subprocess
import sys
import time
from contextlib import contextmanager
from pathlib import Path

HOME = Path.home() / "check"
BLOB, KEPT = 256 * 1024, 40
PATTERN = 200 << 20
PROGRAMS = ["counter", "blobs", "commits", "rows", "pattern", "container"]


def append(path, line):
    with open(path, "a") as file:
        file.write(line + "\n")
        file.flush()
        os.fsync(file.fileno())


def blob(n):
    return random.Random(n).randbytes(BLOB)


def counter(folder):
    """Each line is a number and when it was written, so a pause of the whole VM shows too."""
    n = 0
    while True:
        n += 1
        with open(folder / "counter", "a") as file:
            file.write(f"{n} {time.monotonic():.3f}\n")
        time.sleep(0.1)


def blobs(folder):
    n = 0
    while True:
        n += 1
        with open(folder / f"blob-{n}", "wb") as file:
            file.write(blob(n))
            file.flush()
            os.fsync(file.fileno())
        append(folder / "blobs", str(n))
        (folder / f"blob-{n - KEPT}").unlink(missing_ok=True)
        time.sleep(0.2)


@contextmanager
def taking_turns(folder, what):
    """A program that writes and the check of what it wrote never overlap. The lock ends with its process."""
    with open(folder / f"{what}.lock", "w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        yield


def commits(folder):
    repo = folder / "repo"

    def git(*args):
        subprocess.run(["git", "-C", repo, *args], check=True, capture_output=True)

    subprocess.run(["git", "init", "-q", repo], check=True)
    for name, value in {"user.name": "Test", "user.email": "test@example.com", "core.fsync": "all", "gc.auto": "50",
                        "gc.autoDetach": "false"}.items():
        git("config", name, value)
    n = 0
    while True:
        n += 1
        (repo / f"file-{n % 30}").write_text(f"{n}\n" * 500)
        with taking_turns(folder, "repo"):
            git("add", "-A")
            git("commit", "-qm", str(n))
        time.sleep(0.2)


def rows(folder):
    db = sqlite3.connect(folder / "rows.db")
    db.execute("PRAGMA synchronous=FULL")
    db.execute("CREATE TABLE rows (n INTEGER PRIMARY KEY, body BLOB)")
    n = 0
    while True:
        n += 1
        with taking_turns(folder, "rows"), db:
            db.execute("INSERT INTO rows VALUES (?, ?)", (n, os.urandom(4000)))
        append(folder / "rows", str(n))
        time.sleep(0.1)


def pattern(folder):
    """Holds bytes that nothing can read back from a disk, and reads all of them again and again."""
    held = bytearray(os.urandom(PATTERN))
    right = hashlib.sha256(held).hexdigest()
    n = 0
    while True:
        n += 1
        if (folder / "damage-memory").exists():
            held[PATTERN // 2] ^= 1
            (folder / "damage-memory").unlink()
        same = hashlib.sha256(held).hexdigest() == right
        (folder / "pattern.new").write_text(json.dumps({"n": n, "ok": same}))
        (folder / "pattern.new").rename(folder / "pattern")
        if not same:
            append(folder / "pattern-bad", str(n))
        time.sleep(0.5)


def container(folder):
    name = f"check-{folder.name}"
    loop = "n=0; while true; do n=$((n+1)); echo $n >> /data/container; sleep 0.2; done"
    (folder / "data").mkdir()
    os.execlp("docker", "docker", "run", "--rm", "--name", name, "-v", f"{folder}/data:/data", "alpine:3.22", "sh", "-c", loop)


def folders():
    return sorted((f for f in HOME.glob("*") if f.is_dir()), key=lambda f: int(f.name))


def start():
    folder = HOME / str(len(folders()) + 1)
    folder.mkdir(parents=True)
    for name in PROGRAMS:
        with open(folder / f"{name}.log", "w") as log:
            child = subprocess.Popen(
                [sys.executable, __file__, "run", name, folder], stdin=subprocess.DEVNULL, stdout=log, stderr=log,
                start_new_session=True,
            )
        (folder / f"{name}.pid").write_text(str(child.pid))
    # Ready once each has done something.
    for _ in range(600):
        if all((folder / f).exists() for f in ["counter", "blobs", "repo/.git/refs/heads", "rows", "pattern", "data/container"]):
            return
        time.sleep(0.2)
    sys.exit("the programs did not start")


def numbers(path, wrong, unflushed=False):
    """The numbers in a file that must be 1, 2, 3 and so on. A power loss blanks the end of a file that wasn't flushed."""
    text = path.read_text() if path.exists() else ""
    lines = (text.rstrip("\0") if unflushed else text).splitlines()
    found = [line.split()[0] if line.split() else "" for line in lines]
    for i, line in enumerate(found):
        if line != str(i + 1):
            wrong.append(f"{path.name}: line {i + 1} is {line!r}")
            break
    return len(found)


def inspect(folder, alive):
    wrong, done = [], {}
    done["counter"] = numbers(folder / "counter", wrong, unflushed=not alive)
    done["container"] = numbers(folder / "data/container", wrong, unflushed=not alive)

    written = numbers(folder / "blobs", wrong)
    for n in range(max(1, written - KEPT + 2), written + 1):
        path = folder / f"blob-{n}"
        if not path.exists() and n <= numbers(folder / "blobs", []) - KEPT + 1:
            continue  # Made room for a newer one while we looked.
        if not path.exists() or path.read_bytes() != blob(n):
            wrong.append(f"blob {n} is wrong")
    done["blobs"] = written

    # It lists the objects before it reads the commits, so one made meanwhile would look like damage.
    with taking_turns(folder, "repo"):
        fsck = subprocess.run(["git", "-C", folder / "repo", "fsck", "--full", "--no-dangling"], capture_output=True, text=True)
    if fsck.returncode:
        wrong.append(f"git fsck: {(fsck.stdout + fsck.stderr)[:300]}")
    subjects = subprocess.run(["git", "-C", folder / "repo", "log", "--format=%s", "--reverse"], capture_output=True, text=True)
    commits_made = subjects.stdout.split()
    if commits_made != [str(n + 1) for n in range(len(commits_made))]:
        wrong.append("commits are missing or repeated")
    done["commits"] = len(commits_made)

    noted = numbers(folder / "rows", wrong)
    # A busy disk keeps a commit waiting for long, and SQLite only looks now and then whether the lock is free.
    with taking_turns(folder, "rows"):
        db = sqlite3.connect(folder / "rows.db")
        if (answer := db.execute("PRAGMA integrity_check").fetchone()[0]) != "ok":
            wrong.append(f"sqlite: {answer[:300]}")
        count, last = db.execute("SELECT count(*), max(n) FROM rows").fetchone()
        db.close()
    if count != last or count < noted:
        wrong.append(f"sqlite has {count} rows up to {last}, and {noted} were noted")
    done["rows"] = count

    if (folder / "pattern-bad").exists():
        wrong.append("memory changed")
    done["pattern"] = json.loads((folder / "pattern").read_text())["n"] if (folder / "pattern").exists() else 0

    if alive:
        for name in PROGRAMS:
            pid = (folder / f"{name}.pid").read_text()
            try:
                command = Path(f"/proc/{pid}/cmdline").read_bytes()
            except OSError:
                command = b""
            if not re.search(rb"checker\.py|docker", command):
                wrong.append(f"{name} is gone: {(folder / f'{name}.log').read_text()[-300:]}")
    return wrong, done


def flushed():
    print(numbers(folders()[-1] / "blobs", []))


def check(ended, least=0):
    wrong = []
    if numbers(folders()[-1] / "blobs", []) < least:
        wrong.append(f"the disk went back to before file {least}")
    for folder in folders():
        last = folder == folders()[-1]
        found, done = inspect(folder, alive=last and not ended)
        if last and not ended:
            # Each goes on, and not only its process.
            until = time.time() + 40
            while time.time() < until:
                again, now = inspect(folder, alive=True)
                still = [name for name in done if now[name] <= done[name]]
                if again or not still:
                    break
                time.sleep(1)
            found += again
            if still:
                found.append(f"{still} stand still")
        wrong += [f"{folder.name}: {problem}" for problem in dict.fromkeys(found)]
    print(json.dumps(wrong))


def longest_gap(last):
    """The longest time between two lines of the counter in the last seconds."""
    times = [float(line.split()[1]) for line in (folders()[-1] / "counter").read_text().splitlines() if len(line.split()) == 2]
    times = [t for t in times if t > times[-1] - last]
    print(json.dumps(max((b - a for a, b in zip(times, times[1:])), default=0)))


def damage(what):
    folder = folders()[-1]
    if what == "file":
        with open(folder / f"blob-{numbers(folder / 'blobs', []) - 2}", "r+b") as file:
            file.seek(1000)
            byte = file.read(1)
            file.seek(1000)
            file.write(bytes([byte[0] ^ 1]))
    elif what == "memory":
        (folder / "damage-memory").touch()
        time.sleep(3)
    elif what in ("counter", "repeat"):
        path = folder / "counter"
        lines = path.read_text().splitlines(keepends=True)
        lines[5:6] = [] if what == "counter" else [lines[5], lines[5]]
        path.write_text("".join(lines))


match sys.argv[1:]:
    case ["run", name, folder]:
        globals()[name](Path(folder))
    case ["start"]:
        start()
    case ["check"]:
        check(False)
    case ["check", "--ended", *least]:
        check(True, *map(int, least))
    case ["flushed"]:
        flushed()
    case ["gap", last]:
        longest_gap(float(last))
    case ["damage", what]:
        damage(what)
    case _:
        sys.exit(__doc__)
