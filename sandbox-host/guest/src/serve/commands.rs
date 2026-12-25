//! Commands, each in a login shell and a session of its own.

use std::io::{self, Read};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use super::account::Account;
use super::{Code, Failure, check};

const PATH: &str = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

/// The caller takes 4,194,304 characters. Decoding never makes more characters than there were bytes, so this holds.
const MAX_STDOUT: usize = 4 * 1024 * 1024;

/// How long a program left in the background may hold stdout open after its shell ended.
const STDOUT_GRACE: Duration = Duration::from_millis(200);

pub fn start(command: &str, account: &Account) -> Result<Child, Failure> {
    spawn(command, account, Stdio::null())
}

pub fn exec(command: &str, timeout: Duration, account: &Account) -> Result<Value, Failure> {
    let until = Instant::now() + timeout;
    let mut child = spawn(command, account, Stdio::piped())?;
    let followed = follow(&mut child, until);

    // Also reaps it when following it failed.
    if !matches!(
        followed,
        Ok(Followed {
            status: Some(_),
            ..
        })
    ) {
        kill_group(&mut child)?;
    }

    let Followed {
        output,
        truncated,
        status,
    } = followed?;

    Ok(json!({
        "ok": true,
        "exitCode": status.map_or(124, exit_code),
        "stdout": String::from_utf8_lossy(&output),
        "truncated": truncated,
        "timedOut": status.is_none(),
    }))
}

struct Followed {
    output: Vec<u8>,
    truncated: bool,
    /// None when the time ran out first.
    status: Option<ExitStatus>,
}

/// Reads the command's stdout until it has ended or the time is up.
fn follow(child: &mut Child, mut until: Instant) -> io::Result<Followed> {
    let pidfd = open_pidfd(child)?;
    let mut stdout = child.stdout.take();
    let mut buffer = vec![0; 64 * 1024];
    let mut output = Vec::new();
    let mut truncated = false;
    let mut status = None;

    while stdout.is_some() || status.is_none() {
        let pipe_fd = stdout.as_ref().map(AsRawFd::as_raw_fd);
        let exit_fd = status.is_none().then_some(pidfd.as_raw_fd());
        let [readable, exited] = wait_readable([pipe_fd, exit_fd], until)?;

        if exited {
            status = Some(child.wait()?);
            until = Instant::now() + STDOUT_GRACE;
        }

        if readable && let Some(pipe) = &mut stdout {
            let count = pipe.read(&mut buffer)?;
            let kept = count.min(MAX_STDOUT - output.len());
            output.extend_from_slice(&buffer[..kept]);
            // Read on past the limit: a full pipe would block the command.
            truncated |= kept < count;

            if count == 0 {
                stdout = None;
            }
        }

        if Instant::now() >= until {
            break;
        }
    }

    Ok(Followed {
        output,
        truncated,
        status,
    })
}

pub fn exit_code(status: ExitStatus) -> i32 {
    status
        .code()
        .unwrap_or_else(|| 128 + status.signal().unwrap_or(0))
}

fn spawn(command: &str, account: &Account, stdout: Stdio) -> Result<Child, Failure> {
    let groups = account.groups()?;
    let (uid, gid) = (account.uid, account.gid);
    let mut shell = Command::new("/bin/bash");

    shell
        .args(["-l", "-c", command])
        .current_dir(&account.home)
        .env_clear()
        .env("HOME", &account.home)
        .env("USER", &account.name)
        .env("LOGNAME", &account.name)
        .env("SHELL", "/bin/bash")
        .env("PATH", PATH)
        .env("LANG", "C.UTF-8")
        // With 8 GB of memory and 4 GB of swap, Node would stop a program at 2.2 GB of heap, which ended a big project's
        // preview with 2 GB of swap still free. Set before the login shell, so any value a profile or a project sets wins.
        .env("NODE_OPTIONS", "--max-old-space-size=4096")
        .stdin(Stdio::null())
        .stdout(stdout)
        .stderr(Stdio::null());

    // SAFETY: `prepare_child` only makes system calls. Std has already put SIGPIPE back, and this program blocks no signal.
    unsafe { shell.pre_exec(move || prepare_child(uid, gid, &groups)) };

    shell
        .spawn()
        .map_err(|error| Failure::new(Code::Failed, format!("the command didn't start: {error}")))
}

/// Runs between fork and exec, where another thread's locks stay locked forever: no allocation, and raw system calls for
/// the account, because libc's versions take locks to change every thread.
fn prepare_child(uid: libc::uid_t, gid: libc::gid_t, groups: &[libc::gid_t]) -> io::Result<()> {
    // SAFETY: every pointer is to memory that outlives its call.
    unsafe {
        check(libc::setsid())?;

        // The helper is exempt from the out-of-memory killer. Its commands must not be.
        let score = check(libc::open(
            c"/proc/self/oom_score_adj".as_ptr(),
            libc::O_WRONLY | libc::O_CLOEXEC,
        ))?;
        if libc::write(score, c"0".as_ptr().cast(), 1) != 1 {
            return Err(io::Error::last_os_error());
        }
        libc::close(score);

        // Closed at exec, not now: std reports a failed exec through one of them.
        syscall(libc::syscall(
            libc::SYS_close_range,
            3,
            libc::c_uint::MAX,
            libc::CLOSE_RANGE_CLOEXEC,
        ))?;

        syscall(libc::syscall(
            libc::SYS_setgroups,
            groups.len(),
            groups.as_ptr(),
        ))?;
        syscall(libc::syscall(libc::SYS_setgid, gid))?;
        syscall(libc::syscall(libc::SYS_setuid, uid))?;
    }
    Ok(())
}

fn syscall(result: libc::c_long) -> io::Result<libc::c_int> {
    // Every call here answers -1, 0 or a descriptor.
    check(result as libc::c_int)
}

/// The child leads its group. While it isn't reaped, the number can't belong to another one.
fn kill_group(child: &mut Child) -> io::Result<()> {
    if child.try_wait()?.is_none() {
        // SAFETY: a plain system call.
        unsafe { libc::kill(-(child.id() as libc::pid_t), libc::SIGKILL) };
        child.wait()?;
    }
    Ok(())
}

/// A descriptor that becomes readable when the child ends.
fn open_pidfd(child: &Child) -> io::Result<OwnedFd> {
    // SAFETY: the new descriptor belongs to nobody else.
    unsafe {
        let fd = syscall(libc::syscall(libc::SYS_pidfd_open, child.id(), 0))?;
        Ok(OwnedFd::from_raw_fd(fd))
    }
}

/// Waits until one of them can be read or has ended, or until the time is up. May return early with neither.
fn wait_readable(fds: [Option<RawFd>; 2], until: Instant) -> io::Result<[bool; 2]> {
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
    match check(unsafe { libc::poll(polled.as_mut_ptr(), 2, timeout) }) {
        Err(error) if error.kind() == io::ErrorKind::Interrupted => Ok([false; 2]),
        Err(error) => Err(error),
        Ok(_) => Ok(polled.map(|fd| fd.revents != 0)),
    }
}
