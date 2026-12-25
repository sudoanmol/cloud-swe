//! Turns connections to port 443 to the redirector: those of the agent's programs, and of its containers.

use std::io::{self, Write};
use std::process::{Command, Stdio};

use super::redirect::PORT;

/// What gets no secret header is everything else, such as a service that systemd starts: only `user.slice` is turned. A
/// container on the machine's own network counts there only when Docker puts its containers below `user.slice`. To hosts
/// without a key everything goes as before, but for UDP to port 443, which is refused to all that is turned, so that a
/// browser doesn't go around the redirector with QUIC. A restore either does all of this or nothing, and empties a chain
/// of ours that is there already. The jumps to it are then there twice, which changes nothing.
fn rules() -> String {
    format!(
        "*nat
:CSWE - [0:0]
:CSWE_IN - [0:0]
-A CSWE -o lo -j RETURN
-A CSWE -p tcp -j REDIRECT --to-ports {PORT}
-A CSWE_IN -i docker0 -p tcp -j REDIRECT --to-ports {PORT}
-A CSWE_IN -i br-+ -p tcp -j REDIRECT --to-ports {PORT}
-I OUTPUT 1 -p tcp --dport 443 -m cgroup --path user.slice -j CSWE
-I PREROUTING 1 -p tcp --dport 443 -j CSWE_IN
COMMIT
*filter
-I INPUT 1 -p tcp --dport {PORT} -m conntrack --ctstate DNAT -j ACCEPT
-I OUTPUT 1 -p udp --dport 443 -m cgroup --path user.slice -j REJECT
-I FORWARD 1 -p udp --dport 443 -j REJECT
COMMIT
"
    )
}

pub fn turn_on() -> io::Result<()> {
    let rules = rules();
    // Side by side, because each takes some milliseconds, and a sandbox's wake waits for them.
    let started = ["iptables-restore", "ip6tables-restore"].map(|program| {
        let mut child = Command::new(program)
            .args(["--wait", "--noflush"])
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .spawn()?;
        if let Some(mut input) = child.stdin.take() {
            input.write_all(rules.as_bytes())?;
        }
        Ok::<_, io::Error>(child)
    });

    for child in started {
        if !child?.wait()?.success() {
            return Err(io::Error::other("the firewall refused the rules"));
        }
    }
    Ok(())
}
