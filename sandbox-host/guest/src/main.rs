//! `cswe-exec`: the program inside a sandbox's VM. Each subcommand is a module of its own.

mod serve;

use std::process::ExitCode;

const USAGE: &str = "usage: cswe-exec serve [--unix <path>] | freeze";

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let args: Vec<&str> = args.iter().map(String::as_str).collect();

    let result = match args[..] {
        ["serve"] => serve::run(None),
        ["serve", "--unix", path] => serve::run(Some(path)),
        ["freeze"] => serve::freeze::hold(),
        _ => {
            eprintln!("{USAGE}");
            return ExitCode::from(2);
        }
    };

    if let Err(error) = result {
        eprintln!("cswe-exec: {error}");
        return ExitCode::FAILURE;
    }

    ExitCode::SUCCESS
}
