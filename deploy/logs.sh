#!/usr/bin/env bash
# Tells what happened, in order of time, from the logs of the app server and, if there is one, the sandbox server.
# docs/architecture.md lists the events. Reads only.
#
#   deploy/logs.sh [options] <app server> [<sandbox server>] [<chat>]
#
#   <chat>            Its ID: all about that chat, with its runs and commands as the database has them now, and what
#                     happened to the servers meanwhile. Without one: every event of the last hour.
#   --since <time>    Events since then, as journalctl takes it: '2 days ago', '2026-01-31 14:00', or 'all'.
#   --problems        Only warnings and errors.
#   --json            One JSON object per line, whole.
#   --save <folder>   Writes that JSON to a new file there too. Without a chat or a time: everything the logs hold.
set -euo pipefail

usage() {
  sed -n '5s/^# *//p' "$0" >&2
  exit 1
}

hosts=() chat='' since='' problems=false json=false save=''
while (($#)); do
  case $1 in
  --since) since=${2:?--since needs a time} && shift ;;
  --problems) problems=true ;;
  --json) json=true ;;
  --save) save=${2:?--save needs a folder} && shift ;;
  -*) usage ;;
  *)
    if [[ $1 =~ ^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$ ]]; then chat=$1; else hosts+=("$1"); fi
    ;;
  esac
  shift
done
((${#hosts[@]} == 1 || ${#hosts[@]} == 2)) || usage
[[ -n $since || -n $chat || -n $save ]] || since='1 hour ago'
[[ $since != all ]] || since=''

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

# A chat's own lines, and the ones that explain a gap in them: a server that started, ended or ran short.
about="$chat|\"event\":\"(Server st|Memory is short|Listening|Unlocked)|(cloud-swe(-tunnels)?|sandbox-host)\\.service"

journal() { # <server> <its units> <name>
  # Through bash there too: the login shell may be another one.
  ssh "$1" bash -s <<<"sudo journalctl -u $2 -o json --output-fields=MESSAGE --no-pager --utc \
    ${since:+--since $(printf %q "$since")} ${chat:+--grep $(printf %q "$about")} </dev/null || [ \$? = 1 ]" |
    jq -c --arg server "$3" '
      # Text with a control character in it comes as bytes.
      (.MESSAGE | if type == "array" then implode else . // "" end) as $text |
      ($text | fromjson? | objects) // {
        time: (.__REALTIME_TIMESTAMP | tonumber / 1000 | floor | "\(. / 1000 | floor | todate[:19]).\(. % 1000 + 1000 | tostring[1:])Z"),
        # What systemd or a crash wrote.
        level: (if $text | test("[Ff]ail|[Ee]rror|[Kk]ill") then "error" else "info" end), event: $text
      } | {time, level, server: $server} + .'
}

# The runs and commands of a chat, without any text.
records() {
  ssh "$1" "sudo -u cloud-swe python3 - $chat" <<'PYTHON'
import json, os, sqlite3, sys

chat = sys.argv[1]
file = "/var/lib/cloud-swe/state.db"
# After a clean stop there is no log of changes beside it. Only a file that nobody writes to opens without one.
how = "mode=ro" if os.path.exists(f"{file}-wal") else "immutable=1"
db = sqlite3.connect(f"file:{file}?{how}", uri=True, timeout=30)


def say(time, event, ok=True, **fields):
    print(json.dumps({"time": time, "level": "info" if ok else "warn", "server": "database", "event": event, "chat": chat}
                     | {name: value for name, value in fields.items() if value is not None}))


for at, run, mode, status, retries, error in db.execute(
        "SELECT created_at, run_id, mode, status, retry_count, error_json ->> 'code' FROM inputs WHERE session_id = ?", [chat]):
    say(at, "Message", status != "failed", run=run, mode=mode, status=status, retries=retries or None, reason=error)

for table, kind in [("commands", "call"), ("background_commands", "background")]:
    for (record,) in db.execute(f"SELECT record FROM {table} WHERE session_id = ?", [chat]):
        record = json.loads(record)
        state = record["record"]
        say(record["startedAt"], "Command", state["kind"] != "lost", run=record.get("runId"),
            command=state["identity"]["operationId"], sandbox=state["identity"]["workspaceId"], kind=kind,
            status=state["kind"], exitCode=state.get("exitCode"), outcome=state.get("termination"), reason=state.get("cause"))
PYTHON
}

journal "${hosts[0]}" 'cloud-swe -u cloud-swe-tunnels' app >"$work/app"
[[ -z ${hosts[1]:-} ]] || journal "${hosts[1]}" sandbox-host sandboxes >"$work/sandboxes"
[[ -z $chat ]] || records "${hosts[0]}" >"$work/records" || echo "The database could not be read: no messages or commands below." >&2

# What happened to a server before the chat began says nothing about it.
jq -sc --arg chat "$chat" '(map(select($chat != "" and .chat == $chat).time) | min // "") as $first |
  sort_by(.time)[] | select(.time >= $first)' "$work"/* >"$work.all"
trap 'rm -rf "$work" "$work.all"' EXIT

if [[ -n $save ]]; then
  mkdir -p "$save"
  file=$save/$(date -u +%Y-%m-%dT%H%M%SZ)${chat:+-$chat}.jsonl
  cp "$work.all" "$file"
  echo "Saved $(wc -l <"$file" | tr -d ' ') events in $file" >&2
  [[ -n $chat || -n $since ]] || exit 0
fi

[[ -z $chat ]] || $json || echo "What the model was asked and answered: session $chat in Langfuse"
jq -r --argjson json $json --argjson problems $problems --arg chat "$chat" '
  select(($problems | not) or .level != "info") |
  if $json then tojson else
    ([to_entries[] | select(.key | IN("time", "level", "server", "event") | not) | select(.value != null and .value != $chat) |
      "\(.key)=\(.value)"] | join("  ")) as $rest |
    "\(.time[:23] | sub("T"; " "))  \({info: " ", warn: "!", error: "E"}[.level] // "?") \(.server + "         " | .[:9])  \(.event)  \($rest)"
  end' "$work.all"
