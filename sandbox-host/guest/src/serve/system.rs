//! The VM itself: its clock, its disk and its memory.

use std::fs;
use std::io;
use std::sync::{Mutex, PoisonError};

use serde_json::{Value, json};

use super::{Code, Failure};
use crate::process::check;

const NS_PER_SECOND: i64 = 1_000_000_000;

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

const SWAPPINESS: &str = "/proc/sys/vm/swappiness";

/// Gives up memory that only holds file contents, which can be read from the disk again. Answers the memory in use before
/// and after. The host learns of the freed pages by itself, through the balloon.
pub fn reclaim() -> io::Result<Value> {
    // One at a time: a second one would take the 0 below for the setting to go back to.
    static ALONE: Mutex<()> = Mutex::new(());
    let _alone = ALONE.lock().unwrap_or_else(PoisonError::into_inner);

    let (before, files, _) = memory()?;
    // Some of these files can't be freed. The kernel would make up for them with memory of programs, which it swaps out.
    let swappiness = fs::read(SWAPPINESS)?;
    fs::write(SWAPPINESS, "0")?;
    let freed = fs::write("/sys/fs/cgroup/memory.reclaim", files.to_string());
    fs::write(SWAPPINESS, swappiness)?;
    // Asked for more than there is, the kernel frees what it can and answers EAGAIN.
    match freed {
        Err(error) if error.raw_os_error() != Some(libc::EAGAIN) => return Err(error),
        _ => {}
    }
    let (after, _, swap) = memory()?;

    Ok(json!({
        "ok": true, "before": before.to_string(), "after": after.to_string(),
        "largest": largest(), "swap": swap.to_string(),
    }))
}

/// The three processes that hold the most memory of their own, by name.
fn largest() -> Vec<Value> {
    let mut found: Vec<(u64, String)> = fs::read_dir("/proc")
        .into_iter()
        .flatten()
        .filter_map(|entry| {
            // A process that has ended meanwhile, or one of the kernel's, has no such line.
            let status = fs::read_to_string(entry.ok()?.path().join("status")).ok()?;
            let field = |name| status.lines().find_map(|line| line.strip_prefix(name));
            let kb = field("RssAnon:")?.trim().strip_suffix(" kB")?;

            Some((
                kb.parse::<u64>().ok()? * 1024,
                field("Name:")?.trim().to_owned(),
            ))
        })
        .collect();
    found.sort_unstable_by(|a, b| b.cmp(a));
    found.truncate(3);

    found
        .into_iter()
        .map(|(bytes, name)| json!({ "name": name, "bytes": bytes.to_string() }))
        .collect()
}

/// The bytes of memory in use, how many of them hold files, and how many are swapped out.
pub fn memory() -> io::Result<(u64, u64, u64)> {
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
        read("SwapTotal")?.saturating_sub(read("SwapFree")?),
    ))
}
