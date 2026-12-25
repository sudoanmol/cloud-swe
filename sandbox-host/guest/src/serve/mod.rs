//! `cswe-exec serve`: files, commands and ports of the VM, for its host, over vsock port 1024.
//!
//! # Protocol
//!
//! One call per connection. The request is one line of JSON, at most 1 MiB: `{"op": "...", ...}`. Raw bytes follow it only
//! for `write` and `port`. The answer is one line of JSON, and raw bytes follow it only for `read` and `port`:
//!
//! - `{"ok": true, ...}`
//! - `{"ok": false, "error": "not_found" | "invalid" | "too_large" | "no_space" | "failed", "message": "..."}`. The message
//!   never holds a file's contents or a command's text. The caller may still be sending when this arrives, so it must read
//!   the answer even when its own writing fails.
//!
//! | `op` | Request | Answer, beside `ok` |
//! | --- | --- | --- |
//! | `clock` | `ns` | Sets the wall clock |
//! | `sync` | | Flushes every file system. Then the bytes of memory in `use` |
//! | `usage` | | The bytes of memory in `use` |
//! | `reclaim` | | Gives up memory that holds files: the bytes in use `before` and `after`, and the `largest` three processes, each with its `name` and `bytes` |
//! | `freeze` | | Nothing writes to `/` from now on. The next byte, or the end of what is sent, ends that, and so do 5 seconds. A second line then says whether it `held` until the byte came |
//! | `info` | `path` | `name`, `path`, `kind` (`file`, `directory`, `symlink`), `size`, `mtimeMs` |
//! | `read` | `path`, `max` | `length`, then that many bytes. Fewer mean that reading failed halfway |
//! | `write` | `path`, `length`, `max`?, then `length` bytes | Written |
//! | `mkdir` | `path` | It exists, with its parents |
//! | `start` | `command` | `pid` at once, and `{"ended": true, "exitCode": n}` on a second line when it ends |
//! | `exec` | `command`, `timeoutMs` | `exitCode`, `stdout`, `truncated`, `timedOut` |
//! | `port` | `port`, then bytes | The bytes of `127.0.0.1:port`, or of `[::1]:port`. Half-closes are passed on |
//!
//! - **Nanoseconds and bytes are decimal strings:** a JavaScript number can't hold them.
//! - **Paths** start at the home folder of `user` when relative, and `..` is taken out of the text before any link is
//!   followed. `~` means nothing. New files and folders belong to `user`; an existing file keeps its owner, mode and links.
//! - **`write`** takes at most 64 MiB, and touches nothing until all bytes are here. A write that fails after that, such as
//!   on a full disk, may leave part of the file.
//! - **Commands** run once, as `user`, in a login shell in the home folder, with stdin and stderr on `/dev/null`. Death by
//!   a signal is exit code 128 + signal. Closing the connection stops nothing.
//! - **`exec`** keeps the first 4 MiB of stdout. Escaped as JSON they can take six times that. At the timeout it kills the
//!   command's process group, with exit code 124. The time a VM sleeps counts, because its clock jumps when it wakes.

mod account;
mod commands;
mod files;
pub mod freeze;
mod port;
mod system;

use std::fs;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::mem::size_of;
use std::net::Shutdown;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::os::unix::fs::{PermissionsExt, chown};
use std::os::unix::net::{UnixListener, UnixStream};
use std::sync::Arc;
use std::thread;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::process::{check, exit_code};
use account::Account;

const VSOCK_PORT: u32 = 1024;
const MAX_REQUEST: u64 = 1024 * 1024;
const MAX_BODY: u64 = 64 * 1024 * 1024;

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "lowercase", rename_all_fields = "camelCase")]
enum Request {
    Clock {
        ns: String,
    },
    Sync,
    Usage,
    Reclaim,
    Freeze,
    Info {
        path: String,
    },
    Read {
        path: String,
        max: u64,
    },
    Write {
        path: String,
        length: u64,
        max: Option<u64>,
    },
    Mkdir {
        path: String,
    },
    Start {
        command: String,
    },
    Exec {
        command: String,
        timeout_ms: u64,
    },
    Port {
        port: u16,
    },
}

#[derive(Serialize)]
#[serde(rename_all = "snake_case")]
enum Code {
    NotFound,
    Invalid,
    TooLarge,
    NoSpace,
    Failed,
}

struct Failure {
    code: Code,
    message: String,
}

impl Failure {
    fn new(code: Code, message: impl Into<String>) -> Self {
        let message = message.into();
        Self { code, message }
    }
}

impl From<io::Error> for Failure {
    fn from(error: io::Error) -> Self {
        let code = match error.raw_os_error() {
            Some(libc::ENOENT | libc::ENOTDIR) => Code::NotFound,
            // ENXIO is what opening a socket, or a FIFO that nobody reads, answers.
            Some(libc::EISDIR | libc::ENXIO | libc::ELOOP | libc::ENAMETOOLONG) => Code::Invalid,
            Some(libc::ENOSPC | libc::EDQUOT) => Code::NoSpace,
            // A NUL byte in a path.
            None if error.kind() == io::ErrorKind::InvalidInput => Code::Invalid,
            _ => Code::Failed,
        };
        Self::new(code, error.to_string())
    }
}

/// Listens until the process is killed. Returns only when it can't start.
pub fn run(unix_path: Option<&str>) -> io::Result<()> {
    let account = Arc::new(Account::load("user")?);
    let listener = match unix_path {
        Some(path) => listen_unix(path, &account)?,
        None => listen_vsock()?,
    };

    loop {
        let accepted = accept(&listener).and_then(|stream| {
            let account = Arc::clone(&account);
            thread::Builder::new().spawn(move || answer(&stream, &account))
        });

        if let Err(error) = accepted
            && error.kind() != io::ErrorKind::Interrupted
        {
            // Not `eprintln!`, which panics when the log is gone.
            let _ = writeln!(io::stderr(), "cswe-exec: accept: {error}");
            // Out of files or threads: let running calls give some back.
            thread::sleep(Duration::from_millis(50));
        }
    }
}

/// For the account, whose commands these are.
fn listen_unix(path: &str, account: &Account) -> io::Result<OwnedFd> {
    let listener = UnixListener::bind(path)?;
    chown(path, None, Some(account.gid))?;
    fs::set_permissions(path, fs::Permissions::from_mode(0o660))?;
    Ok(listener.into())
}

fn listen_vsock() -> io::Result<OwnedFd> {
    // SAFETY: plain system calls on a descriptor owned here, and an address struct for which all zeros is valid.
    unsafe {
        let fd = check(libc::socket(
            libc::AF_VSOCK,
            libc::SOCK_STREAM | libc::SOCK_CLOEXEC,
            0,
        ))?;
        let socket = OwnedFd::from_raw_fd(fd);
        let mut address: libc::sockaddr_vm = std::mem::zeroed();
        address.svm_family = libc::AF_VSOCK as libc::sa_family_t;
        address.svm_cid = libc::VMADDR_CID_ANY;
        address.svm_port = VSOCK_PORT;
        check(libc::bind(
            fd,
            (&raw const address).cast(),
            size_of::<libc::sockaddr_vm>() as libc::socklen_t,
        ))?;
        check(libc::listen(fd, 128))?;
        Ok(socket)
    }
}

/// A vsock connection is handled as a `UnixStream` too: std has no type for it, and every call made on it (read, write,
/// shutdown, timeout) works on any stream socket. Only std's own `accept` insists on a Unix address.
fn accept(listener: &OwnedFd) -> io::Result<UnixStream> {
    // SAFETY: accept4 may leave the address out, and the new descriptor belongs to nobody else.
    unsafe {
        let fd = check(libc::accept4(
            listener.as_raw_fd(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            libc::SOCK_CLOEXEC,
        ))?;
        Ok(UnixStream::from_raw_fd(fd))
    }
}

fn answer(stream: &UnixStream, account: &Account) {
    let mut input = BufReader::new(stream);
    let result =
        read_request(&mut input).and_then(|request| handle(request, &mut input, stream, account));

    if let Err(Failure { code, message }) = result {
        send(
            stream,
            &json!({ "ok": false, "error": code, "message": message }),
        );
        // Closing with unread bytes resets the connection, and the caller could lose the answer: take in what it still
        // sends, until it closes or goes quiet.
        let _ = stream.shutdown(Shutdown::Write);
        let _ = stream.set_read_timeout(Some(Duration::from_secs(1)));
        let _ = io::copy(&mut input.take(MAX_BODY), &mut io::sink());
    }
}

fn read_request(input: &mut impl BufRead) -> Result<Request, Failure> {
    let mut line = Vec::new();
    input.take(MAX_REQUEST + 1).read_until(b'\n', &mut line)?;

    if line.len() as u64 > MAX_REQUEST && !line.ends_with(b"\n") {
        return Err(Failure::new(
            Code::TooLarge,
            "the request line is over 1 MiB",
        ));
    }

    // Serde's own message can quote the request, and so a command.
    serde_json::from_slice(&line).map_err(|error| {
        let place = error.column();
        Failure::new(
            Code::Invalid,
            format!("unknown op or malformed request, at byte {place}"),
        )
    })
}

/// Answers the call. An `Err` is sent as the answer, so nothing may return one after its first `send`.
fn handle(
    request: Request,
    input: &mut (impl Read + Send),
    stream: &UnixStream,
    account: &Account,
) -> Result<(), Failure> {
    let ok = json!({ "ok": true });

    match request {
        Request::Clock { ns } => {
            system::set_clock(&ns)?;
            send(stream, &ok);
        }
        call @ (Request::Sync | Request::Usage) => {
            if matches!(call, Request::Sync) {
                system::sync();
            }
            let (used, _, swap) = system::memory()?;
            send(
                stream,
                &json!({ "ok": true, "use": used.to_string(), "swap": swap.to_string() }),
            );
        }
        Request::Reclaim => send(stream, &system::reclaim()?),
        Request::Freeze => {
            let frozen = freeze::start()?;
            send(stream, &ok);
            let _ = input.read(&mut [0]);
            send(stream, &json!({ "ok": true, "held": frozen.end() }));
        }
        Request::Info { path } => send(stream, &files::info(&account.path(&path)?)?),
        Request::Read { path, max } => {
            let (file, length) = files::open(&account.path(&path)?, max)?;
            send(stream, &json!({ "ok": true, "length": length }));
            // `take`, because the file may have grown since.
            let _ = pump(&mut file.take(length), &mut &*stream);
        }
        Request::Write { path, length, max } => {
            let path = account.path(&path)?;
            let body = read_body(input, length, max.unwrap_or(MAX_BODY).min(MAX_BODY))?;
            files::write(&path, &body, account)?;
            send(stream, &ok);
        }
        Request::Mkdir { path } => {
            files::make_folders(&account.path(&path)?, account)?;
            send(stream, &ok);
        }
        Request::Start { command } => {
            let mut child = commands::start(&command, account)?;
            send(stream, &json!({ "ok": true, "pid": child.id() }));
            // Waiting also reaps it, so this goes on when the caller is gone.
            if let Ok(status) = child.wait() {
                let code = exit_code(status);
                send(stream, &json!({ "ended": true, "exitCode": code }));
            }
        }
        Request::Exec {
            command,
            timeout_ms,
        } => {
            let timeout = Duration::from_millis(timeout_ms);
            send(stream, &commands::exec(&command, timeout, account)?);
        }
        Request::Port { port } => {
            let target = port::connect(port)?;
            send(stream, &ok);
            port::join(input, stream, &target);
        }
    }

    Ok(())
}

/// The whole body in memory, so an upload that is cut off changes nothing.
fn read_body(input: &mut impl Read, length: u64, max: u64) -> Result<Vec<u8>, Failure> {
    if length > max {
        return Err(Failure::new(
            Code::TooLarge,
            format!("over the limit of {max} bytes"),
        ));
    }

    let mut body = Vec::new();
    // A plain `with_capacity` ends the whole program when there is no memory.
    body.try_reserve_exact(length as usize)
        .map_err(|_| Failure::new(Code::Failed, "out of memory"))?;
    input.take(length).read_to_end(&mut body)?;

    if (body.len() as u64) < length {
        return Err(Failure::new(
            Code::Invalid,
            "the connection ended before the whole body",
        ));
    }

    Ok(body)
}

/// Writes one line. A caller that is gone needs no answer, so a failure is ignored.
fn send(mut stream: &UnixStream, value: &Value) {
    let _ = stream.write_all(format!("{value}\n").as_bytes());
}

/// Copies to the end of `from`. Not `io::copy`: its `splice` and `sendfile` shortcuts aren't dependable on vsock.
fn pump(from: &mut impl Read, to: &mut impl Write) -> io::Result<()> {
    let mut buffer = vec![0; 64 * 1024];

    loop {
        match from.read(&mut buffer) {
            Ok(0) => return Ok(()),
            Ok(count) => to.write_all(&buffer[..count])?,
            Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
            Err(error) => return Err(error),
        }
    }
}
