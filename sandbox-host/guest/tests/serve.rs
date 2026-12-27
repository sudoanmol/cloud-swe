//! The protocol, through a Unix socket, against the real program. Needs root and the account `user`: see `test.sh`.

use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{Shutdown, TcpListener};
use std::os::unix::fs::{MetadataExt, PermissionsExt, chown};
use std::os::unix::net::UnixStream;
use std::os::unix::process::CommandExt;
use std::path::Path;
use std::process::{Child, Command};
use std::sync::atomic::{AtomicU32, Ordering};
use std::thread::sleep;
use std::time::{Duration, Instant};

use serde_json::{Value, json};

const LEAKED_FD: i32 = 77;

struct Helper {
    process: Child,
    dir: String,
}

impl Helper {
    /// A helper and an empty folder of its own, which `user` owns.
    fn start() -> Self {
        static NEXT: AtomicU32 = AtomicU32::new(0);
        let id = NEXT.fetch_add(1, Ordering::Relaxed);
        let dir = format!("/home/user/test-{}-{id}", std::process::id());
        fs::create_dir(&dir).unwrap();
        chown(&dir, Some(user_id()), Some(user_id())).unwrap();

        let mut command = Command::new(env!("CARGO_BIN_EXE_cswe-exec"));
        command.args(["serve", "--unix", &format!("{dir}/socket")]);
        // What a command must not inherit: an open file, and the helper's own out-of-memory score.
        unsafe {
            command.pre_exec(|| {
                libc::dup2(2, LEAKED_FD);
                fs::write("/proc/self/oom_score_adj", "500")
            })
        };
        let helper = Self {
            process: command.spawn().unwrap(),
            dir,
        };
        wait_for("the socket", || {
            UnixStream::connect(helper.path("socket")).is_ok()
        });
        helper
    }

    fn path(&self, name: &str) -> String {
        format!("{}/{name}", self.dir)
    }

    fn connect(&self, request: &Value) -> BufReader<UnixStream> {
        let mut stream = UnixStream::connect(self.path("socket")).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(20)))
            .unwrap();
        stream.write_all(format!("{request}\n").as_bytes()).unwrap();
        BufReader::new(stream)
    }

    /// The answer's first line and the bytes after it.
    fn call_with(&self, request: &Value, body: &[u8]) -> (Value, Vec<u8>) {
        let mut stream = self.connect(request);
        // The helper may refuse before it has read everything.
        let _ = stream.get_mut().write_all(body);
        let answer = read_line(&mut stream);
        let mut rest = Vec::new();
        stream.read_to_end(&mut rest).unwrap();
        (answer, rest)
    }

    fn call(&self, request: Value) -> Value {
        self.call_with(&request, b"").0
    }

    fn error(&self, request: Value) -> String {
        error_of(&self.call(request))
    }

    fn write(&self, path: &str, body: &[u8]) -> Value {
        let request = json!({ "op": "write", "path": path, "length": body.len() });
        self.call_with(&request, body).0
    }

    fn exec(&self, command: &str) -> Value {
        self.call(json!({ "op": "exec", "command": command, "timeoutMs": 15_000 }))
    }
}

impl Drop for Helper {
    fn drop(&mut self) {
        let _ = self.process.kill();
        let _ = self.process.wait();
        let _ = fs::remove_dir_all(&self.dir);
    }
}

fn read_line(stream: &mut impl BufRead) -> Value {
    let mut line = String::new();
    stream.read_line(&mut line).unwrap();
    serde_json::from_str(&line).unwrap_or_else(|_| panic!("not an answer: {line:?}"))
}

fn error_of(answer: &Value) -> String {
    assert_eq!(answer["ok"], false, "{answer}");
    answer["error"].as_str().unwrap().to_owned()
}

fn wait_for(what: &str, mut done: impl FnMut() -> bool) {
    let start = Instant::now();
    while !done() {
        assert!(start.elapsed() < Duration::from_secs(10), "no {what}");
        sleep(Duration::from_millis(10));
    }
}

fn user_id() -> u32 {
    fs::metadata("/home/user").unwrap().uid()
}

/// Owner and mode.
fn access(path: &str) -> (u32, u32) {
    let metadata = fs::metadata(path).unwrap();
    (metadata.uid(), metadata.mode() & 0o7777)
}

fn make_fifo(path: &str) {
    assert!(Command::new("mkfifo").arg(path).status().unwrap().success());
}

/// Whether a process that isn't a zombie has this text in its command line.
fn is_running(text: &str) -> bool {
    fs::read_dir("/proc").unwrap().flatten().any(|entry| {
        let command = fs::read(entry.path().join("cmdline")).unwrap_or_default();
        String::from_utf8_lossy(&command).contains(text)
    })
}

#[test]
fn info_describes_a_path_without_following_it() {
    let helper = Helper::start();
    fs::write(helper.path("file"), "12345").unwrap();
    std::os::unix::fs::symlink("/missing", helper.path("link")).unwrap();
    let mtime = fs::metadata(helper.path("file"))
        .unwrap()
        .modified()
        .unwrap()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap();

    // The caller's schema refuses any other field.
    assert_eq!(
        helper.call(json!({ "op": "info", "path": helper.path("x/../file") })),
        json!({
            "ok": true,
            "name": "file",
            "path": helper.path("file"),
            "kind": "file",
            "size": 5,
            "mtimeMs": mtime.as_millis() as u64,
        })
    );
    let link = helper.call(json!({ "op": "info", "path": helper.path("link/") }));
    assert_eq!(link["kind"], "symlink");
    let home = helper.call(json!({ "op": "info", "path": "." }));
    assert_eq!(
        (&home["path"], &home["name"], &home["kind"]),
        (&json!("/home/user"), &json!("user"), &json!("directory"))
    );
    for missing in ["missing", "file/below"] {
        let path = helper.path(missing);
        assert_eq!(
            helper.error(json!({ "op": "info", "path": path })),
            "not_found"
        );
    }
    for bad in ["", "nul\0byte", &"a/".repeat(100_000)] {
        assert_eq!(
            helper.error(json!({ "op": "info", "path": bad })),
            "invalid"
        );
    }
}

#[test]
fn bytes_survive_a_write_and_a_read() {
    let helper = Helper::start();
    let path = helper.path("bytes");
    let body: Vec<u8> = (0..300_000_u32).map(|n| (n % 256) as u8).collect();

    assert_eq!(helper.write(&path, &body), json!({ "ok": true }));
    let request = json!({ "op": "read", "path": path, "max": body.len() });
    let (answer, read) = helper.call_with(&request, b"");
    assert_eq!(answer, json!({ "ok": true, "length": body.len() }));
    assert!(read == body);

    let read = |path: &str, max| helper.error(json!({ "op": "read", "path": path, "max": max }));
    assert_eq!(read(&path, body.len() - 1), "too_large");
    assert_eq!(read(&helper.path("missing"), 1), "not_found");
    assert_eq!(read(&helper.dir, 1_000_000), "invalid");
    // Opened without care, this one waits for a writer forever.
    make_fifo(&helper.path("fifo"));
    assert_eq!(read(&helper.path("fifo"), 1), "invalid");
}

#[test]
fn writing_an_existing_file_keeps_what_it_is() {
    let helper = Helper::start();
    let path = helper.path("script");
    fs::write(&path, "a longer text than the new one").unwrap();
    fs::set_permissions(&path, fs::Permissions::from_mode(0o750)).unwrap();
    chown(&path, Some(1234), Some(1234)).unwrap();
    fs::hard_link(&path, helper.path("other-name")).unwrap();

    assert_eq!(helper.write(&path, b"new")["ok"], true);
    assert_eq!(
        fs::read_to_string(helper.path("other-name")).unwrap(),
        "new"
    );
    assert_eq!(access(&path), (1234, 0o750));

    // In a sticky folder, `fs.protected_regular` refuses O_CREAT on someone else's file. The kernel of the machine that
    // runs this may have it off.
    let shared = format!("/tmp/shared-{}", std::process::id());
    fs::write(&shared, "old").unwrap();
    chown(&shared, Some(1234), Some(1234)).unwrap();
    let answer = helper.write(&shared, b"new");
    let (text, (owner, _)) = (fs::read_to_string(&shared).unwrap(), access(&shared));
    fs::remove_file(&shared).unwrap();
    assert_eq!(answer["ok"], true);
    assert_eq!((text.as_str(), owner), ("new", 1234));
}

#[test]
fn new_files_and_folders_belong_to_the_user() {
    let helper = Helper::start();
    fs::create_dir(helper.path("roots")).unwrap();

    assert_eq!(
        helper.write(&helper.path("roots/a/b/file"), b"")["ok"],
        true
    );
    let made = json!({ "op": "mkdir", "path": helper.path("roots/c/d") });
    assert_eq!(helper.call(made.clone())["ok"], true);
    assert_eq!(helper.call(made)["ok"], true, "an existing folder is fine");

    for folder in ["roots/a", "roots/a/b", "roots/c", "roots/c/d"] {
        assert_eq!(access(&helper.path(folder)), (user_id(), 0o755), "{folder}");
    }
    assert_eq!(access(&helper.path("roots/a/b/file")), (user_id(), 0o644));
    assert_eq!(access(&helper.path("roots")).0, 0, "not taken from root");

    make_fifo(&helper.path("fifo"));
    std::os::unix::fs::symlink("/missing", helper.path("link")).unwrap();
    let file = helper.path("roots/a/b/file");
    for path in [
        &helper.dir,
        "/",
        &helper.path("fifo"),
        &helper.path("link"),
        &format!("{file}/below"),
    ] {
        assert_eq!(error_of(&helper.write(path, b"x")), "invalid", "{path}");
    }
    assert_eq!(
        helper.error(json!({ "op": "mkdir", "path": file })),
        "invalid"
    );
}

#[test]
fn an_upload_that_fails_changes_nothing() {
    let helper = Helper::start();
    let path = helper.path("file");
    fs::write(&path, "old").unwrap();

    let mut cut = helper.connect(&json!({ "op": "write", "path": path, "length": 10 }));
    cut.get_mut().write_all(b"half").unwrap();
    cut.get_mut().shutdown(Shutdown::Write).unwrap();
    assert_eq!(error_of(&read_line(&mut cut)), "invalid");

    // The caller is still sending when it is refused, and must get the answer.
    let body = vec![0; 3_000_000];
    let request = json!({ "op": "write", "path": path, "length": body.len(), "max": 100 });
    assert_eq!(error_of(&helper.call_with(&request, &body).0), "too_large");
    let request = json!({ "op": "write", "path": path, "length": 64 * 1024 * 1024 + 1 });
    assert_eq!(helper.error(request), "too_large");

    assert_eq!(fs::read_to_string(&path).unwrap(), "old");
}

#[test]
fn a_full_disk_has_its_own_error() {
    let helper = Helper::start();
    let answer = helper.write("/small/file", &[1; 100_000]);
    assert_eq!(error_of(&answer), "no_space");
    fs::remove_file("/small/file").unwrap();
}

#[test]
fn a_started_command_reports_its_end() {
    let helper = Helper::start();
    let mut stream = helper.connect(&json!({ "op": "start", "command": "sleep 0.3; exit 3" }));
    let sent = Instant::now();
    let answer = read_line(&mut stream);

    assert!(sent.elapsed() < Duration::from_millis(250), "at once");
    let pid = answer["pid"].as_u64().unwrap();
    assert_eq!(answer, json!({ "ok": true, "pid": pid }));
    assert_eq!(
        read_line(&mut stream),
        json!({ "ended": true, "exitCode": 3 })
    );
}

#[test]
fn a_started_command_outlives_its_caller() {
    let helper = Helper::start();
    let log = helper.path("log");
    let command = format!("echo began >> {log}; sleep 0.3; echo ended >> {log}");
    let mut stream = helper.connect(&json!({ "op": "start", "command": command }));
    let pid = read_line(&mut stream)["pid"].as_u64().unwrap();
    drop(stream);

    // Gone from the process table too: not a zombie.
    wait_for("end", || !Path::new(&format!("/proc/{pid}")).exists());
    assert_eq!(fs::read_to_string(&log).unwrap(), "began\nended\n");
}

#[test]
fn a_command_runs_as_the_user_with_nothing_of_the_helper() {
    let helper = Helper::start();
    let stdout = |command: &str| helper.exec(command)["stdout"].as_str().unwrap().to_owned();

    assert_eq!(
        stdout("id -un; id -Gn; pwd"),
        "user\nuser extra\n/home/user\n"
    );
    assert_eq!(
        stdout("echo $HOME $USER $LOGNAME $SHELL $LANG; shopt -q login_shell && echo login"),
        "/home/user user user /bin/bash C.UTF-8\nlogin\n"
    );
    assert_eq!(stdout("cat /proc/self/oom_score_adj"), "0\n");
    // It leads its session.
    assert_eq!(
        stdout("[ $(cut -d' ' -f6 /proc/$$/stat) = $$ ] && echo leads"),
        "leads\n"
    );
    // Only the classic 31: a container's own runtime may ignore some of the real-time ones.
    for mask in stdout("grep -E 'Sig(Blk|Ign)' /proc/self/status | cut -f2").lines() {
        let mask = u64::from_str_radix(mask, 16).unwrap();
        assert_eq!(mask & 0x7fff_ffff, 0, "{mask:x}");
    }
    // The last one is the folder that `ls` reads.
    assert_eq!(stdout("exec ls /proc/self/fd"), "0\n1\n2\n3\n");
}

#[test]
fn node_gets_a_larger_heap_unless_something_else_is_set() {
    let helper = Helper::start();
    let log = helper.path("log");
    let show = || {
        let _ = fs::remove_file(&log);
        let exec = helper.exec("printenv NODE_OPTIONS");
        let started = format!("printenv NODE_OPTIONS > {log}");
        let mut stream = helper.connect(&json!({ "op": "start", "command": started }));
        read_line(&mut stream);
        assert_eq!(read_line(&mut stream)["exitCode"], 0);
        (
            exec["stdout"].as_str().unwrap().to_owned(),
            fs::read_to_string(&log).unwrap(),
        )
    };
    let both = |value: &str| (format!("{value}\n"), format!("{value}\n"));

    assert_eq!(show(), both("--max-old-space-size=4096"));

    // Every command's shell reads this file. No other test looks at the variable.
    let profile = "/etc/profile.d/own-node-options.sh";
    fs::write(profile, "export NODE_OPTIONS=--profile\n").unwrap();
    let shown = show();
    fs::remove_file(profile).unwrap();
    assert_eq!(shown, both("--profile"));
}

#[test]
fn exec_answers_with_exit_code_and_stdout() {
    let helper = Helper::start();

    assert_eq!(
        helper.exec("echo out; echo err >&2; exit 7"),
        json!({ "ok": true, "exitCode": 7, "stdout": "out\n", "truncated": false, "timedOut": false })
    );
    assert_eq!(helper.exec("kill -TERM $$")["exitCode"], 143);
    assert_eq!(helper.exec("printf 'a\\377b'")["stdout"], "a\u{fffd}b");

    let limit = 4 * 1024 * 1024;
    let full = helper.exec(&format!("head -c {limit} /dev/zero"));
    assert_eq!(full["truncated"], false);
    // Bytes that aren't text, one more than the limit, and a command that goes on after it.
    let over = helper.exec(&format!(
        "head -c {} /dev/zero | tr '\\0' '\\377'; exit 5",
        limit + 1
    ));
    assert_eq!(over["truncated"], true);
    assert_eq!(over["exitCode"], 5);
    assert_eq!(over["stdout"].as_str().unwrap().chars().count(), limit);

    // One argument of a program can't be this long, so bash never starts.
    let long = json!({ "op": "start", "command": format!(": {}", "x".repeat(200_000)) });
    assert_eq!(helper.error(long), "failed");
}

#[test]
fn exec_doesnt_wait_for_what_a_command_leaves_behind() {
    let helper = Helper::start();
    let sent = Instant::now();
    let answer = helper.exec("sleep 5 & echo done");

    assert_eq!(
        (&answer["stdout"], &answer["exitCode"]),
        (&json!("done\n"), &json!(0))
    );
    assert!(sent.elapsed() < Duration::from_secs(3));
}

#[test]
fn exec_kills_everything_at_its_timeout() {
    let helper = Helper::start();
    // Unlikely numbers, to find the processes by. The endless output must not hide the timeout.
    let command = "echo first; sleep 98761 & (sleep 98762; true) & yes";
    let request = json!({ "op": "exec", "command": command, "timeoutMs": 500 });
    let sent = Instant::now();
    let answer = helper.call(request);

    assert!(sent.elapsed() < Duration::from_secs(5));
    assert_eq!(
        (&answer["exitCode"], &answer["timedOut"]),
        (&json!(124), &json!(true))
    );
    assert!(answer["stdout"].as_str().unwrap().starts_with("first\n"));
    wait_for("end of the grandchildren", || !is_running("sleep\x009876"));
}

#[test]
fn a_port_passes_bytes_and_half_closes() {
    let helper = Helper::start();

    for address in ["127.0.0.1:0", "[::1]:0"] {
        let Ok(listener) = TcpListener::bind(address) else {
            assert!(address.starts_with('['), "no {address}");
            continue;
        };
        let port = listener.local_addr().unwrap().port();
        // Answers only once the caller has finished sending.
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut body = Vec::new();
            stream.read_to_end(&mut body).unwrap();
            body.reverse();
            stream.write_all(&body).unwrap();
        });

        let body: Vec<u8> = (0..500_000_u32).map(|n| (n % 251) as u8).collect();
        let mut stream = helper.connect(&json!({ "op": "port", "port": port }));
        stream.get_mut().write_all(&body).unwrap();
        stream.get_mut().shutdown(Shutdown::Write).unwrap();
        assert_eq!(read_line(&mut stream), json!({ "ok": true }));
        let mut echo = Vec::new();
        stream.read_to_end(&mut echo).unwrap();
        echo.reverse();
        assert!(echo == body);
        server.join().unwrap();

        // Nobody listens there any more. Not at once: a program that another test is just starting holds a copy of the
        // listener until its exec.
        wait_for("refusal", || {
            helper.call(json!({ "op": "port", "port": port }))["error"] == "not_found"
        });
    }
}

#[test]
fn a_bad_request_gets_an_answer_and_harms_nobody() {
    let helper = Helper::start();
    let send = |line: &[u8]| {
        let mut stream = UnixStream::connect(helper.path("socket")).unwrap();
        let _ = stream.write_all(line);
        read_line(&mut BufReader::new(stream))
    };

    for line in [
        "nonsense\n",
        "{\"op\":\"fly\"}\n",
        "{\"op\":\"read\",\"path\":\"/etc/passwd\"}\n",
        "{\"op\":\"port\",\"port\":65536}\n",
        "{\"op\":\"clock\",\"ns\":\"-1\"}\n",
    ] {
        assert_eq!(error_of(&send(line.as_bytes())), "invalid", "{line}");
    }
    let answer = send(b"{\"op\":\"exec\",\"command\":\"x\",\"timeoutMs\":\"secret\"}\n");
    assert!(!answer.to_string().contains("secret"), "{answer}");
    assert_eq!(error_of(&send(&vec![b'x'; 3_000_000])), "too_large");

    for op in ["sync", "usage"] {
        let answer = helper.call(json!({ "op": op }));
        let bytes = answer["use"].as_str().unwrap().parse::<u64>().unwrap();
        assert!(bytes > 1_000_000, "{answer}");
    }
}
