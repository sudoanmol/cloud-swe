# What the sandbox double needs inside a task's image, in one folder: sandbox-exec, Node, Git, rg and openssl. Each brings its
# own C library and loader, so they run in any glibc or musl image and nothing of the image is replaced. Also the image
# the isolation check probes from.
ARG EXEC_IMAGE
FROM ${EXEC_IMAGE} AS exec

FROM node:24-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates git openssl patchelf ripgrep \
  && rm -rf /var/lib/apt/lists/*
# The double makes its certificate authority with openssl's defaults, which name no key usage. Python 3.13 and later refuse
# such an authority, so every download by pip or requests would fail. Only the double's own openssl reads this.
RUN printf '%s\n' '[req]' 'distinguished_name = name' 'x509_extensions = authority' '[name]' '[authority]' \
  'basicConstraints = critical, CA:true' 'keyUsage = critical, keyCertSign, cRLSign' 'subjectKeyIdentifier = hash' \
  > /tmp/openssl.cnf
RUN set -eu; cd /; to=/opt/cloud-swe-eval; mkdir -p $to/bin $to/lib; \
  cp /usr/local/bin/node /usr/bin/rg $to/bin/; \
  cp -a /usr/lib/git-core $to/git-core; rm $to/git-core/git; cp /usr/bin/git $to/git-core/git; \
  cp -r /usr/share/git-core/templates $to/git-templates; \
  cp /usr/bin/openssl $to/lib/openssl; mv /tmp/openssl.cnf $to/lib/; \
  loader=$(patchelf --print-interpreter $to/bin/node); cp -L $loader $to/lib/loader; \
  for file in $(find $to/bin $to/git-core $to/lib/openssl -type f); do \
    patchelf --print-interpreter $file >/dev/null 2>&1 || continue; \
    for library in $(ldd $file | grep -o '/[^ ]*'); do cp -Ln $library $to/lib/; done; \
    patchelf --set-interpreter $to/lib/loader --force-rpath --set-rpath $to/lib $file; \
  done; \
  printf '#!/bin/sh\nexport GIT_EXEC_PATH=%s/git-core GIT_TEMPLATE_DIR=%s/git-templates\nexec %s/git-core/git "$@"\n' $to $to $to > $to/bin/git; \
  printf '#!/bin/sh\nexport OPENSSL_CONF=%s/lib/openssl.cnf\nexec %s/lib/openssl "$@"\n' $to $to > $to/bin/openssl; \
  chmod +x $to/bin/git $to/bin/openssl
COPY --from=exec /usr/local/bin/sandbox-exec /opt/cloud-swe-eval/bin/
