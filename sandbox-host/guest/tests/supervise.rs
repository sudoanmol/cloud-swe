//! What `server/test/commands/supervisor.test.ts` can't set up: a full disk. Needs the small one that `test.sh` mounts.

use std::fs;
use std::process::Command;

use serde_json::{Value, json};

#[test]
fn a_full_disk_costs_the_log_and_not_the_final_report() {
    let intent = json!({
        "identity": "full",
        "command": "printf kept; sleep 0.5; cat /dev/zero > /small/fill; exit 3",
        "cwd": "/",
        "prefix": "/small/full",
    });
    let ended = Command::new(env!("CARGO_BIN_EXE_cswe-exec"))
        .args(["supervise", &intent.to_string()])
        .status()
        .unwrap();
    let report: Value = serde_json::from_slice(&fs::read("/small/full.json").unwrap()).unwrap();
    fs::remove_file("/small/fill").unwrap();

    assert!(ended.success());
    assert_eq!(report["kind"], "exited", "{report}");
    assert_eq!(report["exitCode"], 3);
    assert!(report["output"].as_str().unwrap().starts_with("kept"));
    assert!(!fs::exists("/small/full.log").unwrap());
}
