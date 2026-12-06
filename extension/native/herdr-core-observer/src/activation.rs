use std::ffi::CString;
use std::fs::{File, OpenOptions};
use std::io::{self, Write};
use std::os::fd::{AsRawFd, FromRawFd};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::Path;

// The caller supplies the existing TypeScript-derived lock path and a fresh UUID.
// This only publishes; it never judges or removes an existing canonical claim.
pub fn publish(path: &Path, id: &str) -> io::Result<()> {
    let invalid = || io::Error::from(io::ErrorKind::InvalidInput);
    let target = path
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(invalid)?;
    let hex = |b: u8| b.is_ascii_digit() || (b'a'..=b'f').contains(&b);
    if !path.is_absolute()
        || !target
            .strip_prefix("session-")
            .is_some_and(|s| s.len() == 64 && s.bytes().all(hex))
        || id.len() != 36
        || !id.bytes().enumerate().all(|(i, b)| match i {
            8 | 13 | 18 | 23 => b == b'-',
            14 => b == b'4',
            19 => matches!(b, b'8' | b'9' | b'a' | b'b'),
            _ => hex(b),
        })
    {
        return Err(invalid());
    }
    let parent_path = path.parent().ok_or_else(invalid)?;
    if parent_path.canonicalize()?.as_os_str() != parent_path.as_os_str() {
        return Err(invalid());
    }
    let parent = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
        .open(parent_path)?;
    let meta = parent.metadata()?;
    if meta.uid() != crate::darwin::uid() || meta.mode() & 0o077 != 0 {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    let pid = std::process::id();
    let temp = CString::new(format!(".{target}.{id}.tmp")).unwrap();
    let target = CString::new(target).unwrap();
    let owner = CString::new(format!("{pid}-{id}")).unwrap();
    let fd = parent.as_raw_fd();
    let checked = |result: libc::c_int| {
        if result == -1 {
            Err(io::Error::last_os_error())
        } else {
            Ok(result)
        }
    };
    // SAFETY: fd is an open directory; all names are validated single C path components.
    checked(unsafe { libc::mkdirat(fd, temp.as_ptr(), 0o700) })?;
    let result = (|| {
        // SAFETY: successful calls return owned descriptors, and all strings outlive the calls.
        let staged = unsafe {
            File::from_raw_fd(checked(libc::openat(
                fd,
                temp.as_ptr(),
                libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
            ))?)
        };
        let staged_fd = staged.as_raw_fd();
        let publish = (|| {
            let mut record = unsafe {
                File::from_raw_fd(checked(libc::openat(
                    staged_fd,
                    owner.as_ptr(),
                    libc::O_WRONLY
                        | libc::O_CREAT
                        | libc::O_EXCL
                        | libc::O_NOFOLLOW
                        | libc::O_CLOEXEC,
                    0o600,
                ))?)
            };
            write!(record, "{{\"pid\":{pid},\"id\":\"{id}\"}}")?;
            record.sync_all()?;
            checked(unsafe {
                libc::renameatx_np(fd, temp.as_ptr(), fd, target.as_ptr(), libc::RENAME_EXCL)
            })?;
            Ok(())
        })();
        if publish.is_err() {
            unsafe { libc::unlinkat(staged_fd, owner.as_ptr(), 0) };
        }
        publish
    })();
    if result.is_err() {
        unsafe { libc::unlinkat(fd, temp.as_ptr(), libc::AT_REMOVEDIR) };
    }
    result
}
