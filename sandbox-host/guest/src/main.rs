//! `cswe-exec`: the program inside a sandbox. Each subcommand is a module of its own.

mod process;
mod serve;
mod supervise;
mod up;

use std::process::ExitCode;

const USAGE: &str =
    "usage: cswe-exec serve [--unix <path>] | freeze | supervise <intent> | up | keep";

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let args: Vec<&str> = args.iter().map(String::as_str).collect();

    let result = match args[..] {
        ["serve"] => serve::run(None),
        ["serve", "--unix", path] => serve::run(Some(path)),
        ["freeze"] => serve::freeze::hold(),
        ["supervise", intent] => supervise::run(intent),
        ["up"] => up::up(),
        ["keep"] => up::keep(),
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
