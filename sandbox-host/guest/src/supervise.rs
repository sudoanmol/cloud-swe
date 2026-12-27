//! `cswe-exec supervise <intent>`: runs one shell command and keeps a report of it in files, which the server polls.
//!
//! `server/src/commands/supervisor.ts` has the intent and the report, `specs/Commands.tla` the order of the steps. All
//! files start with the intent's `prefix`:
//!
//! - `.lock`: a folder, made first. Whoever finds it there ends at once, so a command that is sent twice runs once.
//! - `.json`: the report, replaced as a whole. Its `heartbeat` goes up five times a second while the command runs.
//! - `.log`: all output, up to 100 MB.
//! - `.cancel`: made by the server to stop the command. It is looked for only after the first report is saved, so a
//!   server that has made it and sees no report knows that the command will never start.
//!
//! When memory ran out while the command ran, its output ends with a line that says so.

use std::collections::HashMap;
use std::fs::{self, DirBuilder, File, OpenOptions};
use std::io::{self, Read, Write};
use std::mem;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::os::unix::process::CommandExt;
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::ptr;
use std::time::{Duration, Instant};

use serde::Deserialize;
use serde_json::{Value, json};

use crate::process::{check, exit_code, open_pidfd, wait_readable};

const HEARTBEAT: Duration = Duration::from_millis(200);

/// Between asking a command to stop and killing it.
const STOP_GRACE: Duration = Duration::from_secs(2);

/// How long a program left in the background may hold the output open after its shell ended.
const OUTPUT_GRACE: Duration = Duration::from_secs(1);

/// `BACKGROUND_LIMITS.liveBytes` in `protocol/src/background.ts`.
const REPORTED_BYTES: usize = 64_000;
const LOG_BYTES: usize = 100_000_000;

/// The count is the whole sandbox's, so nobody can say whose process it was. That one may only have been a child of the
/// command, whose own exit code then says nothing of it.
const OUT_OF_MEMORY: &str = "\n[The sandbox ran out of memory while this command ran, and the kernel killed a process: \
    this command's or another one's. `free -m` and `ps aux --sort=-rss` show what uses the memory.]\n";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Intent {
    identity: Value,
    command: String,
    cwd: String,
    timeout_seconds: Option<f64>,
    prefix: String,
    /// The environment's values, as JSON. A command that already runs keeps the ones it started with.
    env_path: Option<String>,
}

pub fn run(intent: &str) -> io::Result<()> {
    let intent: Intent = serde_json::from_str(intent)?;
    let mut lock = DirBuilder::new();
    lock.mode(0o700).create(intent.prefix.clone() + ".lock")?;

    let mut report = Report::new(intent.identity.clone(), intent.prefix.clone());
    report.save_running()?;

    if report.is_cancelled() {
        return report.save_exited(130, Termination::Cancelled);
    }

    let signals = catch_signals()?;
    let kills = memory_kills();

    match spawn(&intent) {
        Ok(child) => {
            let (code, termination) = watch(child, &signals, intent.timeout_seconds, &mut report)?;
            if memory_kills() > kills {
                report.append(OUT_OF_MEMORY);
            }
            // The report matters more than the log when both don't fit on the disk.
            report.save_exited(code, termination).or_else(|_| {
                // An open file keeps its space after it is removed.
                report.log = None;
                fs::remove_file(intent.prefix.clone() + ".log")?;
                report.save_exited(code, termination)
            })
        }
        Err(error) => {
            report.append("Unable to start shell");
            report.save_exited(-error.raw_os_error().unwrap_or(1), Termination::Exit)
        }
    }
}

#[derive(Clone, Copy, PartialEq)]
enum Termination {
    Exit,
    Cancelled,
    Timeout,
}

impl Termination {
    fn name(self) -> &'static str {
        match self {
            Self::Exit => "exit",
            Self::Cancelled => "cancelled",
            Self::Timeout => "timeout",
        }
    }
}

struct Report {
    identity: Value,
    prefix: String,
    heartbeat: u64,
    /// The end of the output.
    output: String,
    output_bytes: usize,
    output_newlines: usize,
    log: Option<File>,
    is_log_full: bool,
}

impl Report {
    fn new(identity: Value, prefix: String) -> Self {
        Self {
            identity,
            prefix,
            heartbeat: 0,
            output: String::new(),
            output_bytes: 0,
            output_newlines: 0,
            log: None,
            is_log_full: false,
        }
    }

    fn is_cancelled(&self) -> bool {
        Path::new(&(self.prefix.clone() + ".cancel")).exists()
    }

    fn append(&mut self, text: &str) {
        if text.is_empty() {
            return;
        }

        self.output_bytes += text.len();
        self.output_newlines += text.matches('\n').count();

        // The log must not fill the disk. It says where it stops.
        if self.output_bytes <= LOG_BYTES {
            self.log(text);
        } else if !self.is_log_full {
            self.is_log_full = true;
            self.log("\n[output truncated at 100 MB]\n");
        }

        self.output.push_str(text);
        let start = self.output.len().saturating_sub(REPORTED_BYTES);
        self.output.drain(..self.output.ceil_char_boundary(start));
    }

    /// Best effort: a full disk must not end the command.
    fn log(&mut self, text: &str) {
        if self.log.is_none() {
            self.log = OpenOptions::new()
                .append(true)
                .create(true)
                .mode(0o600)
                .open(self.prefix.clone() + ".log")
                .ok();
        }

        if let Some(log) = &mut self.log {
            let _ = log.write_all(text.as_bytes());
        }
    }

    fn save_running(&self) -> io::Result<()> {
        self.save(json!({
            "kind": "running",
            "identity": self.identity,
            "output": self.output,
            "outputBytes": self.output_bytes,
            "outputNewlines": self.output_newlines,
            "heartbeat": self.heartbeat,
        }))
    }

    fn save_exited(&self, code: i32, termination: Termination) -> io::Result<()> {
        self.save(json!({
            "kind": "exited",
            "identity": self.identity,
            "output": self.output,
            "outputBytes": self.output_bytes,
            "outputNewlines": self.output_newlines,
            "exitCode": code,
            "termination": termination.name(),
        }))
    }

    fn save(&self, report: Value) -> io::Result<()> {
        let next = self.prefix.clone() + ".next";
        OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(&next)?
            .write_all(report.to_string().as_bytes())?;
        fs::rename(next, self.prefix.clone() + ".json")
    }
}

/// How many processes the kernel has killed for want of memory. None where it doesn't say.
fn memory_kills() -> Option<u64> {
    kills_in(&fs::read_to_string("/proc/vmstat").ok()?)
}

fn kills_in(vmstat: &str) -> Option<u64> {
    vmstat
        .lines()
        .find_map(|line| line.strip_prefix("oom_kill "))?
        .parse()
        .ok()
}

fn spawn(intent: &Intent) -> io::Result<Child> {
    let vars: HashMap<String, String> = intent
        .env_path
        .as_ref()
        .and_then(|path| serde_json::from_slice(&fs::read(path).ok()?).ok())
        .unwrap_or_default();
    let mut shell = Command::new("bash");

    shell
        .args(["-lc", &intent.command])
        .current_dir(&intent.cwd)
        .envs(vars)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    // SAFETY: only system calls, on memory of its own.
    unsafe { shell.pre_exec(prepare_child) };

    shell.spawn()
}

/// Runs between fork and exec. The shell leads a group of its own, so that a stop reaches everything it starts, and
/// doesn't inherit the signals that only this program holds back.
fn prepare_child() -> io::Result<()> {
    // SAFETY: the set is initialised before it is used.
    unsafe {
        check(libc::setsid())?;
        let mut none = mem::zeroed();
        check(libc::sigemptyset(&mut none))?;
        check(libc::sigprocmask(libc::SIG_SETMASK, &none, ptr::null_mut()))?;
    }
    Ok(())
}

/// Follows the command to its end.
fn watch(
    mut child: Child,
    signals: &OwnedFd,
    timeout_seconds: Option<f64>,
    report: &mut Report,
) -> io::Result<(i32, Termination)> {
    let pidfd = open_pidfd(&child)?;
    let group = child.id() as libc::pid_t;
    let mut stdout = child.stdout.take().map(Stream::new);
    let mut stderr = child.stderr.take().map(Stream::new);
    let mut code = None;
    let mut termination = Termination::Exit;

    let mut beat_at = Instant::now() + HEARTBEAT;
    let mut stop_at =
        timeout_seconds.map(|seconds| Instant::now() + Duration::from_secs_f64(seconds));
    let mut kill_at = None;
    let mut leave_at = None;

    loop {
        let until = [Some(beat_at), stop_at, kill_at, leave_at]
            .into_iter()
            .flatten()
            .min()
            .unwrap_or(beat_at);
        let [out, err, ended, signalled] = wait_readable(
            [
                stdout.as_ref().map(|stream| stream.pipe.as_raw_fd()),
                stderr.as_ref().map(|stream| stream.pipe.as_raw_fd()),
                code.is_none().then_some(pidfd.as_raw_fd()),
                (termination == Termination::Exit).then_some(signals.as_raw_fd()),
            ],
            until,
        )?;

        if out {
            stdout = stdout.map_or(Ok(None), |stream| stream.read(report))?;
        }
        if err {
            stderr = stderr.map_or(Ok(None), |stream| stream.read(report))?;
        }
        if ended {
            code = Some(exit_code(child.wait()?));
            leave_at = Some(Instant::now() + OUTPUT_GRACE);
        }

        let now = Instant::now();
        let is_due = |at: Option<Instant>| at.is_some_and(|at| at <= now);

        if is_due(kill_at) {
            kill_at = None;
            signal_group(group, libc::SIGKILL);
        }
        // What the command left in the background may go on, but not after a stop: that waits until it is gone or killed.
        if is_due(leave_at) {
            leave_at = None;
            stdout = None;
            stderr = None;
        }
        if let Some(code) = code
            && stdout.is_none()
            && stderr.is_none()
            && (kill_at.is_none() || !is_group_alive(group))
        {
            return Ok((code, termination));
        }

        let is_beat = beat_at <= now;
        let reason = if signalled || (is_beat && report.is_cancelled()) {
            Some(Termination::Cancelled)
        } else {
            is_due(stop_at).then_some(Termination::Timeout)
        };

        if let Some(reason) = reason
            && termination == Termination::Exit
        {
            termination = reason;
            stop_at = None;
            kill_at = Some(now + STOP_GRACE);
            signal_group(group, libc::SIGTERM);
        }
        if is_beat {
            beat_at = now + HEARTBEAT;
            report.heartbeat += 1;
            // A full disk may have room again by the next one.
            let _ = report.save_running();
        }
    }
}

struct Stream<R> {
    pipe: R,
    /// The start of a character whose end hasn't been read.
    partial: Vec<u8>,
}

impl<R: Read> Stream<R> {
    fn new(pipe: R) -> Self {
        Self {
            pipe,
            partial: Vec::new(),
        }
    }

    /// Reads what is there. None once it has ended.
    fn read(mut self, report: &mut Report) -> io::Result<Option<Self>> {
        let mut buffer = [0; 64 * 1024];
        let count = self.pipe.read(&mut buffer)?;

        if count == 0 {
            report.append(&String::from_utf8_lossy(&self.partial));
            return Ok(None);
        }

        self.partial.extend_from_slice(&buffer[..count]);
        let rest = self.partial.split_off(whole_characters(&self.partial));
        report.append(&String::from_utf8_lossy(&mem::replace(
            &mut self.partial,
            rest,
        )));
        Ok(Some(self))
    }
}

/// How many of the bytes come before a character that is cut off at the end.
fn whole_characters(bytes: &[u8]) -> usize {
    let last = bytes
        .utf8_chunks()
        .last()
        .map_or(&[][..], |chunk| chunk.invalid());
    let is_cut_off = str::from_utf8(last).is_err_and(|error| error.error_len().is_none());

    bytes.len() - if is_cut_off { last.len() } else { 0 }
}

/// A descriptor that becomes readable when somebody asks this program to end, which then stops its command first.
fn catch_signals() -> io::Result<OwnedFd> {
    // SAFETY: the set is initialised before it is used, and the new descriptor belongs to nobody else.
    unsafe {
        let mut set = mem::zeroed();
        check(libc::sigemptyset(&mut set))?;
        check(libc::sigaddset(&mut set, libc::SIGTERM))?;
        check(libc::sigaddset(&mut set, libc::SIGINT))?;
        check(libc::sigprocmask(libc::SIG_BLOCK, &set, ptr::null_mut()))?;
        let fd = check(libc::signalfd(-1, &set, libc::SFD_CLOEXEC))?;
        Ok(OwnedFd::from_raw_fd(fd))
    }
}

fn is_group_alive(group: libc::pid_t) -> bool {
    // SAFETY: a plain system call. Signal 0 only asks.
    unsafe { libc::kill(-group, 0) == 0 }
}

/// It may have ended by itself.
fn signal_group(group: libc::pid_t, signal: libc::c_int) {
    // SAFETY: a plain system call.
    unsafe { libc::kill(-group, signal) };
}

#[cfg(test)]
mod tests {
    use super::{kills_in, whole_characters};

    #[test]
    fn the_count_of_kills_is_found_by_its_whole_name() {
        assert_eq!(kills_in("pgfault 9\noom_kill 3\nzone_reclaim 0\n"), Some(3));
        assert_eq!(kills_in("oom_kill_other 7\n"), None);
    }

    #[test]
    fn only_a_character_cut_off_at_the_end_waits_for_more() {
        assert_eq!(whole_characters(b""), 0);
        assert_eq!(whole_characters("né".as_bytes()), 3);
        assert_eq!(whole_characters(&"né".as_bytes()[..2]), 1);
        assert_eq!(whole_characters(&"😀".as_bytes()[..3]), 0);
        // No character starts like this, so there is nothing to wait for.
        assert_eq!(whole_characters(b"a\xff"), 2);
        assert_eq!(whole_characters(b"\xffa"), 2);
    }
}
