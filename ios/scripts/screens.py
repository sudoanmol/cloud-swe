#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.12"
# dependencies = ["pillow"]
# ///
# Path: ios/scripts/screens.py
# Used by: none; run by hand (ios/scripts/screens.py <simulator udid> <built CloudSWE.app> [sheet ...]).
# Purpose: Installs a build on a booted Simulator, photographs the app's screens from the gallery and joins them into labelled sheets in ios/screens/ of the main checkout, all of them or only the sheets named.

import datetime
import pathlib
import subprocess
import sys
import tempfile
import time

from PIL import Image, ImageDraw

APP = "com.anmolhurkat.CloudSWE"
HEIGHT = 1000

# Each entry is a gallery `screen/state` (see GalleryCatalog). An unknown one shows the gallery's list instead.
SHEETS = {
    "sign-in": ["sign-in/default", "api-key/none", "api-key/added", "api-key/server-key"],
    "inbox-chats": ["inbox/default", "inbox/empty", "chats/default", "chats/archived"],
    "search-settings": ["chats/preview", "chats/offline", "search/default", "settings/default"],
    "environment": ["environment/default", "environment/empty", "requests/secret", "requests/question-multi"],
    "new-chat": ["new-chat/default", "new-chat/no-key", "repo-picker/default", "model-picker/default"],
    "models": ["api-key/google", "model-picker/one-key", "model-picker/gemini", "model-picker/failed"],
    "chat-running": ["starting-chat/default", "chat/running", "chat/steer-waiting", "composer/queued"],
    "chat-done": ["chat/done", "chat/question-answered", "chat/compacted", "chat/todos"],
    "chat-failed": ["chat/failed-overloaded", "chat/failed-key", "chat/refused", "chat/outcome-unknown"],
    "chat-edit": ["chat/edit", "chat/edit-confirm", "composer/taken-back", "requests/question"],
    "tools": ["command-output/default", "command-output/failed", "session-panel/default", "background-commands/default"],
    "code": ["changes/default", "compare/default", "files/default", "file-view/line-range"],
}
# These draw in a web view, which takes longer to show its first page.
SLOW = {"changes", "file-view"}
# Settings the app keeps between installs, so whatever ran before would show in the pictures.
DEFAULTS = ["-defaultProvider", "anthropic", "-defaultModel", "claude-opus-5-6", "-defaultEffort", "high"]


def run(*command: str) -> str:
    return subprocess.run(command, check=True, capture_output=True, text=True, stdin=subprocess.DEVNULL).stdout.strip()


def installed(udid: str) -> str:
    """Where the app is installed, which changes with every install."""
    return run("xcrun", "simctl", "get_app_container", udid, APP)


def photograph(udid: str, entry: str, folder: pathlib.Path) -> Image.Image:
    screen, state = entry.split("/")
    arguments = ["-screen", screen, "-state", state, "-theme", "light", *DEFAULTS]
    run("agent-device", "open", APP, "--relaunch", "--udid", udid, *(x for a in arguments for x in ("--launch-args", a)))
    time.sleep(8 if screen in SLOW else 1.5)
    file = folder / f"{screen}--{state}.png"
    run("agent-device", "screenshot", str(file))
    image = Image.open(file).convert("RGB")
    return image.resize((round(image.width * HEIGHT / image.height), HEIGHT))


def main() -> None:
    if len(sys.argv) < 3 or not sys.argv[2].endswith(".app") or set(sys.argv[3:]) - SHEETS.keys():
        sys.exit(f"usage: screens.py <simulator udid> <built CloudSWE.app> [sheet ...]\nsheets: {', '.join(SHEETS)}")
    udid, app, names = sys.argv[1], sys.argv[2], sys.argv[3:] or list(SHEETS)
    here = str(pathlib.Path(__file__).parent)
    # The pictures are git-ignored, so they live in the one checkout every worktree shares.
    shared = pathlib.Path(run("git", "-C", here, "rev-parse", "--path-format=absolute", "--git-common-dir")).parent
    out = shared / "ios" / "screens"
    out.mkdir(parents=True, exist_ok=True)
    taken = f"{run('git', '-C', here, 'describe', '--always', '--dirty')}, {datetime.date.today()}"

    # Claims the Simulator before installing, so this never replaces the build another agent is looking at.
    claim = ["agent-device", "open", "com.apple.Preferences", "--udid", udid]
    if (claimed := subprocess.run(claim, check=False, capture_output=True, text=True, stdin=subprocess.DEVNULL)).returncode:
        sys.exit(claimed.stderr or claimed.stdout)
    try:
        run("xcrun", "simctl", "install", udid, app)
        build = installed(udid)
        # From the home screen, or the first picture has a link back to Settings.
        run("agent-device", "home")
        with tempfile.TemporaryDirectory() as folder:
            for name in names:
                images = [photograph(udid, entry, pathlib.Path(folder)) for entry in SHEETS[name]]
                if installed(udid) != build:
                    sys.exit(f"Another build was installed while {name} was photographed, so it was not saved.")
                sheet = Image.new("RGB", (sum(i.width + 12 for i in images), HEIGHT + 26), "white")
                draw, x = ImageDraw.Draw(sheet), 0
                for entry, image in zip(SHEETS[name], images):
                    draw.text((x + 4, 6), f"{entry}   ({taken})", fill="black")
                    sheet.paste(image, (x, 26))
                    x += image.width + 12
                sheet.save(out / f"{name}.png", optimize=True)
                print(out / f"{name}.png", flush=True)
    finally:
        subprocess.run(["agent-device", "close"], check=False, capture_output=True, stdin=subprocess.DEVNULL)


main()
