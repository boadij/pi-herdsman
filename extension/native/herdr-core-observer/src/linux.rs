//! Linux process observations anchored to procfs and socket peers pinned with SO_PEERPIDFD.
use crate::{Execution, MAX_ARGC, MAX_ARGS_BYTES, ProcessInstance, same_user};
use libc as c;
use std::ffi::{CStr, CString, OsStr};
use std::fs::File;
use std::io::{self, Read};
use std::mem::{MaybeUninit, size_of};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::MetadataExt;
use std::os::unix::net::UnixStream;
use std::process::ExitCode;
use std::ptr;

// The TypeScript transport maps this one refusal without exposing helper stderr.
const PEER_PIDFD_UNAVAILABLE: u8 = 78;

fn invalid() -> io::Error {
    io::ErrorKind::InvalidData.into()
}

fn open_at(dir: &File, name: &CStr, flags: c::c_int) -> io::Result<File> {
    // SAFETY: dir and name remain valid; no flag requires a mode argument.
    let fd = unsafe { c::openat(dir.as_raw_fd(), name.as_ptr(), flags | c::O_CLOEXEC) };
    if fd < 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: openat returned a new descriptor.
    Ok(unsafe { File::from_raw_fd(fd) })
}

fn read_at(dir: &File, name: &CStr, max: usize) -> io::Result<Vec<u8>> {
    let mut bytes = Vec::new();
    open_at(dir, name, c::O_RDONLY | c::O_NOFOLLOW)?
        .take((max + 1) as u64)
        .read_to_end(&mut bytes)?;
    if bytes.len() > max {
        return Err(invalid());
    }
    Ok(bytes)
}

fn link_at(dir: &File, name: &CStr) -> Option<Vec<u8>> {
    let mut bytes = vec![0; c::PATH_MAX as usize];
    // SAFETY: valid descriptor, C string and writable buffer of the supplied length.
    let size = unsafe {
        c::readlinkat(
            dir.as_raw_fd(),
            name.as_ptr(),
            bytes.as_mut_ptr().cast(),
            bytes.len(),
        )
    };
    if size <= 0 || size as usize == bytes.len() {
        return None;
    }
    bytes.truncate(size as usize);
    Some(bytes)
}

fn path_at(dir: &File, name: &CStr) -> Option<Vec<u8>> {
    let path = link_at(dir, name)?;
    (path.starts_with(b"/") && !path.ends_with(b" (deleted)")).then_some(path)
}

fn proc_root() -> Option<File> {
    let root = File::open("/proc").ok()?;
    let mut fs = MaybeUninit::<c::statfs>::uninit();
    // SAFETY: fstatfs writes into the supplied struct on success.
    if unsafe { c::fstatfs(root.as_raw_fd(), fs.as_mut_ptr()) } != 0
        || unsafe { fs.assume_init() }.f_type != c::PROC_SUPER_MAGIC as _
    {
        return None;
    }
    // A procfs mounted for an ancestor PID namespace can resolve the same number to a different process.
    let self_dir = open_at(&root, c"self", c::O_RDONLY | c::O_DIRECTORY).ok()?;
    let status = read_at(&self_dir, c"status", MAX_ARGS_BYTES).ok()?;
    let pid = std::process::id().to_string();
    let nspid = status
        .split(|&b| b == b'\n')
        .find_map(|line| line.strip_prefix(b"NSpid:"))?;
    (nspid.trim_ascii() == pid.as_bytes()).then_some(root)
}

fn boot_id(bytes: &[u8]) -> Option<&str> {
    let id = bytes.strip_suffix(b"\n")?;
    if id.len() != 36
        || !id.iter().enumerate().all(|(i, b)| match i {
            8 | 13 | 18 | 23 => *b == b'-',
            _ => b.is_ascii_digit() || (b'a'..=b'f').contains(b),
        })
    {
        return None;
    }
    str::from_utf8(id).ok()
}

fn process_stat(bytes: &[u8], pid: i32) -> Option<(u64, Option<u32>)> {
    let prefix = format!("{pid} (");
    let body = bytes.strip_prefix(prefix.as_bytes())?.strip_suffix(b"\n")?;
    let close = body.iter().rposition(|&b| b == b')')?;
    let mut fields = str::from_utf8(body.get(close + 1..)?.strip_prefix(b" ")?)
        .ok()?
        .split(' ');
    match fields.next()? {
        "R" | "S" | "D" | "T" | "t" | "W" | "K" | "P" | "I" => (),
        _ => return None,
    }
    let mut tty = None;
    let mut start = None;
    let mut last = 3;
    for (field, value) in (4..).zip(fields) {
        let digits = value.strip_prefix('-').unwrap_or(value);
        if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        if field == 7 {
            let device: i32 = value.parse().ok()?;
            tty = (device != 0).then_some(device as u32);
        }
        if field == 22 {
            let ticks: u64 = value.parse().ok()?;
            if ticks.to_string() != value {
                return None;
            }
            start = Some(ticks);
        }
        last = field;
    }
    (last >= 52).then_some((start?, tty))
}

fn process_uid(bytes: &[u8]) -> Option<u32> {
    let mut lines = bytes
        .split(|&b| b == b'\n')
        .filter_map(|line| line.strip_prefix(b"Uid:"));
    let mut ids = str::from_utf8(lines.next()?).ok()?.split_ascii_whitespace();
    let real: u32 = ids.next()?.parse().ok()?;
    let effective: u32 = ids.next()?.parse().ok()?;
    let saved: u32 = ids.next()?.parse().ok()?;
    let _filesystem: u32 = ids.next()?.parse().ok()?;
    (real == effective && real == saved && ids.next().is_none() && lines.next().is_none())
        .then_some(real)
}

fn argv_count(argv: &[u8]) -> Option<usize> {
    if argv.len() > MAX_ARGS_BYTES || argv.first()? == &0 || argv.last()? != &0 {
        return None;
    }
    let count = argv.iter().filter(|&&b| b == 0).count();
    (count <= MAX_ARGC).then_some(count)
}

pub struct Process {
    dir: File,
    pid: i32,
    boot: String,
}

impl Process {
    pub fn open(pid: i32) -> io::Result<(Self, ProcessInstance)> {
        if pid <= 0 {
            return Err(invalid());
        }
        let root = proc_root().ok_or_else(invalid)?;
        let name = CString::new(pid.to_string()).unwrap();
        let dir = match open_at(&root, &name, c::O_RDONLY | c::O_DIRECTORY | c::O_NOFOLLOW) {
            Ok(dir) => dir,
            Err(err) if err.raw_os_error() == Some(c::ENOENT) => {
                // SAFETY: pid is positive; signal zero sends no signal.
                if unsafe { c::kill(pid, 0) } == -1
                    && io::Error::last_os_error().raw_os_error() == Some(c::ESRCH)
                {
                    return Err(io::Error::from_raw_os_error(c::ESRCH));
                }
                return Err(invalid());
            }
            Err(_) => return Err(invalid()),
        };
        let bytes = read_at(&root, c"sys/kernel/random/boot_id", 37).map_err(|_| invalid())?;
        let boot = boot_id(&bytes).ok_or_else(invalid)?.to_owned();
        let process = Self { dir, pid, boot };
        let before = process.instance().ok_or_else(invalid)?;
        Ok((process, before))
    }

    pub fn instance(&self) -> Option<ProcessInstance> {
        let (ticks, tty) = process_stat(&read_at(&self.dir, c"stat", 4096).ok()?, self.pid)?;
        let uid = process_uid(&read_at(&self.dir, c"status", MAX_ARGS_BYTES).ok()?)?;
        Some(ProcessInstance {
            pid: self.pid,
            birth: format!("linux:{}:{ticks}", self.boot),
            uid,
            tty,
        })
    }

    pub fn execution(&self, before: &ProcessInstance) -> Option<Execution> {
        if !same_user(before.uid) {
            return None;
        }
        let exe = path_at(&self.dir, c"exe")?;
        let cwd = path_at(&self.dir, c"cwd")?;
        let argv = read_at(&self.dir, c"cmdline", MAX_ARGS_BYTES).ok()?;
        let count = argv_count(&argv)?;
        Some(Execution {
            exe,
            cwd,
            count,
            argv,
        })
    }

    fn approved_executable(&self, core: &OsStr) -> Option<()> {
        if path_at(&self.dir, c"exe")? != core.as_bytes() {
            return None;
        }
        let running = open_at(&self.dir, c"exe", c::O_PATH)
            .ok()?
            .metadata()
            .ok()?;
        let approved = std::fs::metadata(core).ok()?;
        (running.is_file() && (running.dev(), running.ino()) == (approved.dev(), approved.ino()))
            .then_some(())
    }
}

fn credentials(stream: &UnixStream) -> Option<c::ucred> {
    let mut cred = MaybeUninit::<c::ucred>::uninit();
    let mut len = size_of::<c::ucred>() as c::socklen_t;
    // SAFETY: the initialized length matches the writable credential buffer for SO_PEERCRED.
    if unsafe {
        c::getsockopt(
            stream.as_raw_fd(),
            c::SOL_SOCKET,
            c::SO_PEERCRED,
            cred.as_mut_ptr().cast(),
            &mut len,
        )
    } != 0
        || len as usize != size_of::<c::ucred>()
    {
        return None;
    }
    let cred = unsafe { cred.assume_init() };
    (cred.pid > 0 && same_user(cred.uid)).then_some(cred)
}

fn peer_pidfd(stream: &UnixStream) -> io::Result<OwnedFd> {
    let mut fd: c::c_int = -1;
    let mut len = size_of::<c::c_int>() as c::socklen_t;
    // SAFETY: the initialized length matches the writable descriptor buffer for SO_PEERPIDFD.
    if unsafe {
        c::getsockopt(
            stream.as_raw_fd(),
            c::SOL_SOCKET,
            c::SO_PEERPIDFD,
            ptr::from_mut(&mut fd).cast(),
            &mut len,
        )
    } != 0
    {
        return Err(io::Error::last_os_error());
    }
    if fd < 0 {
        return Err(invalid());
    }
    // SAFETY: successful SO_PEERPIDFD gives the caller a new close-on-exec descriptor.
    let pidfd = unsafe { OwnedFd::from_raw_fd(fd) };
    if len as usize != size_of::<c::c_int>() {
        return Err(invalid());
    }
    Ok(pidfd)
}

fn alive(pidfd: &OwnedFd) -> bool {
    let mut poll = c::pollfd {
        fd: pidfd.as_raw_fd(),
        events: c::POLLIN,
        revents: 0,
    };
    // SAFETY: poll receives one initialized pollfd; any readiness or error refuses the peer.
    (unsafe { c::poll(&mut poll, 1, 0) }) == 0 && poll.revents == 0
}

pub struct Peer {
    pidfd: OwnedFd,
    process: Process,
    initial: ProcessInstance,
}

impl Peer {
    pub fn verify(stream: &UnixStream, core: &OsStr) -> Result<(Self, String), ExitCode> {
        let cred = credentials(stream).ok_or(ExitCode::FAILURE)?;
        let pidfd = peer_pidfd(stream).map_err(|error| {
            if matches!(error.raw_os_error(), Some(c::ENOPROTOOPT | c::EOPNOTSUPP)) {
                eprintln!("Core native peer verification requires SO_PEERPIDFD: {error}");
                ExitCode::from(PEER_PIDFD_UNAVAILABLE)
            } else {
                ExitCode::FAILURE
            }
        })?;
        if !alive(&pidfd) {
            return Err(ExitCode::FAILURE);
        }
        let (process, initial) = Process::open(cred.pid).map_err(|_| ExitCode::FAILURE)?;
        if initial.uid != cred.uid {
            return Err(ExitCode::FAILURE);
        }
        let identity = format!("{}:{}", initial.pid, initial.birth);
        let peer = Self {
            pidfd,
            process,
            initial,
        };
        peer.revalidate(stream, core)
            .then_some((peer, identity))
            .ok_or(ExitCode::FAILURE)
    }

    pub fn revalidate(&self, _stream: &UnixStream, core: &OsStr) -> bool {
        alive(&self.pidfd)
            && self
                .process
                .instance()
                .is_some_and(|current| self.initial.same_generation(&current))
            && self.process.approved_executable(core).is_some()
            && alive(&self.pidfd)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stat_parses_after_final_parenthesis_and_rejects_incomplete_or_dead_processes() {
        let stat = |state: &str, tty: &str, start: &str, tail: usize| {
            format!(
                "47 (name ) with (spaces) {state} 0 0 0 {tty}{} {start}{}\n",
                " 0".repeat(14),
                " 0".repeat(tail)
            )
        };
        assert_eq!(
            process_stat(stat("S", "-2", "123", 30).as_bytes(), 47),
            Some((123, Some(u32::MAX - 1)))
        );
        assert_eq!(
            process_stat(stat("R", "0", "0", 30).as_bytes(), 47),
            Some((0, None))
        );
        for (state, tty, start, tail, pid) in [
            ("S", "0", "123", 30, 48),
            ("Z", "0", "123", 30, 47),
            ("?", "0", "123", 30, 47),
            ("S", "2147483648", "123", 30, 47),
            ("S", "0", "0123", 30, 47),
            ("S", "0", "123", 29, 47),
        ] {
            assert_eq!(
                process_stat(stat(state, tty, start, tail).as_bytes(), pid),
                None
            );
        }
    }

    #[test]
    fn proc_values_and_argv_are_bounded_and_validated() {
        assert_eq!(
            boot_id(b"00000000-0000-0000-0000-000000000000\n"),
            Some("00000000-0000-0000-0000-000000000000")
        );
        assert_eq!(boot_id(b"g0000000-0000-0000-0000-000000000000\n"), None);
        assert_eq!(
            process_uid(b"Name:\ttest\nUid:\t12\t12\t12\t12\n"),
            Some(12)
        );
        assert_eq!(process_uid(b"Uid:\t12\t12\t0\t12\n"), None);
        assert_eq!(argv_count(b"/pi\0\0x\0\0"), Some(4));
        assert_eq!(argv_count(b"/pi\0incomplete"), None);
        assert_eq!(
            argv_count(&[b"/pi\0", vec![0; MAX_ARGC].as_slice()].concat()),
            None
        );
        assert_eq!(argv_count(&vec![b'a'; MAX_ARGS_BYTES + 1]), None);
    }

    #[test]
    fn observes_self_and_checks_connected_peer_executable() {
        let (process, before) = Process::open(std::process::id() as i32).unwrap();
        assert!(before.same_generation(&process.instance().unwrap()));
        assert!(process.execution(&before).is_some());
        let exe = std::env::current_exe().unwrap();
        let (stream, _other) = UnixStream::pair().unwrap();
        if let Err(error) = peer_pidfd(&stream) {
            assert!(matches!(
                error.raw_os_error(),
                Some(c::ENOPROTOOPT | c::EOPNOTSUPP)
            ));
            assert_eq!(
                Peer::verify(&stream, exe.as_os_str()).err(),
                Some(ExitCode::from(PEER_PIDFD_UNAVAILABLE))
            );
            return;
        }
        assert_eq!(
            Peer::verify(&stream, OsStr::new("/wrong-executable")).err(),
            Some(ExitCode::FAILURE)
        );
        let (peer, id) = Peer::verify(&stream, exe.as_os_str()).unwrap();
        assert_eq!(id, format!("{}:{}", before.pid, before.birth));
        assert!(peer.revalidate(&stream, exe.as_os_str()));
    }
}
