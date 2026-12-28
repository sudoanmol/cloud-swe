//! `tunnels-guest`: guest-side HTTPS redirector for cloud sandboxes reached over SSH tunnels.

mod process;
mod up;

use std::process::ExitCode;

const USAGE: &str = "usage: tunnels-guest up | keep";

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let args: Vec<&str> = args.iter().map(String::as_str).collect();

    let result = match args[..] {
        ["up"] => up::up(),
        ["keep"] => up::keep(),
        _ => {
            eprintln!("{USAGE}");
            return ExitCode::from(2);
        }
    };

    if let Err(error) = result {
        eprintln!("tunnels-guest: {error}");
        return ExitCode::FAILURE;
    }

    ExitCode::SUCCESS
}
