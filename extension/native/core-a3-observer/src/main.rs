mod darwin;

use darwin::{PeerToken, absolute_c_path, cwd, executable, instance, peer, process_args, uid};
use std::env;
use std::ffi::{CString, OsStr};
use std::fs;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::mem::{offset_of, size_of};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{FileTypeExt, MetadataExt};
use std::os::unix::net::UnixStream;
use std::os::unix::process::CommandExt;
use std::path::Path;
use std::process::{Command, ExitCode};

const MAX_ARGS_BYTES: usize = 1024 * 1024;
const MAX_ARGC: usize = 4096;
const MAX_APP_PIDS: usize = 256;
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

fn unique_pid(pids: &[i32], path: &[u8]) -> Option<i32> {
    let mut found = None;
    for &pid in pids.iter().filter(|&&pid| pid != 0) {
        if executable(pid, None)? == path && found.replace(pid).is_some() {
            return None;
        }
    }
    found
}

fn socket_path(addr: &[u8]) -> Option<&[u8]> {
    let [len, family, ..] = *addr else {
        return None;
    };
    let len = len as usize;
    if i32::from(family) != libc::AF_UNIX || len > size_of::<libc::sockaddr_un>() {
        return None;
    }
    let path = addr.get(SUN_PATH_OFFSET..len)?;
    let end = path.iter().rposition(|&b| b != 0)? + 1;
    let path = &path[..end];
    (path.len() < SUN_PATH_CAPACITY
        && path.starts_with(b"/")
        && !path.iter().any(|&b| matches!(b, 0 | b'\r' | b'\n')))
    .then_some(path)
}

fn endpoint(path: &[u8]) -> Option<(u64, u64)> {
    let slash = path.iter().rposition(|&b| b == b'/')?;
    if slash == 0 || slash + 1 == path.len() {
        return None;
    }
    let parent = OsStr::from_bytes(&path[..slash]);
    if fs::canonicalize(parent).ok()?.as_os_str() != parent {
        return None;
    }
    let dir = fs::symlink_metadata(parent).ok()?;
    if !dir.is_dir() || dir.uid() != uid() || dir.mode() & 0o022 != 0 {
        return None;
    }
    let socket = fs::symlink_metadata(OsStr::from_bytes(path)).ok()?;
    (socket.file_type().is_socket() && socket.uid() == uid()).then(|| (socket.dev(), socket.ino()))
}

struct AppLink {
    app: libc::proc_bsdinfo,
    client: libc::proc_bsdinfo,
    socket: (u64, u64),
    client_so: u64,
    server_so: u64,
    path: Vec<u8>,
}

struct AppTarget<'a> {
    app: CString,
    client: &'a [u8],
    core: &'a [u8],
}

impl AppLink {
    fn discover(target: &AppTarget<'_>) -> Option<Self> {
        // Scope observation to the selected App and its direct child, never a global FD scan.
        let mut pids = [0; MAX_APP_PIDS];
        let app_path = target.app.as_bytes();
        let app_pid = unique_pid(darwin::app_pids(&target.app, &mut pids)?, app_path)?;
        let app = instance(app_pid)?;
        if app.pbi_uid != uid() {
            return None;
        }
        let client_pid = unique_pid(darwin::children(app_pid, &mut pids)?, target.client)?;
        let client = instance(client_pid)?;
        if client.pbi_uid != uid() || client.pbi_ppid != app.pbi_pid {
            return None;
        }
        let mut found = None;
        for fd in darwin::sockets(client_pid)? {
            let Some(info) = darwin::unix_stream(client_pid, fd).ok()? else {
                continue;
            };
            if info.connected_id == 0 || info.connected[0] as usize <= SUN_PATH_OFFSET {
                continue;
            }
            let link = (socket_path(&info.connected)?.to_vec(), info.id, info.connected_id);
            // The App client may hold multiple descriptors for the same socket pair.
            if info.id == 0 || found.as_ref().is_some_and(|previous| previous != &link) {
                return None;
            }
            found = Some(link);
        }
        let (path, client_so, server_so) = found?;
        let socket = endpoint(&path)?;
        if !same_instance(&app, &instance(app_pid)?)
            || executable(app_pid, None)? != app_path
            || !same_instance(&client, &instance(client_pid)?)
            || executable(client_pid, None)? != target.client
        {
            return None;
        }
        Some(Self {
            app,
            client,
            socket,
            client_so,
            server_so,
            path,
        })
    }

    fn matches(&self, other: &Self) -> bool {
        same_instance(&self.app, &other.app)
            && same_instance(&self.client, &other.client)
            && self.socket == other.socket
            && self.client_so == other.client_so
            && self.server_so == other.server_so
            && self.path == other.path
    }

    fn verify_peer(&self, token: PeerToken, server_path: &[u8]) -> Option<()> {
        let pid = token.pid();
        let before = instance(pid)?;
        if before.pbi_pid == self.client.pbi_pid
            || before.pbi_pid == self.app.pbi_pid
            || before.pbi_uid != uid()
            || executable(pid, Some(token))? != server_path
        {
            return None;
        }
        let mut reciprocal = 0;
        let mut listener = 0;
        for fd in darwin::sockets(pid)? {
            let Some(info) = darwin::unix_stream(pid, fd).ok()? else {
                continue;
            };
            let address = socket_path(&info.bound);
            if info.id == self.server_so && info.connected_id == self.client_so {
                if address? != self.path {
                    return None;
                }
                reciprocal += 1;
            }
            if info.listening() && info.bound[0] as usize > SUN_PATH_OFFSET {
                if address? != self.path {
                    return None;
                }
                listener += 1;
            }
        }
        (reciprocal == 1 && listener == 1 && same_instance(&before, &instance(pid)?)).then_some(())
    }
}

// Only the internal launcher's hello, status and one launch; no target or method passthrough.
fn app_request(line: &[u8], step: usize) -> bool {
    let params = match step {
        0 => return line == b"{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"hello\",\"params\":{\"generation\":1}}\n",
        1 => return line == b"{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"server.status\",\"params\":{}}\n",
        2 => line.strip_prefix(b"{\"jsonrpc\":\"2.0\",\"id\":3,\"method\":\"terminal.run\",\"params\":{").unwrap_or_default(),
        _ => return false,
    };
    // Fence the params object; the Core JSON decoder validates its contents.
    let mut braces = 1;
    let mut quoted = false;
    let mut iter = params.iter();
    while let Some(&byte) = iter.next() {
        match byte {
            b'\n' => return false,
            b'\\' if quoted => {
                if !iter.next().is_some_and(|&b| b != b'\n') {
                    return false;
                }
            }
            b'"' => quoted = !quoted,
            b'{' if !quoted => braces += 1,
            b'}' if !quoted => {
                braces -= 1;
                if braces == 0 {
                    return iter.as_slice() == b"}\n";
                }
            }
            _ => {}
        }
    }
    false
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

fn relay(
    path: &OsStr,
    core: Option<&OsStr>,
    guarded: Option<(&AppTarget<'_>, &AppLink)>,
) -> Option<()> {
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
    if let Some((target, link)) = guarded {
        link.verify_peer(initial, target.core)?;
    }
    let mut output = io::stdout().lock();
    writeln!(output, "{}:{}", initial.pid(), initial.version()).ok()?;
    if guarded.is_some() {
        output.write_all(path.as_bytes()).ok()?;
        output.write_all(b"\n").ok()?;
    }
    output.flush().ok()?;
    let mut input = io::stdin().lock();
    let mut reply = BufReader::new(&stream);
    let mut line = Vec::new();
    let mut step = 0;
    while read_frame(&mut input, &mut line).ok()? {
        let current = peer(&stream)?;
        if current != initial {
            return None;
        }
        if let Some((target, link)) = guarded {
            if !app_request(&line, step) {
                return None;
            }
            let updated = AppLink::discover(target)?;
            if !link.matches(&updated) {
                return None;
            }
            updated.verify_peer(current, target.core)?;
            if peer(&stream)? != initial {
                return None;
            }
            step += 1;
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
        [mode, path] if mode == "relay" => relay(path, None, None),
        [mode, path, core] if mode == "relay" => relay(path, Some(core), None),
        [mode, app, client, core] if mode == "app-relay" => {
            let target = AppTarget {
                app: CString::new(app.as_bytes()).ok()?,
                client: client.as_bytes(),
                core: core.as_bytes(),
            };
            let link = AppLink::discover(&target)?;
            relay(OsStr::from_bytes(&link.path), None, Some((&target, &link)))
        }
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
    fn app_launch_frame_cannot_add_another_method_or_run_twice() {
        let prefix = br#"{"jsonrpc":"2.0","id":3,"method":"terminal.run","params":{"#;
        let run = [prefix.as_slice(), b"\"nested\":{\"literal\":\"}\"}}}\n"].concat();
        assert!(app_request(&run, 2));
        assert!(!app_request(&run, 3));
        let extra = [prefix.as_slice(), b"},\"method\":\"terminal.list\"}\n"].concat();
        assert!(!app_request(&extra, 2));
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
