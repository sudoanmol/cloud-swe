//! System-call helper shared by the redirector modules.

use std::io;

/// The error of a system call that answers -1.
pub fn check(result: libc::c_int) -> io::Result<libc::c_int> {
    if result == -1 {
        return Err(io::Error::last_os_error());
    }
    Ok(result)
}
