export PLAYWRIGHT_BROWSERS_PATH=/opt/playwright

# Where `cargo install` and `go install` put programs.
export PATH="$PATH:$HOME/.cargo/bin:$HOME/go/bin"

# agent-browser drives the Chromium that is here already. The VM is what keeps it apart.
export AGENT_BROWSER_EXECUTABLE_PATH=/usr/local/bin/chromium
export AGENT_BROWSER_ARGS=--no-sandbox

# Programs that read a certificate list of their own get the system's, which has the certificate of the host's proxy:
# Node, Python (requests, httplib2, gRPC), Deno, and what reads OpenSSL's variable, such as uv. The protocol reserves
# these names.
export NODE_EXTRA_CA_CERTS=/etc/ssl/certs/ca-certificates.crt
export REQUESTS_CA_BUNDLE=/etc/ssl/certs/ca-certificates.crt
export SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt
export HTTPLIB2_CA_CERTS=/etc/ssl/certs/ca-certificates.crt
export DENO_CERT=/etc/ssl/certs/ca-certificates.crt
export GRPC_DEFAULT_SSL_ROOTS_FILE_PATH=/etc/ssl/certs/ca-certificates.crt
