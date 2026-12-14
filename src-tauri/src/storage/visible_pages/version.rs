//! A file ID and a change signal are rejection filters, never content proofs.
use super::super::views::{fingerprint, Fingerprint};
use super::super::{paths, StorageResult};
use serde::{Deserialize, Serialize};
use std::{fs::File, path::Path};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(in crate::storage) struct DiskVersion {
    pub fingerprint: Fingerprint,
    identity: Option<Identity>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Identity {
    volume: u64,
    id: [u8; 16],
    written: i64,
    changed: i64,
}

impl DiskVersion {
    pub fn read(file: &File) -> StorageResult<Self> {
        Ok(Self {
            fingerprint: fingerprint(&file.metadata()?),
            identity: identity(file),
        })
    }

    pub fn identified(&self) -> bool {
        self.identity.is_some()
    }

    pub fn matches(&self, path: &Path, file: &File) -> bool {
        paths::assert_no_links(path, false).is_ok()
            && std::fs::metadata(path).is_ok_and(|meta| fingerprint(&meta) == self.fingerprint)
            && Self::read(file).is_ok_and(|current| current == *self)
            && still_named(path, file)
    }

    pub fn published(path: &Path) -> Option<Self> {
        let file = paths::open_file(path, false).ok()?;
        Self::read(&file).ok()
    }
}

#[cfg(windows)]
fn identity(file: &File) -> Option<Identity> {
    use std::os::windows::io::AsRawHandle;
    use windows::Win32::{
        Foundation::HANDLE,
        Storage::FileSystem::{
            FileBasicInfo, FileIdInfo, GetFileInformationByHandleEx, FILE_BASIC_INFO, FILE_ID_INFO,
        },
    };
    let handle = HANDLE(file.as_raw_handle());
    let mut id = FILE_ID_INFO::default();
    let mut times = FILE_BASIC_INFO::default();
    // Both buffers have the type and capacity required by their information class.
    unsafe {
        GetFileInformationByHandleEx(
            handle,
            FileIdInfo,
            std::ptr::from_mut(&mut id).cast(),
            std::mem::size_of_val(&id) as u32,
        )
        .ok()?;
        GetFileInformationByHandleEx(
            handle,
            FileBasicInfo,
            std::ptr::from_mut(&mut times).cast(),
            std::mem::size_of_val(&times) as u32,
        )
        .ok()?;
    }
    (id.FileId.Identifier != [0; 16] && times.ChangeTime != 0).then_some(Identity {
        volume: id.VolumeSerialNumber,
        id: id.FileId.Identifier,
        written: times.LastWriteTime,
        changed: times.ChangeTime,
    })
}

#[cfg(windows)]
fn still_named(path: &Path, file: &File) -> bool {
    use std::os::windows::{ffi::OsStringExt, io::AsRawHandle};
    use windows::Win32::{
        Foundation::HANDLE,
        Storage::FileSystem::{
            FileStandardInfo, GetFileInformationByHandleEx, GetFinalPathNameByHandleW,
            FILE_NAME_NORMALIZED, FILE_STANDARD_INFO,
        },
    };
    let handle = HANDLE(file.as_raw_handle());
    let mut info = FILE_STANDARD_INFO::default();
    let mut name = vec![0u16; path.as_os_str().len() + 16];
    // A replaced file can remain readable on the old handle. Check both detach
    // and rename without acquiring another document read handle.
    let count = unsafe {
        if GetFileInformationByHandleEx(
            handle,
            FileStandardInfo,
            std::ptr::from_mut(&mut info).cast(),
            std::mem::size_of_val(&info) as u32,
        )
        .is_err()
            || info.DeletePending
        {
            return false;
        }
        GetFinalPathNameByHandleW(handle, &mut name, FILE_NAME_NORMALIZED) as usize
    };
    if count == 0 || count >= name.len() {
        return false;
    }
    let name = std::ffi::OsString::from_wide(&name[..count]);
    dunce::simplified(Path::new(&name)) == dunce::simplified(path)
}

#[cfg(unix)]
fn identity(file: &File) -> Option<Identity> {
    use std::os::unix::fs::MetadataExt;
    let info = file.metadata().ok()?;
    Some(Identity {
        volume: info.dev(),
        id: u128::from(info.ino()).to_le_bytes(),
        written: info
            .mtime()
            .wrapping_mul(1_000_000_000)
            .wrapping_add(info.mtime_nsec()),
        changed: info
            .ctime()
            .wrapping_mul(1_000_000_000)
            .wrapping_add(info.ctime_nsec()),
    })
}

#[cfg(unix)]
fn still_named(path: &Path, file: &File) -> bool {
    use std::os::unix::fs::MetadataExt;
    let (Ok(current), Ok(open)) = (std::fs::metadata(path), file.metadata()) else {
        return false;
    };
    current.dev() == open.dev() && current.ino() == open.ino()
}
