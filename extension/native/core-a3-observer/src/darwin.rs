//! Only the Darwin process-observation and socket-peer boundary uses FFI.
use libc::{self as c, c_char, c_int, c_void, uid_t};
use std::ffi::CStr;
use std::io;
use std::mem::{MaybeUninit, size_of, size_of_val};
use std::os::fd::AsRawFd;
use std::os::unix::net::UnixStream;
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
    fn proc_listpidspath(
        ty: u32,
        typeinfo: u32,
        path: *const c_char,
        pathflags: u32,
        buffer: *mut c_void,
        buffersize: c_int,
    ) -> c_int;
    fn proc_pidpath_audittoken(
        token: *mut PeerToken,
        buffer: *mut c_void,
        buffersize: u32,
    ) -> c_int;
}

pub fn uid() -> uid_t {
    // SAFETY: no preconditions.
    unsafe { c::getuid() }
}

pub fn euid() -> uid_t {
    // SAFETY: no preconditions.
    unsafe { c::geteuid() }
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
            && uid == self::uid()
            && uid == euid()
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

pub fn app_pids<'a>(path: &CStr, pids: &'a mut [c_int]) -> Option<&'a [c_int]> {
    const PROC_UID_ONLY: u32 = 4; // sys/proc_info.h
    let size = size_of_val(pids);
    // SAFETY: path is NUL-terminated and the PID buffer covers the supplied byte count.
    let bytes = unsafe {
        proc_listpidspath(
            PROC_UID_ONLY,
            uid(),
            path.as_ptr(),
            0,
            pids.as_mut_ptr().cast(),
            size as c_int,
        )
    };
    pids.get(..bounded_count(bytes, size, size_of::<c_int>())?)
}

pub fn children(pid: c_int, pids: &mut [c_int]) -> Option<&[c_int]> {
    // SAFETY: the PID buffer covers the supplied byte count. libproc returns an element count here.
    let count =
        unsafe { c::proc_listchildpids(pid, pids.as_mut_ptr().cast(), size_of_val(pids) as c_int) };
    (count > 0 && (count as usize) < pids.len()).then(|| &pids[..count as usize])
}

pub fn sockets(pid: c_int) -> Option<impl Iterator<Item = c_int>> {
    let mut fds = vec![
        c::proc_fdinfo {
            proc_fd: 0,
            proc_fdtype: 0
        };
        4096
    ];
    let size = size_of_val(fds.as_slice());
    // SAFETY: the initialized array is writable for exactly size bytes.
    let bytes = unsafe {
        c::proc_pidinfo(
            pid,
            c::PROC_PIDLISTFDS,
            0,
            fds.as_mut_ptr().cast(),
            size as c_int,
        )
    };
    fds.truncate(bounded_count(bytes, size, size_of::<c::proc_fdinfo>())?);
    Some(
        fds.into_iter()
            .filter(|fd| fd.proc_fdtype == c::PROX_FDTYPE_SOCKET as u32)
            .map(|fd| fd.proc_fd),
    )
}

fn bounded_count(bytes: c_int, capacity: usize, element: usize) -> Option<usize> {
    (bytes > 0 && (bytes as usize) < capacity && (bytes as usize).is_multiple_of(element))
        .then_some(bytes as usize / element)
}

// 64-bit sys/proc_info.h socket_fdinfo, retaining only the fields used here.
// The two address slots each occupy SOCK_MAXADDRLEN bytes, not sizeof(sockaddr_un).
#[repr(C)]
pub struct UnixSocket {
    _pfi_and_stat: [u8; 160],
    pub id: u64, // psi.soi_so
    _pcb: u64,
    socket_type: c_int, // psi.soi_type
    _protocol: c_int,
    family: c_int,
    options: i16,
    _state_and_buffers: [u8; 66],
    kind: c_int,
    _reserved: u32,
    pub connected_id: u64, // psi.soi_proto.pri_un.unsi_conn_so
    _connected_pcb: u64,
    pub bound: [u8; c::SOCK_MAXADDRLEN as usize],
    pub connected: [u8; c::SOCK_MAXADDRLEN as usize],
}

const _: () = assert!(size_of::<UnixSocket>() == 792);

impl UnixSocket {
    pub fn listening(&self) -> bool {
        i32::from(self.options) & c::SO_ACCEPTCONN != 0
    }
}

pub fn unix_stream(pid: c_int, fd: c_int) -> Result<Option<UnixSocket>, ()> {
    const SOCKINFO_UN: c_int = 3; // sys/proc_info.h
    const PROC_PIDFDSOCKETINFO: c_int = 3; // sys/proc_info.h
    let mut info = MaybeUninit::<UnixSocket>::zeroed();
    let size = size_of::<UnixSocket>() as c_int;
    // SAFETY: matching 64-bit SDK layout and size; all field types accept any byte pattern.
    let info = unsafe {
        if c::proc_pidfdinfo(
            pid,
            fd,
            PROC_PIDFDSOCKETINFO,
            info.as_mut_ptr().cast(),
            size,
        ) != size
        {
            return Err(());
        }
        info.assume_init()
    };
    Ok((info.family == c::AF_UNIX
        && info.kind == SOCKINFO_UN
        && info.socket_type == c::SOCK_STREAM)
        .then_some(info))
}
