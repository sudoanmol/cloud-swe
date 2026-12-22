# Path: server/scripts/e2b-template/sandbox-ca.sh, installed in /etc/profile.d, which every E2B command reads.
# Used by: server/scripts/e2b-template.ts.
# Purpose: Makes programs with a certificate list of their own trust E2B's. E2B adds a header to a request by answering for the host itself, with a certificate it puts in the system's list when the sandbox starts.

# Node, Python (requests, httplib2, gRPC), Deno, and what reads OpenSSL's variable, such as uv. The protocol reserves these names.
export NODE_EXTRA_CA_CERTS=/etc/ssl/certs/ca-certificates.crt
export REQUESTS_CA_BUNDLE=/etc/ssl/certs/ca-certificates.crt
export SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt
export HTTPLIB2_CA_CERTS=/etc/ssl/certs/ca-certificates.crt
export DENO_CERT=/etc/ssl/certs/ca-certificates.crt
export GRPC_DEFAULT_SSL_ROOTS_FILE_PATH=/etc/ssl/certs/ca-certificates.crt

# Chromium reads only its own list and the user's, and Java's packages build theirs from the links in /etc/ssl/certs, so
# each certificate is added to both, once. Never as root, who builds the template: each build step runs on a machine with a
# certificate of its own, and a link to one that is gone fails the build.
(
  [ "$(id -u)" != 0 ] || exit
  db="$HOME/.pki/nssdb"

  for certificate in /usr/local/share/ca-certificates/e2b-*.crt; do
    name="${certificate##*/}"
    [ -e "$certificate" ] && [ ! -e "$db/$name.added" ] || continue
    sudo -n ln -sf "$certificate" "/etc/ssl/certs/${name%.crt}.pem"
    mkdir -p "$db"

    # Two commands can start at once.
    (
      flock 9
      [ -e "$db/cert9.db" ] || certutil -d "sql:$db" -N --empty-password
      [ -e "$db/$name.added" ] || { certutil -d "sql:$db" -A -t C,, -n "$name" -i "$certificate" && touch "$db/$name.added"; }
    ) 9> "$db/lock"
  done
) > /dev/null 2>&1
