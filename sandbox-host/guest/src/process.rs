//! Child processes and what can be waited for, shared by the subcommands.

use std::io;
use std::os::fd::{FromRawFd, OwnedFd, RawFd};
use std::os::unix::process::ExitStatusExt;
use std::process::{Child, ExitStatus};
use std::time::Instant;

/// Death by a signal is 128 plus its number, as bash reports it.
pub fn exit_code(status: ExitStatus) -> i32 {
    status
        .code()
        .unwrap_or_else(|| 128 + status.signal().unwrap_or(0))
}

/// The error of a system call that answers -1.
pub fn check(result: libc::c_int) -> io::Result<libc::c_int> {
    if result == -1 {
        return Err(io::Error::last_os_error());
    }
    Ok(result)
}

pub fn syscall(result: libc::c_long) -> io::Result<libc::c_int> {
    // Every call here answers -1, 0 or a descriptor.
    check(result as libc::c_int)
}

/// A descriptor that becomes readable when the child ends.
pub fn open_pidfd(child: &Child) -> io::Result<OwnedFd> {
    // SAFETY: the new descriptor belongs to nobody else.
    unsafe {
        let fd = syscall(libc::syscall(libc::SYS_pidfd_open, child.id(), 0))?;
        Ok(OwnedFd::from_raw_fd(fd))
    }
}

/// Waits until one of them can be read or has ended, or until the time is up. May return early with none.
pub fn wait_readable<const N: usize>(
    fds: [Option<RawFd>; N],
    until: Instant,
) -> io::Result<[bool; N]> {
    let left = until.saturating_duration_since(Instant::now());
    // Rounded up, so that the last millisecond isn't spent spinning.
    let timeout = i32::try_from(left.as_millis() + 1).unwrap_or(i32::MAX);
    let mut polled = fds.map(|fd| libc::pollfd {
        // Poll skips negative ones.
        fd: fd.unwrap_or(-1),
        events: libc::POLLIN,
        revents: 0,
    });

    // SAFETY: the pointer and count are of a live array.
    match check(unsafe { libc::poll(polled.as_mut_ptr(), N as libc::nfds_t, timeout) }) {
        Err(error) if error.kind() == io::ErrorKind::Interrupted => Ok([false; N]),
        Err(error) => Err(error),
        Ok(_) => Ok(polled.map(|fd| fd.revents != 0)),
    }
}
