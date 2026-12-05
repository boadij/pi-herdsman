// Synthetic App and direct client; the test process owns the listening socket.
use std::{
    env, io,
    os::unix::net::UnixStream,
    process::{Command, ExitCode},
};

fn run() -> Option<()> {
    let args: Vec<_> = env::args_os().skip(1).collect();
    match args.as_slice() {
        [mode, client, endpoint] if mode == "app" => Command::new(client)
            .arg("client")
            .arg(endpoint)
            .status()
            .ok()?
            .success()
            .then_some(()),
        [mode, endpoint] if mode == "client" => {
            let stream = UnixStream::connect(endpoint).ok()?;
            let _alias = stream.try_clone().ok()?;
            println!("ready");
            io::copy(&mut io::stdin().lock(), &mut io::sink()).ok()?;
            Some(())
        }
        _ => None,
    }
}

fn main() -> ExitCode {
    if run().is_some() {
        ExitCode::SUCCESS
    } else {
        ExitCode::FAILURE
    }
}
