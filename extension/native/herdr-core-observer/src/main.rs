mod activation;
#[cfg(target_os = "macos")]
mod darwin;
#[cfg(target_os = "linux")]
mod linux;

#[cfg(target_os = "macos")]
use darwin as platform;
#[cfg(target_os = "linux")]
use linux as platform;

use std::env;
use std::ffi::{OsStr, OsString};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::mem::{offset_of, size_of};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::net::UnixStream;
use std::os::unix::process::CommandExt;
use std::path::Path;
use std::process::{Command, ExitCode};

const MAX_ARGS_BYTES: usize = 1024 * 1024;
const MAX_ARGC: usize = 4096;
const SUN_PATH_OFFSET: usize = offset_of!(libc::sockaddr_un, sun_path);
const SUN_PATH_CAPACITY: usize = size_of::<libc::sockaddr_un>() - SUN_PATH_OFFSET;

struct ProcessInstance {
    pid: i32,
    birth: String,
    uid: u32,
    tty: Option<u32>,
    #[cfg(target_os = "macos")]
    parent: u32,
}

impl ProcessInstance {
    fn same_generation(&self, other: &Self) -> bool {
        self.pid == other.pid && self.birth == other.birth && self.uid == other.uid
    }

    fn same_terminal(&self, other: &Self) -> bool {
        #[cfg(target_os = "macos")]
        if self.parent != other.parent {
            return false;
        }
        self.same_generation(other) && self.tty == other.tty
    }
}

struct Execution {
    exe: Vec<u8>,
    cwd: Vec<u8>,
    count: usize,
    argv: Vec<u8>,
}

fn uid() -> u32 {
    // SAFETY: no preconditions.
    unsafe { libc::getuid() }
}

fn same_user(owner: u32) -> bool {
    // SAFETY: no preconditions.
    owner == uid() && owner == unsafe { libc::geteuid() }
}

fn observe(pid: i32, execution: bool) -> io::Result<()> {
    let (process, before) = match platform::Process::open(pid) {
        Ok(pair) => pair,
        Err(error) if error.raw_os_error() == Some(libc::ESRCH) => {
            let mut out = io::stdout().lock();
            out.write_all(b"gone\0")?;
            return out.flush();
        }
        Err(_) => return Ok(()),
    };
    let details = execution.then(|| process.execution(&before)).flatten();
    // Keep Darwin's identity-only result when optional execution details are unavailable.
    #[cfg(target_os = "linux")]
    if execution && details.is_none() {
        return Ok(());
    }
    if !process
        .instance()
        .is_some_and(|after| before.same_generation(&after))
    {
        return Ok(());
    }
    let mut out = io::stdout().lock();
    write!(out, "present\0{}\0{}\0", before.birth, before.uid)?;
    if let Some(Execution {
        exe,
        cwd,
        count,
        argv,
    }) = details
    {
        out.write_all(&exe)?;
        out.write_all(b"\0")?;
        out.write_all(&cwd)?;
        write!(out, "\0{count}\0")?;
        out.write_all(&argv)?;
    }
    out.flush()
}

fn observe_terminal(pid: i32) -> Option<()> {
    let (process, before) = platform::Process::open(pid).ok()?;
    let tty = before.tty?;
    if before.uid != uid() || !before.same_terminal(&process.instance()?) {
        return None;
    }
    let mut out = io::stdout().lock();
    write!(out, "present\0{}\0{}\0{tty}\0", before.birth, before.uid).ok()?;
    out.flush().ok()
}

fn read_frame(reader: &mut impl BufRead, line: &mut Vec<u8>) -> io::Result<bool> {
    line.clear();
    let count = reader
        .take((MAX_ARGS_BYTES + 1) as u64)
        .read_until(b'\n', line)?;
    if count == 0 {
        return Ok(false);
    }
    if !line.ends_with(b"\n") || line.contains(&0) {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(true)
}

fn relay(path: &OsStr, core: &OsStr) -> Result<(), ExitCode> {
    if !path.as_bytes().starts_with(b"/") || path.len() >= SUN_PATH_CAPACITY {
        return Err(ExitCode::FAILURE);
    }
    let failed = |_| ExitCode::FAILURE;
    // std owns a single CLOEXEC descriptor. All checks, reads and writes borrow it.
    let stream = UnixStream::connect(path).map_err(failed)?;
    let (peer, identity) = platform::Peer::verify(&stream, core)?;
    let mut output = io::stdout().lock();
    writeln!(output, "{identity}").map_err(failed)?;
    output.flush().map_err(failed)?;
    let mut input = io::stdin().lock();
    let mut reply = BufReader::new(&stream);
    let mut line = Vec::new();
    while read_frame(&mut input, &mut line).map_err(failed)? {
        if !peer.revalidate(&stream, core) {
            return Err(ExitCode::FAILURE);
        }
        (&stream).write_all(&line).map_err(failed)?;
        if !read_frame(&mut reply, &mut line).map_err(failed)? || !peer.revalidate(&stream, core) {
            return Err(ExitCode::FAILURE);
        }
        output.write_all(&line).map_err(failed)?;
        output.flush().map_err(failed)?;
    }
    Ok(())
}

// Core merges launch overrides. Keep the approved profile and terminal context, not server credentials.
fn clean_pi(pi: &OsStr, args: &[std::ffi::OsString]) -> Option<()> {
    const ALLOWED: &[&str] = &[
        "HOME",
        "TMPDIR",
        "TERM",
        "COLORTERM",
        "TERM_PROGRAM",
        "TERM_PROGRAM_VERSION",
        "LANG",
        "HC_TERMINAL_ID",
        "HC_TERMINAL_SOCKET",
        "HC_SCOPE",
        "HC_SESSION",
        "OSC7577_TOKEN",
        "PI_OFFLINE",
        "PI_CODING_AGENT_DIR",
        "PI_CODING_AGENT_SESSION_DIR",
        "PI_HERDSMAN_CORE_PI",
        "PI_SUBAGENT_PARENT_SESSION",
        "PI_HERDSMAN_CORE_RESERVATION",
        "PI_HERDSMAN_CORE_PROFILE_PROOF",
        "PI_HERDSMAN_CORE_CHECKOUT_PROOF",
        "PI_HERDSMAN_MAILBOX",
        "PI_HERDSMAN_RUN_ID",
        "PI_HERDSMAN_OWNER_SESSION_ID",
        "PI_HERDSMAN_ROOT_SESSION_ID",
        "PI_HERDSMAN_OWNER_DISPLAY",
        "PI_HERDSMAN_LABEL",
        "PI_HERDSMAN_WORKSPACE_ID",
        "PI_HERDSMAN_AGENT_DEFINITION",
        "PI_HERDSMAN_DEPTH",
        "PI_HERDSMAN_ALLOWED_AGENT_DEFINITIONS",
        "PI_HERDSMAN_EXPECTED_STARTUP_MODEL",
    ];
    if !Path::new(pi).is_absolute() || env::var_os("PI_HERDSMAN_CORE_PI")?.as_os_str() != pi {
        return None;
    }
    for key in [
        "PI_HERDSMAN_CORE_PROFILE_PROOF",
        "PI_HERDSMAN_CORE_RESERVATION",
    ] {
        if env::var_os(key)?.is_empty() {
            return None;
        }
    }
    let path = env::var_os("PATH")?;
    let _ = Command::new(pi)
        .args(args)
        .env_clear()
        .env("PATH", path)
        .envs(
            ALLOWED
                .iter()
                .filter_map(|&key| Some((key, env::var_os(key)?))),
        )
        .exec();
    None
}

fn run(args: &[OsString]) -> Option<()> {
    match args {
        #[cfg(target_os = "macos")]
        [mode] if mode == "sample-discovery" => darwin::sample_discovery(),
        [mode, lock, id, pi, args @ ..] if mode == "restore-pi-lead" => {
            activation::publish(Path::new(lock), id.to_str()?).ok()?;
            clean_pi(pi, args)
        }
        [mode, pi, args @ ..] if mode == "clean-pi-agent" => clean_pi(pi, args),
        [value, mode] if mode == "instance" || mode == "execution" || mode == "terminal" => {
            if !matches!(value.as_bytes().first(), Some(b'1'..=b'9')) {
                return None;
            }
            let pid = value.to_str()?.parse().ok()?;
            if mode == "terminal" {
                observe_terminal(pid)
            } else {
                observe(pid, mode == "execution").ok()
            }
        }
        _ => None,
    }
}

fn main() -> ExitCode {
    let args: Vec<_> = env::args_os().skip(1).collect();
    if let [mode, path, core] = args.as_slice()
        && mode == "relay"
    {
        return relay(path, core).err().unwrap_or(ExitCode::SUCCESS);
    }
    if run(&args).is_some() {
        ExitCode::SUCCESS
    } else {
        ExitCode::FAILURE
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn incomplete_overlong_or_nul_frames_fail_closed() {
        let mut buffer = Vec::new();
        for mut input in [
            &b"unfinished"[..],
            b"good\0bad\n",
            &vec![b'a'; MAX_ARGS_BYTES + 2],
        ] {
            assert!(read_frame(&mut input, &mut buffer).is_err());
        }
        let mut lines = &b"one\ntwo\n"[..];
        assert!(read_frame(&mut lines, &mut buffer).unwrap());
        assert_eq!(buffer, b"one\n");
        assert!(read_frame(&mut lines, &mut buffer).unwrap());
        assert_eq!(buffer, b"two\n");
        assert!(!read_frame(&mut lines, &mut buffer).unwrap());
    }
}
