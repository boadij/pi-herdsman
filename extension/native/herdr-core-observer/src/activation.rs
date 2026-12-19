use std::ffi::{CStr, CString};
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
    if meta.uid() != crate::uid() || meta.mode() & 0o077 != 0 {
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
        let mut record = unsafe {
            File::from_raw_fd(checked(libc::openat(
                staged_fd,
                owner.as_ptr(),
                libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL | libc::O_NOFOLLOW | libc::O_CLOEXEC,
                0o600,
            ))?)
        };
        let publish = (|| {
            write_owner(&mut record, pid, id)?;
            record.sync_all()?;
            publish_noreplace(fd, &temp, &target)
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

#[cfg(target_os = "macos")]
fn write_owner(record: &mut File, pid: u32, id: &str) -> io::Result<()> {
    write!(record, "{{\"pid\":{pid},\"id\":\"{id}\"}}")
}

#[cfg(target_os = "linux")]
fn write_owner(record: &mut File, pid: u32, id: &str) -> io::Result<()> {
    let (_, instance) = crate::platform::Process::open(pid as i32)?;
    let (boot, ticks) = instance
        .birth
        .strip_prefix("linux:")
        .and_then(|birth| birth.split_once(':'))
        .ok_or(io::ErrorKind::InvalidData)?;
    write!(
        record,
        "{{\"pid\":{pid},\"id\":\"{id}\",\"linuxBirth\":{{\"bootId\":\"{boot}\",\"startTicks\":\"{ticks}\"}}}}"
    )
}

fn publish_noreplace(fd: libc::c_int, source: &CStr, target: &CStr) -> io::Result<()> {
    // SAFETY: fd is an open directory, source and target are validated single C path components.
    #[cfg(target_os = "macos")]
    let result =
        unsafe { libc::renameatx_np(fd, source.as_ptr(), fd, target.as_ptr(), libc::RENAME_EXCL) };
    #[cfg(target_os = "linux")]
    let result = unsafe {
        libc::renameat2(
            fd,
            source.as_ptr(),
            fd,
            target.as_ptr(),
            libc::RENAME_NOREPLACE,
        )
    };
    if result == -1 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs::{self, DirBuilder};
    use std::os::unix::fs::DirBuilderExt;
    use std::path::PathBuf;

    #[test]
    fn activation_is_populated_and_never_replaces_existing_claims() {
        struct Fixture(PathBuf);
        impl Drop for Fixture {
            fn drop(&mut self) {
                fs::remove_dir_all(&self.0).unwrap();
            }
        }
        let pid = std::process::id();
        let parent = std::env::temp_dir()
            .canonicalize()
            .unwrap()
            .join(format!("herdr-observer-activation-{pid}"));
        DirBuilder::new().mode(0o700).create(&parent).unwrap();
        let fixture = Fixture(parent);
        let target = fixture.0.join(format!("session-{}", "a".repeat(64)));
        let id = "00000000-0000-4000-8000-000000000000";
        fs::create_dir(&target).unwrap();
        assert_eq!(
            publish(&target, id).unwrap_err().kind(),
            io::ErrorKind::AlreadyExists
        );
        assert_eq!(fs::read_dir(&target).unwrap().count(), 0);
        fs::remove_dir(&target).unwrap();

        publish(&target, id).unwrap();
        let owner = target.join(format!("{pid}-{id}"));
        let first = fs::read_to_string(&owner).unwrap();
        #[cfg(target_os = "macos")]
        assert_eq!(first, format!("{{\"pid\":{pid},\"id\":\"{id}\"}}"));
        #[cfg(target_os = "linux")]
        {
            let (_, before) = crate::platform::Process::open(pid as i32).unwrap();
            let (boot, ticks) = before
                .birth
                .strip_prefix("linux:")
                .unwrap()
                .split_once(':')
                .unwrap();
            assert_eq!(
                first,
                format!(
                    "{{\"pid\":{pid},\"id\":\"{id}\",\"linuxBirth\":{{\"bootId\":\"{boot}\",\"startTicks\":\"{ticks}\"}}}}"
                )
            );
        }
        assert_eq!(
            publish(&target, id).unwrap_err().kind(),
            io::ErrorKind::AlreadyExists
        );
        assert_eq!(fs::read_to_string(owner).unwrap(), first);
        assert_eq!(fs::read_dir(&fixture.0).unwrap().count(), 1);
    }
}
