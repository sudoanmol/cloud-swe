//! `tunnels-guest up` and `keep`: what a cloud sandbox needs so secret-bearing HTTPS traffic goes back through the SSH
//! tunnel without placing any secret inside the sandbox.
//!
//! - **`up`** runs as root, over the tunnel, each time there is a new one or its hosts change. It starts `keep` when it isn't
//!   running, connects to it and prints the line `ready`. Then it reads one line of JSON:
//!   `{"port": 61100, "hosts": ["api.example.com"]}`. It passes that on, and ends with 0 once the sandbox goes by it. `keep`
//!   takes one connection after the other, so the lines arrive in the order of the tunnels, however slow an `up` is.
//! - **`keep`** runs until the machine stops. The agent's commands only come through `serve`'s socket, which isn't there
//!   before connections are turned.
//!
//! systemd starts neither: it is busy for seconds after a machine's start.

mod firewall;
mod hello;
mod memory;
mod redirect;

use std::ffi::CString;
use std::fs::{self, File};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::{UnixListener, UnixStream};
use std::os::unix::process::CommandExt;
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::thread::{self, sleep};
use std::time::{Duration, Instant};

use serde::Deserialize;

use crate::process::check;
use redirect::Routes;

const FOLDER: &str = "/run/cswe";
/// Takes `up`'s line. Only root may open it.
const CONTROL: &str = "/run/cswe/control";
/// `serve`'s socket. The account that the tunnel logs in as may open it.
const HELPER: &str = "/run/cswe/exec";
const MAX_LINE: u64 = 1024 * 1024;

/// This program, whatever is at its path by now, and what a list of processes calls it.
const ITSELF: &str = "/proc/self/exe";
const NAME: &str = "tunnels-guest";
/// The guest file/command server installed beside this binary (from sudoanmol/sandbox-host).
const EXEC: &str = "/usr/local/bin/sandbox-exec";

/// The agent's programs are below `user.slice`, as is everyone who logs in: what the machine allows there, such as swap,
/// counts for them. `keep` itself is elsewhere, and not in the login that started it.
const OURS: &str = "/sys/fs/cgroup/system.slice/cswe-keep";
const AGENTS: &str = "/sys/fs/cgroup/user.slice/cswe";

#[derive(Deserialize)]
struct Tunnel {
    port: u16,
    hosts: Vec<String>,
}

pub fn up() -> io::Result<()> {
    let until = Instant::now() + Duration::from_secs(15);
    let mut keeper: Option<Child> = None;
    let mut control = loop {
        let error = match UnixStream::connect(CONTROL) {
            Ok(control) => break control,
            Err(error) => error,
        };
        match &mut keeper {
            _ if Instant::now() > until => return Err(error),
            None => keeper = Some(start_keeper()?),
            Some(keeper) => {
                // One that finds another already there ends well.
                if keeper.try_wait()?.is_some_and(|end| !end.success()) {
                    return Err(io::Error::other(format!("see {FOLDER}/log")));
                }
                sleep(Duration::from_millis(5));
            }
        }
    };

    // On a line of its own, whatever the login's shell printed before.
    let mut out = io::stdout().lock();
    out.write_all(b"\nready\n")?;
    out.flush()?;
    let mut line = Vec::new();
    io::stdin()
        .lock()
        .take(MAX_LINE)
        .read_until(b'\n', &mut line)?;

    // Its tunnel broke, and the next one's is waiting behind it.
    if !line.ends_with(b"\n") {
        return Err(io::Error::other("no line came"));
    }

    // One before it may take its time.
    control.set_read_timeout(Some(Duration::from_secs(15)))?;
    control.write_all(&line)?;
    let mut answer = String::new();
    BufReader::new(control).read_line(&mut answer)?;

    if answer != "ok\n" {
        return Err(io::Error::other("the line was refused"));
    }
    Ok(())
}

fn start_keeper() -> io::Result<Child> {
    fs::create_dir_all(FOLDER)?;
    let log = File::options()
        .create(true)
        .append(true)
        .open(format!("{FOLDER}/log"))?;
    let mut keeper = Command::new(ITSELF);
    keeper
        .arg0(NAME)
        .arg("keep")
        .current_dir("/")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(log);
    // SAFETY: one system call, so that it doesn't end with the login that started it.
    unsafe { keeper.pre_exec(|| check(libc::setsid()).map(drop)) };
    keeper.spawn()
}

pub fn keep() -> io::Result<()> {
    // Two calls of `up` at once start two. The lock is let go when the process ends, however it does.
    let lock = File::create(format!("{FOLDER}/lock"))?;
    if lock.try_lock().is_err() {
        return Ok(());
    }

    join_group(OURS)?;
    fs::write("/proc/self/oom_score_adj", "-1000")?;
    memory::allow_swap();

    let routes = Arc::new(Routes::default());
    redirect::listen(&routes)?;
    more_files();
    // Start the helper alongside firewall setup; CONTROL is only bound once both are ready.
    thread::spawn(serve_forever);
    firewall::turn_on()?;
    wait_for_helper()?;

    let _ = fs::remove_file(CONTROL);
    let control = UnixListener::bind(CONTROL)?;
    fs::set_permissions(CONTROL, fs::Permissions::from_mode(0o600))?;
    thread::spawn(memory::add_swap_when_needed);

    for stream in control.incoming() {
        if let Err(error) = stream.and_then(|stream| take_line(&stream, &routes)) {
            eprintln!("tunnels-guest: control: {error}");
            sleep(Duration::from_millis(50));
        }
    }
    Ok(())
}

fn take_line(mut stream: &UnixStream, routes: &Routes) -> io::Result<()> {
    stream.set_read_timeout(Some(Duration::from_secs(5)))?;
    let mut line = Vec::new();
    BufReader::new(stream.take(MAX_LINE)).read_until(b'\n', &mut line)?;
    // One whose tunnel broke first has nothing to pass on.
    if line.is_empty() {
        return Ok(());
    }
    let Tunnel { port, hosts } = serde_json::from_slice(&line)?;
    routes.set(port, hosts);
    // It may have ended a moment ago, and whoever asks calls it next.
    wait_for_helper()?;
    stream.write_all(b"ok\n")
}

/// A login may have 1,024 files open, and each connection takes three here. This is as many as in one of our own VMs, for
/// the agent's programs too.
fn more_files() {
    let most = libc::rlimit {
        rlim_cur: 1 << 20,
        rlim_max: 1 << 20,
    };
    // SAFETY: a plain system call on a struct that outlives it.
    if let Err(error) = check(unsafe { libc::setrlimit(libc::RLIMIT_NOFILE, &raw const most) }) {
        eprintln!("tunnels-guest: files: {error}");
    }
}

/// Everything this process starts from now on, and itself, is in this control group.
fn join_group(path: &str) -> io::Result<()> {
    fs::create_dir_all(path)?;
    fs::write(Path::new(path).join("cgroup.procs"), "0")
}

/// The helper, again whenever it ends. It ends with this process: when nobody answers a call, the app server runs `up`
/// again, and only that brings the redirector back.
fn serve_forever() {
    loop {
        if let Err(error) = serve_once() {
            eprintln!("tunnels-guest: serve: {error}");
        }
        sleep(Duration::from_millis(100));
    }
}

fn serve_once() -> io::Result<()> {
    let _ = fs::remove_file(HELPER);
    let mut helper = Command::new(EXEC);
    helper
        .arg0("sandbox-exec")
        .args(["serve", "--unix", HELPER]);
    fs::create_dir_all(AGENTS)?;
    let group = CString::new(format!("{AGENTS}/cgroup.procs"))?;
    // SAFETY: only system calls, on a path that outlives them.
    unsafe {
        helper.pre_exec(move || {
            check(libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL))?;
            let procs = check(libc::open(group.as_ptr(), libc::O_WRONLY | libc::O_CLOEXEC))?;
            if libc::write(procs, c"0".as_ptr().cast(), 1) != 1 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        })
    };
    helper.spawn()?.wait()?;
    Ok(())
}

fn wait_for_helper() -> io::Result<()> {
    let until = Instant::now() + Duration::from_secs(10);
    while UnixStream::connect(HELPER).is_err() {
        if Instant::now() > until {
            return Err(io::Error::other("the helper doesn't start"));
        }
        sleep(Duration::from_millis(5));
    }
    Ok(())
}
