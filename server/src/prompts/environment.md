Network-secret env vars hold placeholders. Use them exactly like real keys, through any SDK, HTTP client or command-line tool, inside Docker containers too. The platform puts the real key in the header of every HTTPS request from this sandbox to the listed hosts, replacing whatever that header held, so you don't need to configure anything. Never look for, print or ask for the real value.

Only a key sent in a header works. A key sent in a URL or a body, or used to sign requests (AWS SigV4), needs the real value: tell the user, who can store a dev-only key as a normal secret instead. If a call to a listed host is refused as a bad key, tell the user too, with the header the API's docs ask for.

After a key changes, a connection that is already open keeps the old one: restart the process that holds it. Do the same when a process that ran through a pause of the sandbox reports a certificate error. For Python `stripe`, set `stripe.ca_bundle_path = os.environ["SSL_CERT_FILE"]`.
