//! Holds the disk still while the host copies it.
//!
//! The process that froze it also thaws it, and it is one of its own: a helper that hangs or dies must not leave the disk
//! frozen, because then every program that writes waits forever.

use std::fs::File;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::os::fd::AsRawFd;
use std::process::{Child, ChildStdout, Command, Stdio};

use crate::process::check;

/// `linux/fs.h`: `_IOWR('X', 119, int)` and `_IOWR('X', 120, int)`.
const FIFREEZE: u32 = 0xc004_5877;
const FITHAW: u32 = 0xc004_5878;

const LONGEST_MS: libc::c_int = 5000;

/// The process: freezes `/`, says so, and thaws it when its input ends or the time is up. Then it says whether the disk
/// was frozen until that moment. From the first line on nothing may end it early.
pub fn hold() -> io::Result<()> {
    let root = File::open("/")?;
    // SAFETY: neither call reads its argument.
    check(unsafe { libc::ioctl(root.as_raw_fd(), FIFREEZE as _, 0) })?;
    say("frozen");

    let mut input = libc::pollfd {
        fd: 0,
        events: libc::POLLIN,
        revents: 0,
    };
    // SAFETY: the pointer is to a live struct.
    let ready = unsafe { libc::poll(&raw mut input, 1, LONGEST_MS) };
    // Fails when somebody else thawed it.
    let thawed = check(unsafe { libc::ioctl(root.as_raw_fd(), FITHAW as _, 0) });
    say(if ready == 1 && thawed.is_ok() {
        "held"
    } else {
        "late"
    });
    Ok(())
}

/// Not `println!`, which panics when nobody listens any more.
fn say(word: &str) {
    let _ = writeln!(io::stdout(), "{word}");
}

pub struct Frozen {
    process: Child,
    says: BufReader<ChildStdout>,
}

/// Returns once the disk is frozen.
pub fn start() -> io::Result<Frozen> {
    let mut process = Command::new("/proc/self/exe")
        .arg("freeze")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()?;
    let says = process.stdout.take().map(BufReader::new);
    let mut frozen = Frozen {
        says: says.ok_or_else(|| io::Error::other("no output"))?,
        process,
    };

    if frozen.hears("frozen") {
        return Ok(frozen);
    }
    frozen.process.wait()?;
    Err(io::Error::other("the disk can't be frozen"))
}

impl Frozen {
    fn hears(&mut self, word: &str) -> bool {
        let mut line = String::new();
        let read = self.says.by_ref().take(16).read_line(&mut line);
        read.is_ok() && line.trim_end() == word
    }

    /// Thaws the disk, and says whether it was frozen all the time.
    pub fn end(mut self) -> bool {
        drop(self.process.stdin.take());
        let held = self.hears("held");
        let _ = self.process.wait();
        held
    }
}
