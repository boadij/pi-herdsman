mod darwin;

use darwin::{absolute_c_path, cwd, executable, instance, peer, process_args, uid};
use std::env;
use std::ffi::OsStr;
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

fn counted_args(buf: &[u8]) -> Option<(usize, &[u8])> {
    if buf.len() > MAX_ARGS_BYTES {
        return None;
    }
    let (count, body) = buf.split_first_chunk::<4>()?;
    let count = i32::from_ne_bytes(*count) as usize;
    if !(1..=MAX_ARGC).contains(&count) {
        return None;
    }
    let path_len = absolute_c_path(body)?.len();
    // shortcut: use the target 64-bit Darwin exec-path alignment, not an open-ended NUL scan.
    let (padding, args) = body.get(path_len..)?.split_at_checked(8 - path_len % 8)?;
    if padding.iter().any(|&b| b != 0) || *args.first()? == 0 {
        return None;
    }
    let end = args
        .iter()
        .enumerate()
        .filter(|&(_, &byte)| byte == 0)
        .nth(count - 1)?
        .0;
    Some((count, &args[..=end]))
}

fn birth(info: &libc::proc_bsdinfo) -> (u64, u64, u32) {
    (info.pbi_start_tvsec, info.pbi_start_tvusec, info.pbi_uid)
}

fn observe(pid: i32, execution: bool) -> io::Result<()> {
    let Some(before) = instance(pid) else {
        let mut out = io::stdout().lock();
        if darwin::gone(pid) {
            out.write_all(b"gone\0")?;
        }
        return out.flush();
    };
    let details = (execution && before.pbi_uid == uid() && before.pbi_uid == darwin::euid())
        .then(|| {
            Some((
                executable(pid, None)?,
                cwd(pid)?,
                process_args(pid, MAX_ARGS_BYTES)?,
            ))
        })
        .flatten();
    if !instance(pid).is_some_and(|after| birth(&before) == birth(&after)) {
        return Ok(());
    }
    let mut out = io::stdout().lock();
    let (sec, usec, owner) = birth(&before);
    write!(out, "present\0{sec}:{usec}\0{owner}\0")?;
    if let Some((exe, cwd, args)) = details {
        if let Some((count, argv)) = counted_args(&args) {
            out.write_all(&exe)?;
            out.write_all(b"\0")?;
            out.write_all(&cwd)?;
            write!(out, "\0{count}\0")?;
            out.write_all(argv)?;
        }
    }
    out.flush()
}

fn observe_terminal(pid: i32) -> Option<()> {
    // Darwin sys/proc_info.h: the process has a controlling terminal.
    const PROC_FLAG_CONTROLT: u32 = 0x80;
    let before = instance(pid)?;
    if before.pbi_uid != uid()
        || before.pbi_flags & PROC_FLAG_CONTROLT == 0
        || before.e_tdev == u32::MAX
    {
        return None;
    }
    let after = instance(pid)?;
    if !same_instance(&before, &after)
        || after.pbi_flags & PROC_FLAG_CONTROLT == 0
        || before.e_tdev != after.e_tdev
    {
        return None;
    }
    let (sec, usec, owner) = birth(&before);
    let mut out = io::stdout().lock();
    write!(out, "present\0{sec}:{usec}\0{owner}\0{}\0", before.e_tdev).ok()?;
    out.flush().ok()
}

fn same_instance(a: &libc::proc_bsdinfo, b: &libc::proc_bsdinfo) -> bool {
    a.pbi_pid == b.pbi_pid && a.pbi_ppid == b.pbi_ppid && birth(a) == birth(b)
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

fn relay(path: &OsStr, core: Option<&OsStr>) -> Option<()> {
    if !path.as_bytes().starts_with(b"/") || path.len() >= SUN_PATH_CAPACITY {
        return None;
    }
    // std owns a single CLOEXEC descriptor. All checks, reads and writes borrow it.
    let stream = UnixStream::connect(path).ok()?;
    darwin::no_sigpipe(&stream).ok()?;
    let initial = peer(&stream)?;
    if let Some(core) = core {
        if executable(initial.pid(), Some(initial))?.as_slice() != core.as_bytes() {
            return None;
        }
    }
    let mut output = io::stdout().lock();
    writeln!(output, "{}:{}", initial.pid(), initial.version()).ok()?;
    output.flush().ok()?;
    let mut input = io::stdin().lock();
    let mut reply = BufReader::new(&stream);
    let mut line = Vec::new();
    while read_frame(&mut input, &mut line).ok()? {
        let current = peer(&stream)?;
        if current != initial {
            return None;
        }
        (&stream).write_all(&line).ok()?;
        if !read_frame(&mut reply, &mut line).ok()? || peer(&stream)? != initial {
            return None;
        }
        output.write_all(&line).ok()?;
        output.flush().ok()?;
    }
    Some(())
}

// Core merges launch overrides. Keep the approved profile and terminal context, not server credentials.
fn clean_pi(mode: &OsStr, pi: &OsStr, args: &[std::ffi::OsString]) -> Option<()> {
    const COMMON: &[&str] = &[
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
        "PI_HERDSMAN_CORE_A3",
        "PI_HERDSMAN_CORE_A3_ID",
        "PI_HERDSMAN_CORE_A3_SOCKET",
        "PI_HERDSMAN_CORE_A3_PI",
    ];
    const AGENT: &[&str] = &[
        "PI_SUBAGENT_PARENT_SESSION",
        "PI_HERDSMAN_CORE_A3_RESERVATION",
        "PI_HERDSMAN_CORE_A3_PROFILE_PROOF",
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
    if !Path::new(pi).is_absolute() || env::var_os("PI_HERDSMAN_CORE_A3_PI")?.as_os_str() != pi {
        return None;
    }
    let agent = if mode == "clean-pi-agent" { AGENT } else { &[] };
    let path = if !agent.is_empty()
        && env::var_os("PI_HERDSMAN_CORE_A3_PROFILE_PROOF").is_some_and(|proof| !proof.is_empty())
    {
        env::var_os("PATH")?
    } else {
        "/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin".into()
    };
    let _ = Command::new(pi)
        .args(args)
        .env_clear()
        .env("PATH", path)
        .envs(
            COMMON
                .iter()
                .chain(agent)
                .filter_map(|&key| Some((key, env::var_os(key)?))),
        )
        .exec();
    None
}

fn run() -> Option<()> {
    let args: Vec<_> = env::args_os().skip(1).collect();
    match args.as_slice() {
        [mode, pi, args @ ..] if mode == "clean-pi-lead" || mode == "clean-pi-agent" => {
            clean_pi(mode, pi, args)
        }
        [mode, path] if mode == "relay" => relay(path, None),
        [mode, path, core] if mode == "relay" => relay(path, Some(core)),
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
    if run().is_some() {
        ExitCode::SUCCESS
    } else {
        ExitCode::FAILURE
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_counted_arguments_are_returned() {
        fn parse(n: i32, bytes: &[u8]) -> Option<(usize, Vec<u8>)> {
            let buf = [n.to_ne_bytes().as_slice(), bytes].concat();
            counted_args(&buf).map(|(count, bytes)| (count, bytes.to_vec()))
        }
        let body = b"/pi\0\0\0\0\0/pi with space\0\0A=\"B\"\0SECRET=value\0";
        assert_eq!(
            parse(3, body),
            Some((3, b"/pi with space\0\0A=\"B\"\0".to_vec()))
        );
        for (n, bytes) in [
            (1, &b"/pi\0\0/pi\0"[..]),
            (1, b"/pi\0/pi"),
            (2, b"/pi\0\0\0\0\0\0/pi\0"),
            (4097, body),
            (0, body),
        ] {
            assert_eq!(parse(n, bytes), None);
        }
    }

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
