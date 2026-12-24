//! The VM itself: its clock and its disk.

use std::fs::{self, File};
use std::io;
use std::os::fd::AsRawFd;

use serde_json::{Value, json};

use super::{Code, Failure, check};

/// `FITRIM` of `linux/fs.h`, which libc doesn't have: `_IOWR('X', 121, struct fstrim_range)`.
const FITRIM: u32 = 0xc018_5879;

const NS_PER_SECOND: i64 = 1_000_000_000;

#[repr(C)]
struct TrimRange {
    start: u64,
    length: u64,
    min_length: u64,
}

pub fn ping() -> io::Result<Value> {
    let boot_id = fs::read_to_string("/proc/sys/kernel/random/boot_id")?;

    Ok(json!({
        "ok": true,
        "version": env!("CARGO_PKG_VERSION"),
        "bootId": boot_id.trim(),
        "realtimeNs": read_clock(libc::CLOCK_REALTIME)?,
        "monotonicNs": read_clock(libc::CLOCK_MONOTONIC)?,
    }))
}

fn read_clock(clock: libc::clockid_t) -> io::Result<String> {
    let mut time = libc::timespec {
        tv_sec: 0,
        tv_nsec: 0,
    };
    // SAFETY: the pointer is to a live struct.
    check(unsafe { libc::clock_gettime(clock, &raw mut time) })?;
    Ok((time.tv_sec * NS_PER_SECOND + time.tv_nsec).to_string())
}

pub fn set_clock(ns: &str) -> Result<(), Failure> {
    let ns = ns
        .parse::<i64>()
        .ok()
        .filter(|ns| *ns >= 0)
        .ok_or_else(|| Failure::new(Code::Invalid, "ns isn't a time in nanoseconds"))?;
    let time = libc::timespec {
        tv_sec: ns / NS_PER_SECOND,
        tv_nsec: ns % NS_PER_SECOND,
    };
    // SAFETY: the pointer is to a live struct.
    check(unsafe { libc::clock_settime(libc::CLOCK_REALTIME, &raw const time) })?;
    Ok(())
}

pub fn sync() {
    // SAFETY: takes nothing and can't fail.
    unsafe { libc::sync() };
}

/// Tells the disk which blocks of `/` are free, and answers how many bytes that was.
pub fn trim() -> io::Result<u64> {
    let root = File::open("/")?;
    let mut range = TrimRange {
        start: 0,
        length: u64::MAX,
        min_length: 0,
    };
    // SAFETY: the kernel reads and writes one `fstrim_range`, which `TrimRange` matches.
    check(unsafe { libc::ioctl(root.as_raw_fd(), FITRIM as _, &raw mut range) })?;
    Ok(range.length)
}

/// Gives up memory that only holds file contents, which can be read from the disk again. Answers the memory in use before
/// and after. The host learns of the freed pages by itself, through the balloon.
pub fn reclaim() -> io::Result<Value> {
    let (before, files) = memory()?;
    // Asked for more than there is, the kernel frees what it can and answers EAGAIN.
    match fs::write("/sys/fs/cgroup/memory.reclaim", files.to_string()) {
        Err(error) if error.raw_os_error() != Some(libc::EAGAIN) => return Err(error),
        _ => {}
    }
    let (after, _) = memory()?;

    Ok(json!({ "ok": true, "before": before.to_string(), "after": after.to_string() }))
}

/// The bytes of memory in use, and how many of them hold files.
fn memory() -> io::Result<(u64, u64)> {
    let text = fs::read_to_string("/proc/meminfo")?;
    let read = |name: &str| {
        text.lines()
            .find_map(|line| line.strip_prefix(name)?.strip_prefix(':'))
            .and_then(|value| value.trim().strip_suffix(" kB")?.parse::<u64>().ok())
            .map(|kb| kb * 1024)
            .ok_or_else(|| io::Error::other("/proc/meminfo has another form"))
    };
    let files = read("Cached")? + read("Buffers")? + read("SReclaimable")?;

    Ok((
        read("MemTotal")? - read("MemFree")?,
        files.saturating_sub(read("Shmem")?),
    ))
}
