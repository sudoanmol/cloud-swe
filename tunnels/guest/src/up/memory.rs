//! Swap, so that a burst of memory slows a sandbox down instead of ending a program. Boat's machines have 2 GB of it, which
//! nothing in `user.slice` may use, where the agent's programs are.

use std::fs::{self, File};
use std::io;
use std::os::fd::AsRawFd;
use std::os::unix::fs::OpenOptionsExt;
use std::process::Command;
use std::thread::{self, sleep};
use std::time::Duration;

use crate::process::check;

const EXTRA: &str = "/var/cache/cswe-swap";
const EXTRA_BYTES: libc::off_t = 2 << 30;
const LITTLE_LEFT_KB: u64 = 1536 * 1024;

/// Written directly it counts at once, until systemd reads its settings again. So systemd gets it too, twice: just after a
/// start it may still be reading them.
pub fn allow_swap() {
    if let Err(error) = fs::write("/sys/fs/cgroup/user.slice/memory.swap.max", "max") {
        eprintln!("tunnels-guest: swap: {error}");
    }
    thread::spawn(|| {
        for pause in [0, 15] {
            sleep(Duration::from_secs(pause));
            run(
                "systemctl",
                &["set-property", "user.slice", "MemorySwapMax=infinity"],
            );
        }
    });
}

/// Boat writes every swap file anew at each start, so one that was always there would keep the disk busy for seconds. This
/// one comes once a quarter of Boat's is used, and lies where nothing stays after a stop.
pub fn add_swap_when_needed() {
    while free_swap_kb().is_none_or(|free| free > LITTLE_LEFT_KB) {
        sleep(Duration::from_millis(500));
    }
    if let Err(error) = make_swap_file() {
        eprintln!("tunnels-guest: more swap: {error}");
        return;
    }
    run("mkswap", &[EXTRA]);
    run("swapon", &[EXTRA]);
}

/// None without any swap: then there is no file of Boat's to run out.
fn free_swap_kb() -> Option<u64> {
    let info = fs::read_to_string("/proc/meminfo").ok()?;
    let field = |name| {
        let line = info.lines().find_map(|line| line.strip_prefix(name))?;
        line.trim().strip_suffix(" kB")?.trim().parse::<u64>().ok()
    };
    (field("SwapTotal:")? > 0).then(|| field("SwapFree:"))?
}

fn make_swap_file() -> io::Result<()> {
    let _ = fs::remove_file(EXTRA);
    let file = File::options()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(EXTRA)?;
    // SAFETY: a plain system call on an open file.
    check(unsafe { libc::fallocate(file.as_raw_fd(), 0, 0, EXTRA_BYTES) }).map(drop)
}

fn run(program: &str, args: &[&str]) {
    match Command::new(program).args(args).output() {
        Ok(output) if output.status.success() => {}
        Ok(output) => eprintln!("tunnels-guest: {program}: {}", output.status),
        Err(error) => eprintln!("tunnels-guest: {program}: {error}"),
    }
}
