//! Only the Darwin process-observation and socket-peer boundary uses FFI.
use crate::{Execution, MAX_ARGC, MAX_ARGS_BYTES, ProcessInstance, same_user};
use libc::{self as c, c_int, c_void, uid_t};
use std::ffi::{CStr, OsStr};
use std::io;
use std::mem::{MaybeUninit, size_of, size_of_val};
use std::os::fd::AsRawFd;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::net::UnixStream;
use std::process::ExitCode;
use std::ptr;

// mach/message.h and bsm/libbsm.h. Keep the token opaque outside this module.
#[repr(C)]
#[derive(Clone, Copy, PartialEq, Eq)]
pub struct PeerToken([u32; 8]);

#[link(name = "bsm")]
unsafe extern "C" {
    fn audit_token_to_euid(token: PeerToken) -> uid_t;
    fn audit_token_to_pid(token: PeerToken) -> c_int;
    fn audit_token_to_pidversion(token: PeerToken) -> c_int;
}

// libproc.h; libc supplies the other process calls and observation layouts.
unsafe extern "C" {
    fn proc_pidpath_audittoken(
        token: *mut PeerToken,
        buffer: *mut c_void,
        buffersize: u32,
    ) -> c_int;
}

// Temporary installed-smoke observation. The only other child with our unlinked
// stdout vnode on fd 3 is this invocation of Git, including across exec.
#[repr(C)]
struct VnodeFdInfo {
    file_info: [u64; 3], // sys/proc_info.h: struct proc_fileinfo (24 bytes)
    vnode: c::vnode_info,
}

fn discovery_marker(pid: c_int) -> Option<(u32, u64)> {
    let mut info = MaybeUninit::<VnodeFdInfo>::zeroed();
    let size = size_of::<VnodeFdInfo>() as c_int;
    // SAFETY: PROC_PIDFDVNODEINFO (1); only read a complete SDK result.
    let stat = unsafe {
        if c::proc_pidfdinfo(pid, 3, 1, info.as_mut_ptr().cast(), size) != size {
            return None;
        }
        info.assume_init().vnode.vi_stat
    };
    (stat.vst_nlink == 0 && same_user(stat.vst_uid)).then_some((stat.vst_dev, stat.vst_ino))
}

fn discovery_image(path: &[u8]) -> Option<u8> {
    match path {
        b"/usr/bin/git" => Some(b'L'),
        b"/Library/Developer/CommandLineTools/usr/bin/git" => Some(b'G'),
        path if path.strip_prefix(b"/Applications/Xcode")
            .and_then(|part| part.strip_suffix(b".app/Contents/Developer/usr/bin/git"))
            .is_some_and(|version| !version.contains(&b'/')) => Some(b'G'),
        _ => None,
    }
}

pub fn sample_discovery() -> Option<()> {
    use std::os::unix::fs::MetadataExt;
    use std::time::{SystemTime, UNIX_EPOCH};
    use std::os::fd::AsFd;
    let fd = io::stdout().as_fd().try_clone_to_owned().ok()?;
    let file = std::fs::File::from(fd).metadata().ok()?;
    if !file.is_file() || file.nlink() != 0 || !same_user(file.uid()) {
        return None;
    }
    let marker = Some((file.dev() as u32, file.ino()));
    let mut cancel = c::pollfd { fd: 0, events: c::POLLIN, revents: 0 };
    let mut children = [0i32; 32];
    // SAFETY: no borrowed pointers escape. EOF on stdin cancels the sole sample.
    let (parent, count) = unsafe {
        let parent = c::getppid();
        if parent <= 1 || c::poll(&mut cancel, 1, 1850) != 0 || c::getppid() != parent {
            return None;
        }
        (parent, c::proc_listchildpids(parent, children.as_mut_ptr().cast(), size_of_val(&children) as c_int))
    };
    if count <= 0 || count as usize >= children.len() {
        return None;
    }
    let mut matches = children[..count as usize].iter().copied().filter(|&pid| {
        pid > 0 && pid != std::process::id() as i32 && discovery_marker(pid) == marker
    });
    let pid = matches.next()?;
    if matches.next().is_some() { return None; }
    let generation = || {
        let info = instance(pid)?;
        (info.pbi_ppid == parent as u32 && same_user(info.pbi_uid))
            .then_some(info.pbi_start_tvsec * 1_000_000 + info.pbi_start_tvusec)
    };
    let start = generation()?;
    let image = executable(pid, None)?;
    if discovery_marker(pid) != marker || executable(pid, None)? != image || generation()? != start {
        return None;
    }
    let age = SystemTime::now().duration_since(UNIX_EPOCH).ok()?.as_micros().checked_sub(start.into())?;
    if !(1_750_000..2_000_000).contains(&age) { return None; }
    std::io::Write::write_all(&mut io::stdout(), &[discovery_image(&image)?]).ok()
}

pub fn gone(pid: c_int) -> bool {
    // SAFETY: signal 0 does not deliver a signal; the caller checks pid > 0.
    (unsafe { c::kill(pid, 0) == -1 })
        && io::Error::last_os_error().raw_os_error() == Some(c::ESRCH)
}

impl PeerToken {
    pub fn pid(self) -> c_int {
        // SAFETY: the C accessor takes the initialized token by value.
        unsafe { audit_token_to_pid(self) }
    }

    pub fn version(self) -> u32 {
        // SAFETY: the C accessor takes the initialized token by value.
        unsafe { audit_token_to_pidversion(self) as u32 }
    }
}

pub fn peer(stream: &UnixStream) -> Option<PeerToken> {
    let fd = stream.as_raw_fd();
    let mut uid = 0;
    let mut gid = 0;
    let mut token = PeerToken([0; 8]);
    let mut size = size_of::<PeerToken>() as c::socklen_t;
    // SAFETY: the borrowed descriptor stays open; output sizes/pointers match the SDK types.
    unsafe {
        (c::getpeereid(fd, &mut uid, &mut gid) == 0
            && same_user(uid)
            && c::getsockopt(
                fd,
                c::SOL_LOCAL,
                c::LOCAL_PEERTOKEN,
                ptr::from_mut(&mut token).cast(),
                &mut size,
            ) == 0
            && size as usize == size_of::<PeerToken>()
            && audit_token_to_euid(token) == uid
            && token.pid() > 0
            && token.version() != 0)
            .then_some(token)
    }
}

pub fn no_sigpipe(stream: &UnixStream) -> io::Result<()> {
    let one: c_int = 1;
    // SAFETY: one is an initialized integer and stream owns the borrowed FD.
    let result = unsafe {
        c::setsockopt(
            stream.as_raw_fd(),
            c::SOL_SOCKET,
            c::SO_NOSIGPIPE,
            ptr::from_ref(&one).cast(),
            size_of_val(&one) as c::socklen_t,
        )
    };
    if result == 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

pub fn instance(pid: c_int) -> Option<c::proc_bsdinfo> {
    let mut info = MaybeUninit::<c::proc_bsdinfo>::zeroed();
    let size = size_of::<c::proc_bsdinfo>() as c_int;
    // SAFETY: exact SDK buffer type and size; only read after the full result.
    let info = unsafe {
        if c::proc_pidinfo(pid, c::PROC_PIDTBSDINFO, 0, info.as_mut_ptr().cast(), size) != size {
            return None;
        }
        info.assume_init()
    };
    (info.pbi_pid == pid as u32
        && info.pbi_status != c::SZOMB
        && info.pbi_start_tvsec > 0
        && info.pbi_start_tvusec < 1_000_000
        && info.pbi_uid == info.pbi_ruid
        && info.pbi_uid == info.pbi_svuid)
        .then_some(info)
}

pub fn executable(pid: c_int, token: Option<PeerToken>) -> Option<Vec<u8>> {
    let mut path = vec![0xff; c::PROC_PIDPATHINFO_MAXSIZE as usize];
    // SAFETY: both calls receive the writable SDK-sized path buffer, or additionally an initialized token.
    let n = unsafe {
        match token {
            Some(mut token) => {
                proc_pidpath_audittoken(&mut token, path.as_mut_ptr().cast(), path.len() as u32)
            }
            None => c::proc_pidpath(pid, path.as_mut_ptr().cast(), path.len() as u32),
        }
    };
    if n <= 0 {
        return None;
    }
    path.truncate(absolute_c_path(&path)?.len());
    Some(path)
}

pub fn cwd(pid: c_int) -> Option<Vec<u8>> {
    let mut paths = MaybeUninit::<c::proc_vnodepathinfo>::uninit();
    let size = size_of::<c::proc_vnodepathinfo>();
    // SAFETY: exact SDK buffer; initialize with 0xff so a missing NUL cannot masquerade as termination.
    let paths = unsafe {
        paths.as_mut_ptr().cast::<u8>().write_bytes(0xff, size);
        if c::proc_pidinfo(
            pid,
            c::PROC_PIDVNODEPATHINFO,
            0,
            paths.as_mut_ptr().cast(),
            size as c_int,
        ) != size as c_int
        {
            return None;
        }
        paths.assume_init()
    };
    let path = paths.pvi_cdir.vip_path.as_flattened();
    // SAFETY: c_char elements are contiguous bytes and every bit pattern is a valid u8.
    let path = unsafe { std::slice::from_raw_parts(path.as_ptr().cast::<u8>(), path.len()) };
    Some(absolute_c_path(path)?.to_vec())
}

pub fn absolute_c_path(buf: &[u8]) -> Option<&[u8]> {
    let path = CStr::from_bytes_until_nul(buf).ok()?.to_bytes();
    path.starts_with(b"/").then_some(path)
}

pub fn process_args(pid: c_int, max: usize) -> Option<Vec<u8>> {
    let mut count: c_int = 0;
    let mut size = size_of_val(&count);
    // SAFETY: the MIB and result pointers are valid for their supplied lengths.
    let result = unsafe {
        c::sysctl(
            [c::CTL_KERN, c::KERN_ARGMAX].as_mut_ptr(),
            2,
            ptr::from_mut(&mut count).cast(),
            &mut size,
            ptr::null_mut(),
            0,
        )
    };
    if result != 0 || size != size_of_val(&count) || count <= 0 || count as usize > max {
        return None;
    }
    let mut buf = vec![0xff; count as usize];
    size = buf.len();
    // SAFETY: sysctl receives a writable buffer of size bytes and a three-entry MIB.
    let result = unsafe {
        c::sysctl(
            [c::CTL_KERN, c::KERN_PROCARGS2, pid].as_mut_ptr(),
            3,
            buf.as_mut_ptr().cast(),
            &mut size,
            ptr::null_mut(),
            0,
        )
    };
    if result != 0 || size > buf.len() {
        return None;
    }
    buf.truncate(size);
    Some(buf)
}

pub struct Process(c_int);

impl Process {
    pub fn open(pid: c_int) -> io::Result<(Self, ProcessInstance)> {
        let process = Self(pid);
        let before = process.instance().ok_or_else(|| {
            if gone(pid) {
                io::Error::from_raw_os_error(c::ESRCH)
            } else {
                io::ErrorKind::InvalidData.into()
            }
        })?;
        Ok((process, before))
    }

    pub fn instance(&self) -> Option<ProcessInstance> {
        const PROC_FLAG_CONTROLT: u32 = 0x80;
        let info = instance(self.0)?;
        Some(ProcessInstance {
            pid: self.0,
            birth: format!("{}:{}", info.pbi_start_tvsec, info.pbi_start_tvusec),
            uid: info.pbi_uid,
            tty: (info.pbi_flags & PROC_FLAG_CONTROLT != 0 && info.e_tdev != u32::MAX)
                .then_some(info.e_tdev),
            parent: info.pbi_ppid,
        })
    }

    pub fn execution(&self, before: &ProcessInstance) -> Option<Execution> {
        if !same_user(before.uid) {
            return None;
        }
        let exe = executable(self.0, None)?;
        let cwd = cwd(self.0)?;
        let args = process_args(self.0, MAX_ARGS_BYTES)?;
        let (count, argv) = counted_args(&args)?;
        Some(Execution {
            exe,
            cwd,
            count,
            argv: argv.to_vec(),
        })
    }
}

pub struct Peer(PeerToken);

impl Peer {
    pub fn verify(stream: &UnixStream, core: &OsStr) -> Result<(Self, String), ExitCode> {
        no_sigpipe(stream).map_err(|_| ExitCode::FAILURE)?;
        let token = peer(stream).ok_or(ExitCode::FAILURE)?;
        if executable(token.pid(), Some(token)).as_deref() != Some(core.as_bytes()) {
            return Err(ExitCode::FAILURE);
        }
        Ok((Self(token), format!("{}:{}", token.pid(), token.version())))
    }

    pub fn revalidate(&self, stream: &UnixStream, _core: &OsStr) -> bool {
        peer(stream) == Some(self.0)
    }
}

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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn discovery_requires_a_recognized_image() {
        assert_eq!(discovery_image(b"/usr/bin/git"), Some(b'L'));
        assert_eq!(discovery_image(b"/Library/Developer/CommandLineTools/usr/bin/git"), Some(b'G'));
        assert_eq!(discovery_image(b"/Applications/Xcode_16.4.app/Contents/Developer/usr/bin/git"), Some(b'G'));
        assert_eq!(discovery_image(b"/other/usr/bin/git"), None);
        assert_eq!(discovery_image(b"/usr/bin/xcrun"), None);
    }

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
}
