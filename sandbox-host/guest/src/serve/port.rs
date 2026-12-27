//! A connection to a server inside the VM, joined to the caller's.

use std::io::{ErrorKind, Read};
use std::net::{Ipv4Addr, Ipv6Addr, Shutdown, TcpStream};
use std::os::unix::net::UnixStream;
use std::thread;

use super::{Code, Failure, pump};

pub fn connect(port: u16) -> Result<TcpStream, Failure> {
    let stream = TcpStream::connect((Ipv4Addr::LOCALHOST, port))
        // The first error, because the second may only say that there is no IPv6.
        .or_else(|error| TcpStream::connect((Ipv6Addr::LOCALHOST, port)).map_err(|_| error))
        .map_err(|error| match error.kind() {
            ErrorKind::ConnectionRefused => {
                Failure::new(Code::NotFound, "nothing listens on this port")
            }
            _ => error.into(),
        })?;

    // With no server, the kernel can pick this very port for our end, and joins the socket to itself.
    if stream.local_addr()? == stream.peer_addr()? {
        return Err(Failure::new(Code::NotFound, "nothing listens on this port"));
    }

    stream.set_nodelay(true)?;
    Ok(stream)
}

/// Passes bytes both ways until both ends are done. `input` reads from `caller`, and may hold bytes already.
///
/// The end of one direction is passed on as a half-close. An error closes the other side whole, which also wakes the
/// opposite direction when it waits there: after a VM wakes, the caller's side is gone and the server's isn't.
pub fn join(input: &mut (impl Read + Send), caller: &UnixStream, server: &TcpStream) {
    let shutdown_after = |result: std::io::Result<()>| match result {
        Ok(()) => Shutdown::Write,
        Err(_) => Shutdown::Both,
    };

    thread::scope(|scope| {
        let answers = thread::Builder::new().spawn_scoped(scope, || {
            let how = shutdown_after(pump(&mut &*server, &mut &*caller));
            let _ = caller.shutdown(how);
        });

        if answers.is_ok() {
            let how = shutdown_after(pump(input, &mut &*server));
            let _ = server.shutdown(how);
        }
    });
}
