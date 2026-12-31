#!/usr/bin/env bash
# Adds, lists, tests and removes the server's MCP servers, from a Mac. It asks for a key without showing it, and keeps
# its own sign-in in the Keychain. No key or token is ever in the arguments of a command, which `ps` shows to anyone.
set -euo pipefail

usage='usage: deploy/mcp.sh <server address> add|test|remove <name>, or list'
server=${1:?$usage}
server=${server%/}
action=${2:?$usage}
name=${3:-}

[[ $server =~ ^https?://[A-Za-z0-9.:-]+$ ]] || { echo 'The server address looks like https://my-server.my-tailnet.ts.net:8787' >&2; exit 1; }
[[ $action == list || $name =~ ^[a-z0-9][a-z0-9-]*$ ]] || { echo "$usage. A name has small letters, digits and hyphens." >&2; exit 1; }

token=$(security find-generic-password -a cloud-swe-mcp -s "$server" -w 2>/dev/null || true)

sign_in() {
  echo 'Sign in on the page that opens, and copy what it then shows.' >&2
  open "$server/v1/auth/login?show=token"
  read -rsp 'Paste it here (it stays hidden): ' token
  echo >&2
  token=$(printf '%s' "$token" | grep -oE '[A-Za-z0-9_-]{43}') || { echo 'That holds no token.' >&2; exit 1; }
  printf 'add-generic-password -U -a cloud-swe-mcp -s "%s" -w "%s"\n' "$server" "$token" | security -i
}

# request <method> <path> [JSON]: sets $answer, or ends the script with the server's message.
request() {
  local status
  answer=$(printf '%s' "${3:-}" |
    curl -sS -X "$1" -K <(printf 'header = "Authorization: Bearer %s"\n' "$token") \
      -H 'Content-Type: application/json' --data-binary @- -w '\n%{http_code}' "$server/v1/mcp/servers$2")
  status=${answer##*$'\n'}
  answer=${answer%$'\n'*}

  if [[ $status == 401 ]]; then
    sign_in
    request "$@"
  elif [[ $status != 2* ]]; then
    jq -r '.error.message' <<<"$answer" >&2
    exit 1
  fi
}

# Reads a server's address and its key. Sets $config.
ask() {
  local url header key
  read -rp 'Address (https://…): ' url
  read -rsp 'Key (hidden; empty if it has none, or you sign in on a page): ' key
  echo
  header=Authorization

  if [[ -n $key ]]; then
    read -rp 'Header the key goes in [Authorization]: ' header
    header=${header:-Authorization}
    [[ $header != Authorization || $key == *' '* ]] || key="Bearer $key"
  fi

  config=$(printf '%s\n' "$url" "$header" "$key" | jq -Rnc '[inputs] as [$url, $header, $key] |
    {url: $url, headers: (if $key == "" then {} else {($header): $key} end)}')
}

try() {
  request POST "/$name/test"

  case $(jq -r .status <<<"$answer") in
    connected) echo "$name is connected, with $(jq -r .tools <<<"$answer") tools." ;;
    failed)
      echo "$name: $(jq -r .message <<<"$answer")" >&2
      exit 1
      ;;
    sign_in)
      [[ -z ${1:-} ]] || { echo "$name is still not signed in." >&2; exit 1; }
      open "$(jq -r .url <<<"$answer")"
      read -rp "Sign in to $name on the page that opens, then press Return. "
      try again
      ;;
  esac
}

case $action in
  add)
    ask
    request PUT "/$name" "$config"
    try
    ;;
  test) try ;;
  remove)
    request DELETE "/$name"
    echo "$name is removed."
    ;;
  list)
    request GET ''
    jq -r '.servers[] | [.name, .origin, "sign-in: \(.auth)", "tools: \(.tools // "not listed yet")"] | @tsv' <<<"$answer" |
      column -ts $'\t'
    ;;
  *)
    echo "$usage" >&2
    exit 1
    ;;
esac
