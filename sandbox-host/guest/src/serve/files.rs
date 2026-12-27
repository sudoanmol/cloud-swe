//! Files, opened as root so that no mode is in the way, and handed to the account when new.

use std::fs::{self, File, OpenOptions};
use std::io::{ErrorKind, Write};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, fchown, lchown};
use std::path::Path;

use serde_json::{Value, json};

use super::account::Account;
use super::{Code, Failure};

/// Opening a FIFO or a terminal must neither block nor take it over.
const OPEN_FLAGS: libc::c_int = libc::O_NONBLOCK | libc::O_NOCTTY;

pub fn info(path: &Path) -> Result<Value, Failure> {
    let metadata = fs::symlink_metadata(path)?;
    let kind = if metadata.is_dir() {
        "directory"
    } else if metadata.is_symlink() {
        "symlink"
    } else {
        "file"
    };

    Ok(json!({
        "ok": true,
        // Only `/` has no name.
        "name": path.file_name().unwrap_or(path.as_os_str()).to_string_lossy(),
        "path": path.to_string_lossy(),
        "kind": kind,
        "size": metadata.size(),
        "mtimeMs": metadata.mtime() * 1000 + metadata.mtime_nsec() / 1_000_000,
    }))
}

pub fn open(path: &Path, max: u64) -> Result<(File, u64), Failure> {
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(OPEN_FLAGS)
        .open(path)?;
    let length = regular_size(&file)?;

    if length > max {
        return Err(Failure::new(
            Code::TooLarge,
            format!("{length} bytes, over the limit of {max}"),
        ));
    }

    Ok((file, length))
}

pub fn write(path: &Path, body: &[u8], account: &Account) -> Result<(), Failure> {
    if let Some(parent) = path.parent() {
        make_folders(parent, account)?;
    }

    open_empty(path, account)?.write_all(body)?;
    Ok(())
}

/// Never a plain `O_CREAT`: with `fs.protected_regular`, even root may not open someone else's file in `/tmp` with it.
fn open_empty(path: &Path, account: &Account) -> Result<File, Failure> {
    // Again when the file appears or goes away between the two tries.
    for _ in 0..3 {
        let existing = OpenOptions::new()
            .write(true)
            .custom_flags(OPEN_FLAGS)
            .open(path);

        match existing {
            Ok(file) => {
                regular_size(&file)?;
                file.set_len(0)?;
                return Ok(file);
            }
            Err(error) if error.kind() == ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }

        let created = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o644)
            .open(path);

        match created {
            Ok(file) => {
                fchown(&file, Some(account.uid), Some(account.gid))?;
                return Ok(file);
            }
            Err(error) if error.kind() == ErrorKind::AlreadyExists => {}
            Err(error) => return Err(error.into()),
        }
    }

    Err(Failure::new(Code::Invalid, "a symbolic link to nothing"))
}

/// Makes the folder and its missing parents. One that exists keeps its owner.
pub fn make_folders(path: &Path, account: &Account) -> Result<(), Failure> {
    let missing: Vec<&Path> = path
        .ancestors()
        .take_while(|folder| !folder.is_dir())
        .collect();

    for folder in missing.into_iter().rev() {
        match fs::create_dir(folder) {
            Ok(()) => lchown(folder, Some(account.uid), Some(account.gid))?,
            // Another call may have made it just now.
            Err(error) if error.kind() == ErrorKind::AlreadyExists && folder.is_dir() => {}
            Err(error) if error.kind() == ErrorKind::AlreadyExists => {
                return Err(Failure::new(
                    Code::Invalid,
                    "a file is where a folder should be",
                ));
            }
            Err(error) => return Err(error.into()),
        }
    }

    Ok(())
}

fn regular_size(file: &File) -> Result<u64, Failure> {
    let metadata = file.metadata()?;

    if !metadata.is_file() {
        return Err(Failure::new(Code::Invalid, "not a regular file"));
    }

    Ok(metadata.len())
}
