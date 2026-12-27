//! The account that commands run as and new files belong to.

use std::fs;
use std::io;
use std::path::{Component, Path, PathBuf};

use super::{Code, Failure};

pub struct Account {
    pub name: String,
    pub uid: libc::uid_t,
    pub gid: libc::gid_t,
    pub home: PathBuf,
}

impl Account {
    pub fn load(name: &str) -> io::Result<Self> {
        let passwd = fs::read_to_string("/etc/passwd")?;

        passwd
            .lines()
            .find_map(|line| Self::parse(line, name))
            .ok_or_else(|| io::Error::other(format!("no account {name} in /etc/passwd")))
    }

    fn parse(line: &str, name: &str) -> Option<Self> {
        let fields: Vec<&str> = line.split(':').collect();
        let [found, _, uid, gid, _, home, _] = fields[..] else {
            return None;
        };

        if found != name {
            return None;
        }

        Some(Self {
            name: name.to_owned(),
            uid: uid.parse().ok()?,
            gid: gid.parse().ok()?,
            home: home.into(),
        })
    }

    /// Every group of the account. Read for each command, so one added later counts, as it does at a new login.
    pub fn groups(&self) -> io::Result<Vec<libc::gid_t>> {
        let file = fs::read_to_string("/etc/group")?;
        let extra = file.lines().filter_map(|line| {
            let fields: Vec<&str> = line.split(':').collect();
            let [_, _, gid, members] = fields[..] else {
                return None;
            };
            let is_member = members.split(',').any(|member| member == self.name);
            is_member.then(|| gid.parse().ok()).flatten()
        });

        Ok(std::iter::once(self.gid).chain(extra).collect())
    }

    /// The absolute form of a caller's path, without `.`, `..` or a slash at the end.
    pub fn path(&self, path: &str) -> Result<PathBuf, Failure> {
        if path.is_empty() || path.len() >= libc::PATH_MAX as usize {
            return Err(Failure::new(Code::Invalid, "the path is empty or too long"));
        }

        let mut clean = PathBuf::from("/");
        for part in self.home.join(Path::new(path)).components() {
            match part {
                Component::Normal(name) => clean.push(name),
                Component::ParentDir => {
                    clean.pop();
                }
                _ => {}
            }
        }
        Ok(clean)
    }
}
