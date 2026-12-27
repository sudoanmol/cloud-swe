#!/usr/bin/env python3
"""Tries to lose work on a sandbox server: crashes, full memory, a full disk, and an hour of everything at random.

Run it as root on a test server that holds nobody's sandboxes. Each sandbox runs checker.py, which notices when anything
was lost, damaged or done twice. It deletes the sandboxes it made.

    torture.py checker                  damage a sandbox on purpose, and see the checker notice
    torture.py smoke                    one sandbox through a sleep, a copy and its end: enough for a small machine
    torture.py secrets                  look for a planted secret on the disk, in the memory image and in all logs
    torture.py crashes [kind ...]       kill cswe-host at each step (needs a build with the tag crashpoints)
    torture.py memory [case ...]        the memory cases, by name: see the functions called case_...
    torture.py quick                    three of them, made small: a part of `bun run test --vm`
    torture.py random [minutes] [seed]  everything at once
    torture.py end reboot|cut           reboot this server, or cut its power, while sandboxes work. Then unlock it (any
                                        call of the app server does) and run `torture.py ended`
    torture.py measure [sandboxes]      what builds cost in memory and time with the settings in /etc/cswe/host.env
"""

import errno
import json
import os
import random
import socket
import subprocess
import sys
import threading
import time
import traceback
import urllib.error
import urllib.request
import uuid
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

GB = 1 << 30
DATA = Path("/srv/cswe")
CRASH = Path("/run/cswe-crash")
CHECKER = Path(__file__).with_name("checker.py").read_bytes()


def say(*words):
    print(time.strftime("%H:%M:%S"), *words, flush=True)


class Refused(Exception):
    def __init__(self, status, code):
        super().__init__(f"{status} {code}")
        self.status, self.code = status, code


def api(method, path, body=None, timeout=300):
    """One call. The service may be restarting, so a call that found nobody there is made again: it did nothing."""
    data = body if isinstance(body, bytes) or body is None else json.dumps(body).encode()
    until = time.time() + 60
    while True:
        request = urllib.request.Request(f"http://127.0.0.1:7070/v1{path}", data, method=method)
        request.add_header("Authorization", "Bearer " + Path("/etc/cswe/token").read_text().strip())
        try:
            with urllib.request.urlopen(request, timeout=timeout) as response:
                return json.loads(response.read())
        except urllib.error.HTTPError as error:
            raise Refused(error.code, json.loads(error.read())["error"]) from None
        except urllib.error.URLError as error:
            if not isinstance(error.reason, ConnectionRefusedError) or time.time() > until:
                raise
            time.sleep(0.2)


def run(*command):
    return subprocess.run(command, check=True, capture_output=True, text=True).stdout.strip()


def available():
    for line in Path("/proc/meminfo").read_text().splitlines():
        if line.startswith("MemAvailable"):
            return int(line.split()[1]) * 1024


def their_limit():
    """What all sandboxes together may use, how often they were at that limit, and how often it ended a program."""
    group = Path("/sys/fs/cgroup/cswe.slice")
    most, events = (group / "memory.max").read_text().strip(), (group / "memory.events").read_text().split()
    expect(most != "max", "nothing limits what all sandboxes may use")
    return int(most), *(int(events[events.index(what) + 1]) for what in ("max", "oom_kill"))


def journal(since):
    return run("journalctl", "-u", "cswe-host", "-u", "cswe-vm@*", "--since", f"@{int(since)}", "--no-pager", "-o", "cat")


def service():
    return run("systemctl", "show", "--property=MainPID", "--value", "cswe-host")


def events(since, name):
    """What the server's log says happened, by the name of the event."""
    lines = [json.loads(line) for line in journal(since).splitlines() if line.startswith("{")]
    return [line for line in lines if line["event"] == name]


def expect(true, *what):
    if not true:
        raise AssertionError(" ".join(map(str, what)))


def wait_for(what, true, seconds=60):
    until = time.time() + seconds
    while not true():
        expect(time.time() < until, "waited in vain:", what)
        time.sleep(0.1)


class Sandbox:
    all = []

    def __init__(self, checked=True, source=None):
        self.id, self.flushed = str(uuid.uuid4()), 0
        Sandbox.all.append(self)
        made = ("POST", f"{source.path}/copies", {"id": self.id}) if source else ("PUT", self.path, {})
        # Asked again like the app server does, while it starts or there is no room.
        until = time.time() + 600
        while True:
            try:
                if api(*made[:2], {**made[2], "installationId": "torture", "chat": self.id})["state"] == "running":
                    break
            except Refused as refused:
                if refused.code != "no_memory" or time.time() > until:
                    raise
            except ConnectionError:
                pass  # The service was killed.
            time.sleep(1)
        # Its address says which slot it has (host/place.go).
        address = self.sh("grep -o 'cswe.ip=[0-9.]*' /proc/cmdline | cut -d= -f2").split(".")
        self.uid = 200_000 + (int(address[2]) * 256 + int(address[3])) // 4
        self.folder = DATA / "sandboxes" / str(self.uid)
        if source:
            return
        api("PUT", f"{self.path}/file?path=checker.py", CHECKER)
        if checked:
            self.sh("docker image inspect alpine:3.22 >/dev/null || docker pull -q alpine:3.22", 300)
            self.sh("python3 checker.py start", 300)

    @property
    def path(self):
        return f"/sandboxes/{self.id}"

    def sh(self, command, timeout=60, code=0):
        ran = api("POST", f"{self.path}/exec", {"command": f"( {command}\n) 2>&1", "timeoutMs": timeout * 1000}, timeout + 60)
        expect(code is None or ran["exitCode"] == code, f"exit code {ran['exitCode']}:", command[:80], ran["stdout"][-500:])
        return ran["stdout"].strip()

    def begin(self, command):
        """Starts a program that goes on by itself."""
        self.sh(f"nohup sh -c '{command}' >/dev/null 2>&1 </dev/null &")

    def state(self):
        return api("GET", self.path)["state"]

    def work(self, seconds=600):
        """Marks it as working, and wakes it. Refused when there is no room."""
        until = time.time() + 180
        while api("POST", f"{self.path}/resume", {"workingSeconds": seconds})["state"] != "running":
            expect(time.time() < until, "it doesn't start")
            time.sleep(0.5)

    def idle(self):
        """Its work ends in a second. Its idle time is an hour, so only a want of memory puts it to sleep."""
        api("POST", f"{self.path}/resume", {"workingSeconds": 1})
        api("POST", f"{self.path}/renew", {"idleSeconds": 3600})

    def pause(self):
        """Asked again while a call is under way in it."""
        until = time.time() + 180
        while True:
            try:
                return api("POST", f"{self.path}/pause", timeout=1800)
            except Refused as refused:
                if refused.code != "busy" or time.time() > until:
                    raise
                time.sleep(0.2)

    def copy(self):
        child = Sandbox(source=self)
        child.flushed = self.flushed
        return child

    def check(self, ended=False):
        what = f"--ended {self.flushed}" if ended else ""
        wrong = json.loads(self.sh(f"python3 checker.py check {what}", 240).splitlines()[-1])
        expect(not wrong, self.id, wrong)

    def note(self):
        """Remembers how much is on the disk for good, which must be there after the VM died."""
        self.flushed = int(self.sh("python3 checker.py flushed"))
        return self.flushed

    def gap(self, since):
        return json.loads(self.sh(f"python3 checker.py gap {time.time() - since:.0f}"))

    def boot_id(self):
        return self.sh("cat /proc/sys/kernel/random/boot_id")

    def clear(self, seconds=5):
        """Clears its file cache the way cswe-host does, but now."""
        with socket.socket(socket.AF_UNIX) as conn:
            conn.settimeout(seconds)
            conn.connect(str(self.folder / "vsock.sock"))
            conn.sendall(b'CONNECT 1024\n{"op":"reclaim"}\n')
            answer = conn.makefile().readlines()
        expect(len(answer) == 2, "no answer to a clear")
        freed = json.loads(answer[1])
        expect(freed["ok"], freed)
        return int(freed["before"]), int(freed["after"]), int(freed["swap"])

    def clearing(self):
        """Clears again and again until the returned function is called, whatever comes of each."""
        over, count = threading.Event(), [0]

        def loop():
            while not over.wait(0.3):
                try:
                    self.clear()
                    count[0] += 1
                except (OSError, AssertionError):
                    pass

        thread = threading.Thread(target=loop, daemon=True)
        thread.start()

        def end():
            over.set()
            thread.join()
            return count[0]

        return end

    def holds(self):
        """The memory its VM has on this server, by kind."""
        cgroup = Path(f"/sys/fs/cgroup/cswe.slice/cswe-vm@{self.uid}.service")
        stat = dict(line.split() for line in (cgroup / "memory.stat").read_text().splitlines())
        return {
            "memory": int(stat["anon"]) + int(stat["shmem"]) + int(stat["file_mapped"]),
            "swap": int((cgroup / "memory.swap.current").read_text()),
        }

    def grow(self, gigabytes, seconds=3600, step_mb=64):
        """Takes memory that can't be compressed or read back from a disk."""
        self.begin(f'exec python3 -c "import os,time; held=[os.urandom({step_mb} << 20) for _ in range({int(gigabytes * 1024 // step_mb)})]; '
                   f'open(\\"grown\\",\\"w\\").close(); time.sleep({seconds})"')

    def grown(self):
        return self.sh("ls grown", code=None) == "grown"

    def delete(self):
        api("DELETE", self.path)
        Sandbox.all.remove(self)
        expect(not self.folder.exists(), "its files are still there")


class Hog:
    """Takes memory of the server itself, and is the last to be killed for it."""

    def __init__(self, leave):
        self.size = max(0, available() - leave)
        code = ("import mmap,os,sys,time\nopen('/proc/self/oom_score_adj','w').write('-1000')\n"
                "held=mmap.mmap(-1, int(sys.argv[1]))\nimport ctypes\n"
                "ctypes.CDLL(None).mlockall(3)\nprint('ready', flush=True)\ntime.sleep(7200)")
        self.process = subprocess.Popen([sys.executable, "-c", code, str(self.size)], stdout=subprocess.PIPE)
        self.process.stdout.readline()

    def end(self):
        self.process.kill()
        self.process.wait()


class Filler:
    """Takes space on the data disk."""

    def __init__(self, leave):
        stat = os.statvfs(DATA)
        self.file = DATA / "filler"
        run("fallocate", "-l", str(stat.f_bavail * stat.f_bsize - leave), str(self.file))

    def fill(self):
        """Takes the rest, to the last block."""
        for size in [1 << 20, 4096]:
            try:
                with self.file.open("ab", buffering=0) as file:
                    while True:
                        file.write(bytes(size))
                        os.fsync(file)
            except OSError as error:
                expect(error.errno == errno.ENOSPC, error)
        stat = os.statvfs(DATA)
        say("the disk has", stat.f_bavail * stat.f_bsize, "bytes left")

    def end(self):
        self.file.unlink()


def together(tasks):
    with ThreadPoolExecutor(len(tasks)) as pool:
        for done in [pool.submit(task) for task in tasks]:
            done.result()


# ---- The checker itself


def checker():
    box = Sandbox()
    box.check()
    for what in ["file", "memory", "counter", "repeat"]:
        box.sh(f"python3 checker.py damage {what}")
        wrong = json.loads(box.sh("python3 checker.py check", 240))
        expect(wrong, f"the checker missed the damage: {what}")
        say(f"damage {what} noticed:", wrong[0][:100])
        box.delete()
        if what != "repeat":
            box = Sandbox()


# ---- A little of everything


def confined(box):
    """What the VM's process could reach if somebody took it over, and the DNS server."""
    process = Path(f"/sys/fs/cgroup/cswe.slice/cswe-vm@{box.uid}.service/cgroup.procs").read_text().split()[0]
    for pid in [process, run("systemctl", "show", "--property=MainPID", "--value", "cswe-dns")]:
        sockets = [str(file) for file in Path(f"/proc/{pid}/root/run").rglob("*") if file.is_socket()]
        expect(not sockets, "it sees the sockets of other services:", sockets)
    limits = run("xfs_quota", "-x", "-c", f"report -u -n -N -b -L {box.uid} -U {box.uid}", str(DATA)).split()
    expect(len(limits) > 3 and int(limits[3]) > 0, "its share of the disk has no limit:", limits)


HOLD = b"""import ctypes, mmap, os, time
with open("locked", "w+b") as file:
    file.write(os.urandom(300 << 20))
    file.flush()
    os.fsync(file.fileno())
    files = mmap.mmap(file.fileno(), 0)
assert ctypes.CDLL(None).mlockall(1) == 0
memory = os.urandom(500 << 20)
open("held", "w").close()
time.sleep(3600)
"""


def swapping(box):
    """The swapfile is on, and a clear leaves the memory of programs alone when files in memory can't be freed."""
    total = int(box.sh("awk '/SwapTotal/{print $2}' /proc/meminfo"))
    expect(total > 4_000_000, f"it has {total} kB of swap")
    api("PUT", f"{box.path}/file?path=hold.py", HOLD)
    box.begin("exec sudo python3 hold.py")
    wait_for("a program with locked files", lambda: box.sh("ls held", code=None) == "held")
    used = "awk '/SwapTotal/{t=$2} /SwapFree/{f=$2} END{print t-f}' /proc/meminfo"
    before = int(box.sh(used))
    box.clear(30)
    after = int(box.sh(used))
    expect(after - before < 20_000, f"a clear swapped out {after - before} kB")


def smoke():
    # It names what systemd would leave out of a boot, because it waits for itself.
    order = subprocess.run(["systemd-analyze", "verify", "multi-user.target"], capture_output=True, text=True).stderr
    expect("cswe" not in "".join(line for line in order.splitlines() if "cycle" in line), "the boot order:", order)
    box = Sandbox()
    confined(box)
    boot = box.boot_id()
    for n in range(2):
        began = time.time()
        box.pause()
        slept = time.time() - began
        # The VM's process wrote this, so nothing may depend on it.
        next(box.folder.glob("image-*/config.json")).write_text("{}")
        began = time.time()
        box.work()
        say(f"sleep {slept:.1f}s, wake {time.time() - began:.1f}s")
        expect(box.boot_id() == boot, "it booted")
        box.check()
    # Faster than systemd lets a service start again by default.
    for _ in range(6):
        box.pause()
        box.work()
    expect(box.boot_id() == boot, "it booted after some quick sleeps")
    # As an update does, at any moment. The wake ends first, and nothing makes the other wait.
    for delay in [0, 0.02, 0.05]:
        box.pause()
        waking = threading.Thread(target=box.work)
        waking.start()
        time.sleep(delay)
        began = time.time()
        run("systemctl", "restart", "cswe-host")
        took = time.time() - began
        say(f"restart during a wake {took:.1f}s")
        expect(took < 30, "the restart waited for a wake")
        waking.join()
        box.work()
    expect(box.boot_id() == boot, "it booted after a restart during a wake")
    box.sh("sudo mount -t tmpfs -o size=64k,mode=777 none /mnt")
    try:
        api("PUT", f"{box.path}/file?path=/mnt/large", b"x" * 100_000)
        expect(False, "a file larger than the disk was written")
    except Refused as refused:
        expect(refused.code == "no_space", refused)
    box.sh("sudo umount /mnt")
    box.note()
    child = box.copy()
    child.check(ended=True)
    box.check()
    child.delete()
    swapping(box)
    box.check()
    box.delete()


# ---- Secrets


def found_in(folder, value, since):
    """Where the value is. The files are read past any file system, so deleted ones count too."""
    run("sync")
    places = [file for file in folder.rglob("*") if file.is_file()]
    places += [file for file in [*DATA.glob("host.db*"), *Path("/var/log").rglob("*")] if file.is_file()]
    hits = [str(file) for file in places if subprocess.run(["grep", "-qaF", value, file]).returncode == 0]
    # Its database is a file and a log of changes beside it.
    return {Path(hit).name.removesuffix("-wal") for hit in hits} | (
        {"journal"} if value in run("journalctl", "--since", f"@{int(since)}", "--no-pager", "-o", "cat") else set())


def secrets():
    since, box = time.time(), Sandbox(checked=False)
    # The search must find a value in each place it looks.
    known = f"known-{uuid.uuid4().hex}"
    box.sh(f"echo {known} > file; sync")
    box.begin(f'exec python3 -c "import time; held=\\"{known}\\" * 1000; time.sleep(3600)"')
    run("logger", known)
    # Its answer doesn't repeat it, so whatever has it got it another way.
    secret = f"secret-{uuid.uuid4().hex}"
    api("PUT", f"{box.path}/headers", {"headers": {"example.com": {"X-Secret": secret}, "postman-echo.com": {"X-Known": known}}})
    expect(known in box.sh("curl -sS https://postman-echo.com/get"), "the header isn't set")
    for _ in range(3):
        box.sh("curl -sS https://example.com; node -e 'fetch(\"https://example.com\").then((r) => r.text())'; "
               "chromium --headless --no-sandbox --disable-gpu --dump-dom https://example.com >/dev/null 2>&1")
    # A request that fails must not say what it held.
    box.sh("curl -sS https://example.com --resolve example.com:443:192.0.2.1 --max-time 5", code=None)
    # What the agent works with isn't a secret here, but it is nobody's business in a log.
    word = f"word-{uuid.uuid4().hex}"
    for host in ("example.com", "postman-echo.com", "nowhere.invalid"):
        box.sh(f"curl -sS --max-time 5 -H 'X-Word: {word}' -d {word} 'https://{host}/{word}?q={word}'", code=None)
    box.sh(f"mkdir {word}; echo {word} > {word}/{word}; cat {word}/none; exec -a {word} true", code=None)
    box.pause()
    expect("journal" not in found_in(box.folder, word, since), "the log has the agent's work in it")
    control = found_in(box.folder, known, since)
    say("the known value is in", control)
    expect({"disk.ext4", "memory-ranges", "journal", "host.db"} <= control, "the search misses a place")
    places = found_in(box.folder, secret, since)
    say("the secret is in", places)
    expect(places == {"host.db"}, "the secret got out")
    box.delete()


# ---- Crashes

SLEEP = ["numbered", "frozen", "written", "flushed", "recorded", "ended"]
WAKE = ["recorded", "launched", "restored", "going on", "answered"]
# In a VM, where its helper has this number.
HELPER = "$(systemctl show --property=MainPID --value cswe-exec)"


def crash_at(step, act, seconds=60):
    since = time.time()
    CRASH.write_text(step)
    try:
        act()
    except (Refused, OSError, urllib.error.URLError):
        pass
    wait_for(f"a crash at {step}", lambda: not CRASH.exists(), seconds)
    wait_for("the service", lambda: api("GET", "/health")["status"] == "ready")
    return since


def crashes(*only):
    """All of them, or only those of one kind: create, first, later, wake."""
    kinds = only or ["create", "first", "later", "wake"]
    for step in ["recorded", "running"] if "create" in kinds else []:
        since = crash_at(f"boot: {step}", lambda: Sandbox())
        made = Sandbox.all[-1]
        expect("create done" not in journal(since), "it was made a second time")
        made.check()
        say(f"crash at boot: {step}, of a new one: it was made all the same")
        made.delete()
    box = Sandbox()
    boot = box.boot_id()
    for first in [kind == "first" for kind in kinds if kind in ("first", "later")]:
        for step in SLEEP:
            crash_at(f"sleep: {step}", box.pause)
            box.work()
            box.check()
            expect(box.boot_id() == boot, f"it booted again after a crash at sleep: {step}")
            say(f"crash at sleep: {step} ({'first' if first else 'later'} sleep): nothing lost")
            if first:
                # Only a VM that booted has a first sleep.
                box.delete()
                box = Sandbox()
                boot = box.boot_id()
    for step in WAKE if "wake" in kinds else []:
        box.note()
        box.pause()
        crash_at(f"wake: {step}", box.work)
        box.work()
        # Until the VM ran, its image is used up, so it may boot from its disk. Its programs must never run twice.
        again = box.boot_id() != boot
        expect(not again or step in ("recorded", "launched", "restored"), f"it booted after a crash at wake: {step}")
        box.check(ended=again)
        say(f"crash at wake: {step}: {'booted from its disk' if again else 'went on'}, nothing twice")
        if again:
            box.sh("python3 checker.py start", 300)
            boot = box.boot_id()
    if "wake" in kinds:
        # A wake that is given up after 90 seconds, because the helper is silent. When the new service looks, it answers again:
        # its VM must be gone by then, because nothing keeps the image it read.
        box.note()
        box.begin(f"sudo sh -c \"kill -STOP {HELPER}; sleep 150; kill -CONT {HELPER}\"")
        time.sleep(1)
        box.pause()
        crash_at("boot: recorded", box.work, 180)
        box.work()
        expect(box.boot_id() != boot, "a VM without its image was taken over")
        box.check(ended=True)
        say("crash at boot: recorded, after a wake that failed: booted from its disk, nothing twice")
        box.sh("python3 checker.py start", 300)
        boot = box.boot_id()
    # A crash while a crash is being settled.
    box.pause()
    crash_at("wake: restored", box.work)
    box.work()
    box.check(ended=box.boot_id() != boot)
    box.delete()


# ---- Memory cases


def case_work():
    """1: clear caches in the middle of an install, a build, a commit, a database write, a browser, an unsynced write."""
    box = Sandbox()
    box.sh("git clone -q --depth 1 https://github.com/sqlite/sqlite ~/build", 300)
    jobs = {
        "install": "mkdir -p app && cd app && npm init -y >/dev/null && npm install --no-audit --no-fund typescript vite react react-dom express",
        "types": "cd app && printf 'const n: number = 1; export default n' > a.ts && npx tsc --noEmit a.ts",
        "build": "cd build && ./configure >/dev/null && make -j4 sqlite3 >/dev/null && echo 'select 1+1;' | ./sqlite3",
        "browser": "agent-browser open https://example.com && agent-browser get title",
    }
    end = box.clearing()
    try:
        for name, job in jobs.items():
            began = time.time()
            out = box.sh(job, 600)
            say(name, "->", out[-60:].splitlines()[-1:], f"{time.time() - began:.0f}s")
        for n in range(20):
            box.sh(f"head -c 50M /dev/urandom > unsynced && sha256sum unsynced > sum-{n}")
            box.clear()
            box.sh(f"sha256sum --check sum-{n}")
    finally:
        count = end()
    expect(count > 20, f"only {count} clears worked")
    box.check()
    say(f"{count} clears in the middle of work")
    box.delete()


def case_moments():
    """2: clear while it starts, sleeps, wakes and is deleted; with the helper hung or dead; with cswe-host killed."""
    box = Sandbox()
    for _ in range(3):
        end = box.clearing()
        box.pause()
        box.work()
        end()
        box.check()
    end = box.clearing()
    box.note()
    child = box.copy()
    end()
    child.check(ended=True)
    child.delete()
    box.check()
    end = box.clearing()
    old = service()
    run("systemctl", "kill", "--kill-whom=main", "--signal=KILL", "cswe-host")
    wait_for("a new service", lambda: service() not in (old, "0") and api("GET", "/health")["status"] == "ready")
    box.work()
    end()
    box.check()

    # With a hung helper the service must stay quick for others, and this sandbox goes on after it.
    other = Sandbox(checked=False)
    box.begin(f"sudo sh -c \"kill -STOP {HELPER}; sleep 12; kill -CONT {HELPER}\"")
    time.sleep(1)
    began = time.time()
    try:
        box.clear()
        raise AssertionError("a hung helper answered")
    except OSError:
        expect(time.time() - began < 6, "a clear waited too long")
    box.idle()
    time.sleep(3)
    began = time.time()
    other.sh("true")
    expect(time.time() - began < 1, "another sandbox had to wait")
    time.sleep(12)
    box.work()
    box.check()
    old = box.sh(f"echo {HELPER}")
    box.begin(f"sudo kill -9 {old}")
    wait_for("a new helper", lambda: answer(box, f"echo {HELPER}") not in (None, "0", old))
    box.check()
    end = box.clearing()
    box.delete()
    end()
    other.delete()


def answer(box, command):
    """What the command wrote, or None when the sandbox didn't answer."""
    try:
        return box.sh(command, 5)
    except (Refused, AssertionError):
        return None


def case_rounds(rounds=20):
    """3: clear, sleep, wake, clear, with part of the memory swapped out."""
    since, box = time.time(), Sandbox()
    boot, sleeps, wakes, swapped = box.boot_id(), [], [], []
    cgroup = Path(f"/sys/fs/cgroup/cswe.slice/cswe-vm@{box.uid}.service")
    for n in range(rounds):
        box.clear()
        if n % 2:
            # Has the server swap out what the VM changed.
            try:
                (cgroup / "memory.reclaim").write_text(f"{300 << 20} swappiness=200")
            except OSError:
                try:
                    (cgroup / "memory.reclaim").write_text(str(300 << 20))
                except OSError:
                    pass
        swapped.append(box.holds()["swap"] >> 20)
        began = time.time()
        box.pause()
        sleeps.append(time.time() - began)
        began = time.time()
        box.work()
        wakes.append(time.time() - began)
        box.clear()
        expect(box.boot_id() == boot, "it booted")
        box.check()
    say(f"sleep first {sleeps[0]:.1f}s, then {min(sleeps[1:]):.1f}-{max(sleeps[1:]):.1f}s; "
        f"wake {min(wakes):.2f}-{max(wakes):.2f}s; swapped {max(swapped)} MB at most")
    slow = [line for line in journal(since).splitlines() if any(
        bad in line for bad in ["falling back to copy", "snapshots will write all guest memory", "restore source not cloned"])]
    expect(not slow, "sleeps write all memory:", slow[:2])
    box.delete()


def case_greedy():
    """4: one uses all its memory, also while it writes much to its disk."""
    box = Sandbox()
    boot = box.boot_id()
    for writes in [False, True]:
        if writes:
            box.begin("for i in 1 2 3; do head -c 4G /dev/zero > big; sync; done; rm big; touch written")
        out = box.sh("python3 -c 'held=[]\nwhile True: held.append(bytearray(50<<20))'", 300, code=None)
        say("the greedy program:", out[-80:] or "killed")
        wait_for("a call", lambda: answer(box, "echo ok") == "ok")
        if writes:
            wait_for("the writes", lambda: box.sh("ls written", code=None) == "written", 300)
        expect(box.boot_id() == boot, "the VM ended")
        box.check()
    say("the unit held at most", int(Path(
        f"/sys/fs/cgroup/cswe.slice/cswe-vm@{box.uid}.service/memory.peak").read_text()) >> 20, "MB")
    box.delete()


def watch_memory(seconds, boxes):
    lowest, until = available(), time.time() + seconds
    while time.time() < until and not all(box.grown() for box in boxes):
        lowest = min(lowest, available())
        time.sleep(0.5)
    return lowest


def case_growing():
    """5 and 7: several start right after each other and all grow at once, into the swap."""
    before = available()
    count = max(5, int((before / GB + 10) / 6.5) + 1)
    idle = Sandbox()
    idle.idle()
    boxes = []
    most, reached, killed = their_limit()

    def one():
        box = Sandbox()
        boxes.append(box)
        # What a VM that woke hasn't changed counts as a file's, not as its own.
        box.pause()
        box.work(1800)

    together([one] * count)
    boots = [box.boot_id() for box in boxes]
    total = most - (count + 1) * GB + 10 * GB  # Into swap, but not to its end. Each has less than 1 GB before.
    each = min(6.5, total / GB / count)
    began = time.time()  # Before that they stood still to sleep.
    for box in boxes:
        box.grow(each)
    lowest = watch_memory(900, boxes)
    say(f"{count} grew by {each:.1f} GB each; lowest free memory {lowest >> 20} MB; the idle one is {idle.state()}")
    for box, boot in zip(boxes, boots):
        expect(box.state() == "running" and box.boot_id() == boot, "a working sandbox slept or died")
    expect(idle.state() == "stopped", "they swapped, and an idle one was awake")
    expect(their_limit()[1] > reached, "they never reached their limit, so this showed nothing")
    expect(their_limit()[2] == killed, "a program was ended while there was swap")
    expect(lowest > before - most - GB // 2, f"they left the server {lowest >> 20} MB, not {(before - most) >> 20}")
    gaps = [box.gap(began) for box in boxes]
    say("the longest silence of a program:", max(gaps), "s")
    expect(max(gaps) < 15, "so slow that the app calls a command lost")
    # Much of theirs is still in swap when they no longer wait for memory. Then there is room, and idle ones may stay.
    group = Path("/sys/fs/cgroup/cswe.slice")
    wait_for("the pressure to end", lambda: float((group / "memory.pressure").read_text().split()[1][len("avg10="):]) < 5, 120)
    began = time.time()
    idle.work()
    idle.idle()
    another = Sandbox(checked=False)
    say(f"an idle one and a new one were awake after {time.time() - began:.0f}s, with "
        f"{int((group / 'memory.swap.current').read_text()) >> 20} MB in swap")
    expect(time.time() - began < 30, "old swap kept them waiting")
    time.sleep(15)
    expect(idle.state() == "running", "old swap put an idle one to sleep")
    another.delete()
    # Its image is written while the others leave no memory for it.
    asleep, boot = boxes.pop(), boots.pop()
    began = time.time()
    try:
        asleep.pause()
        say(f"one of them slept beside the others in {time.time() - began:.0f}s")
    except Refused as refused:
        # A disk that is too slow for this. Then it goes on as it was, which is looked at below.
        say(f"one of them couldn't sleep beside the others in {time.time() - began:.0f}s:", refused)
        expect(asleep.state() == "running", "and it stopped")
    for box in boxes:
        box.check()
    for box in boxes:
        box.delete()
    asleep.work()
    expect(asleep.boot_id() == boot, "it booted")
    asleep.check()
    asleep.delete()
    idle.work()
    idle.check()
    idle.delete()


def case_out(rounds=((True, False), (False, False), (True, True))):
    """6: all memory and swap used up, with an idle sandbox and then with none. Then by the sandboxes, within their limit."""
    for with_idle, by_them in rounds:
        since = time.time()
        boxes = [Sandbox() for _ in range(3)]
        boots = [box.boot_id() for box in boxes]
        for box in boxes:
            box.work(1800)
            box.note()
        if with_idle:
            # It can't be put to sleep first: the disk has no room for its memory.
            boxes[0].idle()
            time.sleep(4)
        disk = Filler(leave=22 * GB)
        _, reached, _ = their_limit()
        hog = None if by_them else Hog(leave=2 * GB)
        among_them = ["systemd-run", "--quiet", "--scope", "--slice=cswe.slice"] if by_them else []
        swap = subprocess.Popen([*among_them, sys.executable, "-c", "import os,time\nopen('/proc/self/oom_score_adj','w').write('-1000')\nheld=[]\n"
                                 "while True:\n held.append(os.urandom(64<<20))\n time.sleep(0.05)\n"])
        try:
            wait_for("a VM to die", lambda: any(ended(box) for box in boxes), 600)
        finally:
            swap.kill()
            swap.wait()
            if hog:
                hog.end()
            disk.end()
        time.sleep(5)
        died = [box for box in boxes if ended(box)]
        expect(len(died) == 1, len(died), "died")
        expect(not with_idle or died == [boxes[0]], "a working one died, and the idle one lives")
        expect("Started cswe-host" not in journal(since), "the service ended")
        expect(not by_them or their_limit()[1] > reached, "they never reached their limit")
        died[0].work()
        for box, boot in zip(boxes, boots):
            expect((box.boot_id() == boot) == (box not in died), "the wrong one booted")
            box.check(ended=box in died)
        say(f"{'the idle' if with_idle else 'a working'} one died alone, and its files are whole")
        for box in boxes:
            box.delete()


def ended(box):
    return run("systemctl", "show", "--property=ActiveState", "--value", f"cswe-vm@{box.uid}") not in ("active", "activating")


def case_short():
    """8: sleep and wake while memory is short and the disk is nearly full. Also: a full disk leaves it usable."""
    box = Sandbox()
    boot = box.boot_id()
    disk = Filler(leave=25 * GB)
    try:
        try:
            box.pause()
            raise AssertionError("it slept without room for its memory")
        except Refused as refused:
            expect(refused.code == "no_disk", refused)
        expect(box.state() == "running", box.state())
        box.check()
    finally:
        disk.end()

    box.pause()
    hog = Hog(leave=3 * GB)
    try:
        try:
            api("POST", f"{box.path}/resume", {"workingSeconds": 60})
            raise AssertionError("it woke without room")
        except Refused as refused:
            expect(refused.code == "no_memory", refused)
        expect(box.state() == "stopped", box.state())
    finally:
        hog.end()
    box.work()
    expect(box.boot_id() == boot, "a refused wake used up its image")
    hog = Hog(leave=2 * GB)
    try:
        box.pause()
    finally:
        hog.end()
    box.work()
    expect(box.boot_id() == boot, "it booted")
    box.check()
    box.delete()


def case_swap():
    """9: a program that wants more than the VM's RAM swaps to the in-VM swapfile and lives, instead of being killed."""
    box = Sandbox()
    boot = box.boot_id()
    expect(int(box.sh("awk '/SwapTotal/{print int($2/1024)}' /proc/meminfo")) >= 3500, "the swapfile isn't on")
    ram = int(box.sh("awk '/MemTotal/{print int($2/1048576 + 0.5)}' /proc/meminfo"))  # GB
    # It holds more than its RAM but stays inside RAM+swap. Without the swapfile the kernel kills it before it is done.
    box.grow(ram + 2)
    wait_for("it to swap and live", box.grown, 600)
    expect(box.boot_id() == boot, "the VM died instead of swapping")
    guest = int(box.sh("awk '/SwapTotal/{t=$2} /SwapFree/{f=$2} END{print int((t-f)/1024)}' /proc/meminfo"))
    expect(guest > 500, f"it outgrew its RAM but swapped only {guest} MB")
    # The host can't see guest swap through the balloon, so the guest reports it: a clear carries the amount back.
    _, _, reported = box.clear()
    expect(reported >> 20 > 300, f"the host was told of only {reported >> 20} MB swap")
    box.check()
    box.delete()
    say(f"held RAM+2 GB, swapped {guest} MB, lived, and told the host {reported >> 20} MB")


def case_disk():
    """The disk is nearly full: only as much is deleted as needed, images first. What is awake goes on."""
    boxes, awake = [Sandbox() for _ in range(3)], Sandbox()
    for box in boxes:
        # In so many pieces that the disk takes a while to free it.
        box.sh("python3 -c 'import os\nf=os.open(\"pieces\", os.O_CREAT|os.O_WRONLY)\n"
               "for n in range(40000): os.pwrite(f, b\"x\"*4096, n*8192)\nos.fsync(f)'", 300)
    boots = [box.boot_id() for box in boxes]
    for box in boxes:
        box.note()
        box.pause()
    total = os.statvfs(DATA).f_blocks * os.statvfs(DATA).f_frsize
    # Where cleaning begins (nearlyFull in host/clean.go).
    disk = Filler(leave=max(int(total * 0.15), 36 * GB) - (50 << 20))
    since = time.time()
    try:
        wait_for("the cleaner", lambda: events(since, "Cleaning: drop image done"), 90)
        time.sleep(15)
        expect(not events(since, "Cleaning: drop sandbox done"), "a sandbox was deleted, and an image was enough")
        dropped = len(events(since, "Cleaning: drop image done"))
        expect(dropped == 1, dropped, "images were dropped")
        awake.check()
    finally:
        disk.end()
    # The one that slept longest lost its programs, and none its files.
    for box, boot in zip(boxes, boots):
        box.work()
        expect((box.boot_id() == boot) == (box is not boxes[0]), "the wrong image was dropped")
        box.check(ended=box is boxes[0])
        box.delete()

    disk = Filler(leave=15 * GB)
    try:
        api("PUT", f"/sandboxes/{uuid.uuid4()}", {"installationId": "torture", "chat": str(uuid.uuid4())})
        raise AssertionError("one more was made on a full disk")
    except Refused as refused:
        expect(refused.code == "no_disk", refused)
        awake.check()
    finally:
        disk.end()
    awake.delete()


def case_full():
    """Not a byte is left, and nothing sleeps that could be cleaned. A delete still works, also after a crash."""
    boxes = [Sandbox(checked=False) for _ in range(3)]
    disk = Filler(leave=64 << 20)
    # It takes whatever comes free, as one does that filled the disk.
    boxes[2].begin("while :; do head -c 64M /dev/urandom >>more; sync; done")
    try:
        disk.fill()
        # The app server does this every hour, and it empties the database's log.
        api("PUT", f"{boxes[0].path}/headers", {"headers": {"example.com": {"X-Test": "1"}}})
        boxes[0].delete()
        say("one is deleted, and", os.statvfs(DATA).f_bavail * os.statvfs(DATA).f_bsize >> 20, "MB are free")
        disk.fill()
        for _ in range(5):
            old = service()
            run("systemctl", "kill", "--kill-whom=main", "--signal=KILL", "cswe-host")
            wait_for("a new service", lambda: service() not in (old, "0") and api("GET", "/health")["status"] == "ready")
            api("PUT", f"{boxes[1].path}/headers", {"headers": {"example.com": {"X-Test": "2"}}})
        boxes[1].delete()
        say("full again and after 5 crashes, another one is deleted")
    finally:
        disk.end()
    boxes[2].delete()


def case_stall():
    """The disk hardly moves while a sandbox goes to sleep, so its freeze fails halfway. It goes on as it was."""
    since, box = time.time(), Sandbox()
    boot, unit = box.boot_id(), f"cswe-vm@{box.uid}"
    # The slow disk may hold up something else than the freeze.
    for _ in range(5):
        box.sh("head -c 40M /dev/urandom > late")
        run("systemctl", "set-property", "--runtime", unit, f"IOWriteBandwidthMax={DATA} 200K")
        # After the freeze failed for the first time, and before the server gives up.
        better = threading.Timer(90, run, ("systemctl", "set-property", "--runtime", unit, "IOWriteBandwidthMax="))
        better.start()
        try:
            api("POST", f"{box.path}/pause")
            say("it slept all the same")
        except Refused as refused:
            say("no sleep:", refused)
        better.join()
        box.work()
        expect(box.boot_id() == boot, "it booted")
        box.check()
        if "timed out draining block requests" in journal(since):
            break
    else:
        raise AssertionError("no freeze failed halfway")
    box.delete()


def case_order():
    """Caches go before anything sleeps, working ones stay awake, idle ones sleep."""
    idle, busy = [Sandbox() for _ in range(2)], Sandbox()
    for box in [*idle, busy]:
        # Files to cache.
        box.sh("head -c 3G /dev/urandom > big && cat big > /dev/null", 120)
    busy.work(1800)
    rested = time.time()
    for box in idle:
        box.idle()
    # Theirs are cleared as soon as they rest. That memory must be back before the rest of it is taken.
    wait_for("the idle ones' caches to be cleared", lambda: len(events(rested, "Caches cleared")) >= len(idle), 60)
    time.sleep(5)
    since = time.time()
    busy.grow(6)
    hogs = [Hog(leave=7 * GB)]
    try:
        wait_for("caches to be cleared", lambda: events(since, "Caches cleared"), 60)
        time.sleep(5)
        expect("stopped" not in [box.state() for box in idle], "one sleeps though clearing was enough")
        hogs.append(Hog(leave=2 * GB))
        wait_for("an idle one to sleep", lambda: "stopped" in [box.state() for box in idle], 300)
        expect(busy.state() == "running", "the working one sleeps")
        steps = [line["step"] for line in events(since, "Memory is short")]
        say("steps:", steps)
        expect(steps[0] == "clear", "nothing was cleared first")
    finally:
        for hog in hogs:
            hog.end()
    busy.check()
    for box in [*idle, busy]:
        box.work()
        box.check()
        box.delete()


CASES = {name.removeprefix("case_"): value for name, value in list(globals().items()) if name.startswith("case_")}


# ---- An hour of everything


def everything(minutes=60, seed=None):
    seed = int(seed or time.time())
    say("seed", seed)
    before = (available(), os.statvfs(DATA).f_bavail)
    until, lock, failures, done = time.time() + float(minutes) * 60, threading.Lock(), [], {}

    def count(what):
        with lock:
            done[what] = done.get(what, 0) + 1

    def live(number):
        dice, box, boot = random.Random(seed * 100 + number), None, None
        while time.time() < until and not failures:
            if box is None:
                box = Sandbox()
                boot = box.boot_id()
                box.work()
                count("create")
            what = dice.choices(["build", "sleep", "idle", "clear", "grow", "check", "copy", "delete"], [3, 4, 3, 4, 2, 4, 2, 1])[0]
            count(what)
            if what == "build":
                wake(box)
                box.sh("rm -rf app && mkdir app && cd app && npm init -y >/dev/null && npm install --no-audit --no-fund typescript vite", 600)
            elif what == "sleep":
                try:
                    box.pause()
                except Refused as refused:
                    # With much of it in swap and all the others at the disk, that can be too slow. Then it goes on.
                    count("no sleep")
                    say("no sleep:", refused)
                    expect(box.state() == "running" and box.boot_id() == boot, box.id, "stopped")
                    box.check()
                time.sleep(dice.uniform(0, 10))
            elif what == "idle":
                wake(box)
                box.idle()
                time.sleep(dice.uniform(0, 60))
            elif what == "clear":
                if box.state() == "running":
                    try:
                        box.clear()
                    except (OSError, AssertionError):
                        pass
            elif what == "grow":
                wake(box)
                box.grow(dice.uniform(0.5, 3), seconds=dice.randint(5, 60))
            elif what == "check":
                wake(box)
                expect(box.boot_id() == boot, box.id, "booted")
                box.check()
            elif what == "copy":
                wake(box)
                box.note()
                child = box.copy()
                child.check(ended=True)
                box.check()
                # The work goes on in the copy.
                box.delete()
                box = child
                box.work()
                box.sh("python3 checker.py start", 300)
                boot = box.boot_id()
            elif what == "delete":
                box.delete()
                box = None
        if box and not failures:
            wake(box)
            expect(box.boot_id() == boot, box.id, "booted")
            box.check()
            box.delete()

    def wake(box):
        while True:
            try:
                return box.work()
            except Refused as refused:
                if refused.code != "no_memory":
                    raise
                count("no room")
                time.sleep(dice_wait)

    dice_wait = 2

    def guarded(number):
        try:
            live(number)
        except Exception:
            failures.append(traceback.format_exc())
            say("FAILED", failures[-1])

    lowest = [available()]

    def watch():
        while threads_alive():
            lowest[0] = min(lowest[0], available())
            time.sleep(1)

    threads = [threading.Thread(target=guarded, args=(n,), daemon=True) for n in range(9)]
    threads_alive = lambda: any(thread.is_alive() for thread in threads)
    for thread in threads:
        thread.start()
    watch()
    say("did", done, "lowest free memory", lowest[0] >> 20, "MB")
    expect(not failures, len(failures), "failed, seed", seed)
    time.sleep(10)
    after = (available(), os.statvfs(DATA).f_bavail)
    block = os.statvfs(DATA).f_bsize
    say(f"memory {(after[0] - before[0]) >> 20:+} MB, disk {(after[1] - before[1]) * block >> 20:+} MB against the start")
    expect(before[0] - after[0] < GB and (before[1] - after[1]) * block < GB, "something was left behind")


# ---- The end of the whole server

LEFT = Path("/root/torture-end.json")


def end(how):
    idle, busy = Sandbox(), Sandbox()
    idle.idle()
    busy.work(3600)
    kernel = os.uname().release
    LEFT.write_text(json.dumps({"how": how, "kernel": kernel, "boxes": [
        {"id": box.id, "uid": box.uid, "boot": box.boot_id(), "flushed": box.note()} for box in (idle, busy)]}))
    # Only this file, not what the sandboxes wrote: a power cut loses what isn't on the disk yet.
    with LEFT.open() as file:
        os.fsync(file.fileno())
    # A call that is under way when it ends.
    threading.Thread(target=lambda: busy.sh("sleep 600", 600), daemon=True).start()
    time.sleep(2)
    say("the end")
    if how == "reboot":
        run("systemctl", "reboot")
        time.sleep(600)
    Path("/proc/sysrq-trigger").write_text("b")


def ended_all():
    left = json.loads(LEFT.read_text())
    LEFT.unlink()
    sleeps = left["how"] == "reboot" and left["kernel"] == os.uname().release
    for made in left["boxes"]:
        box = Sandbox.__new__(Sandbox)
        box.id, box.uid, box.flushed, box.folder = made["id"], made["uid"], made["flushed"], DATA / "sandboxes" / str(made["uid"])
        Sandbox.all.append(box)
        expect(box.state() == "stopped", box.state())
        box.work()
        expect((box.boot_id() == made["boot"]) == sleeps, "went on" if not sleeps else "booted")
        box.check(ended=not sleeps)
        say("its programs went on" if sleeps else "it booted, and its files are whole")
        box.delete()


# ---- What the settings change


def measure(count=4):
    """The same clone, install and build in several sandboxes at once, and again after a rest, and with too little memory."""
    boxes = [Sandbox(checked=False) for _ in range(int(count))]
    build = "cd vite && pnpm --filter vite run build >/dev/null 2>&1"

    def all_do(command):
        began, over, most = time.time(), threading.Event(), [0]
        free = [available()]

        def watch():
            while not over.wait(1):
                most[0] = max(most[0], held())
                free[0] = min(free[0], available())

        thread = threading.Thread(target=watch, daemon=True)
        thread.start()
        cpu = busy()
        try:
            together([lambda box=box: (box.work(3600), box.sh(command, 540)) for box in boxes])
        finally:
            over.set()
            thread.join()
        seconds = time.time() - began
        return (f"{seconds:.0f}s, {most[0] / len(boxes) / GB:.2f} GB each at most, lowest free memory {free[0] / GB:.1f} GB, "
                f"processors {(busy() - cpu) / seconds / os.cpu_count():.0%} busy")

    def held():
        return sum(box.holds()["memory"] for box in boxes)

    def rest():
        for box in boxes:
            box.idle()
        time.sleep(45)
        sums = [sum(box.holds()[kind] for box in boxes) / len(boxes) / GB for kind in ("memory", "swap")]
        return "{:.2f} GB each, {:.2f} in swap".format(*sums)

    say("clone, install, build:", all_do("rm -rf vite && git clone -q --depth 1 --branch v7.1.0 https://github.com/vitejs/vite"
                                         f" && (cd vite && pnpm install --frozen-lockfile >/dev/null 2>&1) && {build}"))
    say("after a rest:", rest())
    for _ in range(3):
        say("the next build:", all_do(build))
    say("after a rest:", rest())
    # What programs hold, half of which compresses well. With it the server has too little memory.
    each = int((available() + 6 * GB) / len(boxes)) >> 20
    page = 'os.urandom(2048) + b\\"text\\" * 512'
    for box in boxes:
        box.work(3600)
        box.begin(f'exec python3 -c "import os,time; held=[b\\"\\".join([{page} for _ in range(256)]) for _ in range({each})]; '
                  'open(\\"grown\\",\\"w\\").close(); time.sleep(3600)"')
    wait_for("the programs", lambda: all(box.grown() for box in boxes), 300)
    say(f"each holds {each} MB more:", rest())
    for _ in range(3):
        say("a build with too little memory:", all_do(build))
    say("after a rest:", rest())


def busy():
    """Seconds that the processors have worked."""
    user, nice, system = map(int, Path("/proc/stat").read_text().split(maxsplit=4)[1:4])
    return (user + nice + system) / os.sysconf("SC_CLK_TCK")


def clean():
    for box in list(Sandbox.all):
        try:
            box.delete()
        except Exception as error:
            say("not deleted:", box.id, error)


def main():
    match sys.argv[1:]:
        case ["checker"]:
            todo = [("checker", checker)]
        case ["smoke"]:
            todo = [("smoke", smoke)]
        case ["secrets"]:
            todo = [("secrets", secrets)]
        case ["crashes", *kinds]:
            todo = [("crashes", lambda: crashes(*kinds))]
        case ["memory", *names]:
            todo = [(name, CASES[name]) for name in names or CASES]
        case ["quick"]:
            todo = [("work", case_work), ("rounds", lambda: case_rounds(4)), ("out", lambda: case_out([(False, False)]))]
        case ["end", ("reboot" | "cut") as how]:
            return end(how)
        case ["ended"]:
            todo = [("ended", ended_all)]
        case ["measure", *more]:
            todo = [("measure", lambda: measure(*more))]
        case ["random", *more]:
            todo = [("random", lambda: everything(*more))]
        case _:
            sys.exit(__doc__)
    failed = []
    for name, case in todo:
        say("---", name)
        began = time.time()
        try:
            case()
            say(f"ok: {name} in {time.time() - began:.0f}s")
        except Exception:
            failed.append(name)
            say(f"FAILED: {name}\n{traceback.format_exc()}")
        clean()
    if failed:
        sys.exit(f"failed: {failed}")


main()
