use super::{StorageError, StorageResult};
use std::fs::{self, File, Metadata, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Component, Path, PathBuf};
use tempfile::{Builder, NamedTempFile};

#[cfg(windows)]
use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
#[cfg(windows)]
use windows::Win32::Storage::FileSystem::{
    FILE_ATTRIBUTE_HIDDEN, FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_BACKUP_SEMANTICS,
    FILE_FLAG_OPEN_REPARSE_POINT, FILE_LIST_DIRECTORY, FILE_SHARE_DELETE, FILE_SHARE_READ,
    FILE_SHARE_WRITE,
};

pub(super) fn is_text(path: &Path) -> bool {
    path.extension()
        .and_then(|value| value.to_str())
        .is_some_and(|value| {
            matches!(
                value.to_ascii_lowercase().as_str(),
                "md" | "markdown" | "mdown" | "mkd" | "txt" | "mmd" | "mermaid" | "html" | "htm"
            )
        })
}

pub(super) fn is_xmind(path: &Path) -> bool {
    path.extension()
        .and_then(|value| value.to_str())
        .is_some_and(|extension| extension.eq_ignore_ascii_case("xmind"))
}

pub(super) fn is_document(path: &Path) -> bool {
    is_text(path) || is_xmind(path)
}

pub(super) fn valid_component(name: &str) -> bool {
    if name.is_empty()
        || name.ends_with(['.', ' '])
        || name.chars().any(|ch| {
            ch <= '\u{1f}' || matches!(ch, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*')
        })
    {
        return false;
    }
    let stem = name
        .split('.')
        .next()
        .unwrap_or_default()
        .trim_end()
        .to_ascii_uppercase();
    if matches!(
        stem.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) {
        return false;
    }
    !stem
        .strip_prefix("COM")
        .or_else(|| stem.strip_prefix("LPT"))
        .is_some_and(|port| {
            matches!(
                port,
                "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
            )
        })
}

pub(super) fn path_string(path: &Path) -> StorageResult<String> {
    path.to_str()
        .map(str::to_owned)
        .ok_or_else(|| StorageError::invalid("路径包含无法显示的字符。"))
}

pub(super) fn name(path: &Path) -> StorageResult<String> {
    path.file_name()
        .and_then(|name| name.to_str())
        .map(str::to_owned)
        .ok_or_else(|| StorageError::invalid("路径缺少有效的文件名。"))
}

pub(super) fn validate_absolute(path: &Path) -> StorageResult<()> {
    let invalid = || StorageError::invalid("无效的文件路径。");
    if !path.is_absolute() || path.to_str().is_none() {
        return Err(invalid());
    }
    for component in path.components() {
        match component {
            Component::Normal(value) if !value.to_str().is_some_and(valid_component) => {
                return Err(invalid())
            }
            Component::ParentDir => return Err(invalid()),
            #[cfg(windows)]
            Component::Prefix(value) => {
                use std::path::Prefix;
                if !matches!(
                    value.kind(),
                    Prefix::Disk(_)
                        | Prefix::VerbatimDisk(_)
                        | Prefix::UNC(..)
                        | Prefix::VerbatimUNC(..)
                ) {
                    return Err(invalid());
                }
            }
            _ => {}
        }
    }
    Ok(())
}

pub(super) fn link(metadata: &Metadata) -> bool {
    #[cfg(windows)]
    if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT.0 != 0 {
        return true;
    }
    metadata.file_type().is_symlink()
}

pub(super) fn hidden(path: &Path, metadata: &Metadata) -> bool {
    #[cfg(windows)]
    if metadata.file_attributes() & FILE_ATTRIBUTE_HIDDEN.0 != 0 {
        return true;
    }
    #[cfg(not(windows))]
    let _ = metadata;
    path.file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| name.starts_with('.'))
}

fn no_link(metadata: &Metadata) -> StorageResult<()> {
    if link(metadata) {
        return Err(StorageError::invalid(
            "不能通过符号链接、目录联接或其他重解析点访问文件。",
        ));
    }
    Ok(())
}

pub(super) fn assert_no_links(path: &Path, allow_missing: bool) -> StorageResult<()> {
    validate_absolute(path)?;
    let mut current = PathBuf::new();
    for component in path.components() {
        current.push(component.as_os_str());
        if matches!(component, Component::Prefix(_)) {
            continue;
        }
        match fs::symlink_metadata(&current) {
            Ok(metadata) => no_link(&metadata)?,
            Err(error) if allow_missing && error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }
    }
    Ok(())
}

pub(super) fn canonical_directory(path: &Path) -> StorageResult<PathBuf> {
    assert_no_links(path, false)?;
    let path = dunce::canonicalize(path)?;
    if !fs::metadata(&path)?.is_dir() {
        return Err(StorageError::invalid("请选择文件夹。"));
    }
    Ok(path)
}

pub(super) fn ensure_directory(path: &Path) -> StorageResult<PathBuf> {
    assert_no_links(path, true)?;
    fs::create_dir_all(path)?;
    canonical_directory(path)
}

pub(super) fn canonical_file(path: &Path, allow_missing: bool) -> StorageResult<PathBuf> {
    let parent = path
        .parent()
        .ok_or_else(|| StorageError::invalid("无效的文件路径。"))?;
    let file_name = path
        .file_name()
        .ok_or_else(|| StorageError::invalid("无效的文件路径。"))?;
    assert_no_links(path, allow_missing)?;
    match fs::symlink_metadata(path) {
        Ok(metadata) => {
            no_link(&metadata)?;
            if !metadata.is_file() {
                return Err(StorageError::invalid("所选路径不是文件。"));
            }
            Ok(dunce::canonicalize(path)?)
        }
        Err(error) if allow_missing && error.kind() == io::ErrorKind::NotFound => {
            Ok(canonical_directory(parent)?.join(file_name))
        }
        Err(error) => Err(error.into()),
    }
}

// Resolve relative image components without erasing the identity of a traversed junction.
pub(super) fn resolve_relative(base: &Path, path: &Path) -> StorageResult<PathBuf> {
    let mut resolved = base.to_owned();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::Normal(value) => resolved.push(value),
            Component::ParentDir => {
                assert_no_links(&resolved, false)?;
                if !resolved.pop() {
                    return Err(StorageError::invalid("无效的图片路径。"));
                }
            }
            _ => return Err(StorageError::invalid("无效的图片路径。")),
        }
    }
    validate_absolute(&resolved)?;
    Ok(resolved)
}

pub(super) fn open_file(path: &Path, stable: bool) -> StorageResult<File> {
    assert_no_links(path, false)?;
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT.0);
        if stable {
            options.share_mode((FILE_SHARE_READ | FILE_SHARE_DELETE).0);
        }
    }
    #[cfg(not(windows))]
    let _ = stable;
    let file = options.open(path)?;
    let metadata = file.metadata()?;
    no_link(&metadata)?;
    if !metadata.is_file() {
        return Err(StorageError::invalid("所选路径不是文件。"));
    }
    Ok(file)
}

// Hold the Windows directory handles until publication so a parent cannot be
// moved out from under the temporary or final name.
pub(super) fn pin_parent(path: &Path) -> StorageResult<Vec<File>> {
    let parent = path
        .parent()
        .ok_or_else(|| StorageError::invalid("无效的目标路径。"))?;
    assert_no_links(parent, false)?;
    #[cfg(windows)]
    {
        let mut handles = Vec::new();
        let mut current = PathBuf::new();
        for component in parent.components() {
            current.push(component.as_os_str());
            if !matches!(component, Component::Normal(_)) {
                continue;
            }
            let handle = OpenOptions::new()
                .access_mode(FILE_LIST_DIRECTORY.0)
                .custom_flags((FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT).0)
                .share_mode((FILE_SHARE_READ | FILE_SHARE_WRITE).0)
                .open(&current)?;
            let metadata = handle.metadata()?;
            no_link(&metadata)?;
            if !metadata.is_dir() {
                return Err(StorageError::invalid("目标的上级路径不是文件夹。"));
            }
            handles.push(handle);
        }
        Ok(handles)
    }
    #[cfg(not(windows))]
    Ok(Vec::new())
}

pub(super) fn read_bounded(file: &File, max: usize, message: &str) -> StorageResult<Vec<u8>> {
    read_bounded_with_prefix(file, max, message, None::<fn(&[u8], u64)>)
}

pub(super) fn read_bounded_with_prefix(
    file: &File,
    max: usize,
    message: &str,
    on_prefix: Option<impl FnOnce(&[u8], u64)>,
) -> StorageResult<Vec<u8>> {
    let size = file.metadata()?.len();
    if size > max as u64 {
        return Err(StorageError::invalid(message));
    }
    let mut bytes = Vec::with_capacity(size as usize);
    let mut input = file.take(max as u64 + 1);
    if let Some(on_prefix) = on_prefix {
        input.by_ref().take(size.min(4096)).read_to_end(&mut bytes)?;
        on_prefix(&bytes, size);
    }
    input.read_to_end(&mut bytes)?;
    if bytes.len() > max {
        return Err(StorageError::invalid(message));
    }
    Ok(bytes)
}

fn stage_with(
    path: &Path,
    write: impl FnOnce(&mut File) -> StorageResult<()>,
) -> StorageResult<NamedTempFile> {
    let directory = fs::canonicalize(
        path.parent()
            .ok_or_else(|| StorageError::invalid("无效的目标路径。"))?,
    )?;
    let mut temporary = Builder::new()
        .prefix(".inkstone-")
        .suffix(".tmp")
        .tempfile_in(directory)?;
    write(temporary.as_file_mut())?;
    temporary.as_file().sync_all()?;
    Ok(temporary)
}

pub(super) fn stage(path: &Path, bytes: &[u8]) -> StorageResult<NamedTempFile> {
    stage_with(path, |file| {
        file.write_all(bytes)?;
        Ok(())
    })
}

pub(super) fn publish(temporary: NamedTempFile, path: &Path, replace: bool) -> StorageResult<()> {
    let parent = path
        .parent()
        .ok_or_else(|| StorageError::invalid("无效的目标路径。"))?;
    let name = path
        .file_name()
        .ok_or_else(|| StorageError::invalid("无效的目标路径。"))?;
    let destination = fs::canonicalize(parent)?.join(name);
    // Close the writable handle before publication. The TempPath still cleans up on error.
    let temp_path = temporary.into_temp_path();
    let result = if replace {
        temp_path.persist(destination)
    } else {
        temp_path.persist_noclobber(destination)
    };
    result.map_err(|error| error.error.into())
}

#[cfg(windows)]
pub(super) fn replace_open_file<T>(
    temporary: NamedTempFile,
    path: &Path,
    verify: impl FnOnce() -> StorageResult<T>,
) -> StorageResult<()> {
    use std::mem::size_of;
    use std::os::windows::{ffi::OsStrExt, io::AsRawHandle};
    use windows::{
        core::PCWSTR,
        Win32::{
            Foundation::HANDLE,
            Storage::FileSystem::{
                FileRenameInfoEx, SetFileAttributesW, SetFileInformationByHandle, DELETE,
                FILE_ATTRIBUTE_NORMAL, FILE_READ_ATTRIBUTES, FILE_RENAME_INFO, FILE_RENAME_INFO_0,
            },
        },
    };
    // Windows FILE_RENAME_INFORMATION flags from the SDK. POSIX replacement
    // permits the old read handles to stay open without allowing ordinary writes.
    const REPLACE_EXISTING: u32 = 1;
    const POSIX_SEMANTICS: u32 = 2;
    let temp_path = temporary.into_temp_path();
    let temp_name: Vec<u16> = temp_path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    // temp_name is NUL-terminated and identifies the exclusively staged file.
    unsafe { SetFileAttributesW(PCWSTR(temp_name.as_ptr()), FILE_ATTRIBUTE_NORMAL) }
        .map_err(|_| io::Error::last_os_error())?;
    let staged = OpenOptions::new()
        .access_mode((DELETE | FILE_READ_ATTRIBUTES).0)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT.0)
        .open(&temp_path)?;
    no_link(&staged.metadata()?)?;
    let parent = path
        .parent()
        .ok_or_else(|| StorageError::invalid("无效的目标路径。"))?;
    let name = path
        .file_name()
        .ok_or_else(|| StorageError::invalid("无效的目标路径。"))?;
    let target = fs::canonicalize(parent)?.join(name);
    let target: Vec<u16> = target.as_os_str().encode_wide().collect();
    let offset = std::mem::offset_of!(FILE_RENAME_INFO, FileName);
    let size = (offset + (target.len() + 1) * size_of::<u16>()).max(size_of::<FILE_RENAME_INFO>());
    let mut data = vec![0u64; size.div_ceil(size_of::<u64>())];
    // The u64 allocation aligns the C header and leaves room for the UTF-16 name and terminator.
    unsafe {
        let info = data.as_mut_ptr().cast::<FILE_RENAME_INFO>();
        (*info).Anonymous = FILE_RENAME_INFO_0 {
            Flags: REPLACE_EXISTING | POSIX_SEMANTICS,
        };
        (*info).RootDirectory = HANDLE::default();
        (*info).FileNameLength = (target.len() * size_of::<u16>()) as u32;
        let filename = data.as_mut_ptr().cast::<u8>().add(offset).cast::<u16>();
        std::ptr::copy_nonoverlapping(target.as_ptr(), filename, target.len());
    }
    let _verified = verify()?;
    // The staged file handle and rename buffer remain valid for the system call.
    unsafe {
        SetFileInformationByHandle(
            HANDLE(staged.as_raw_handle()),
            FileRenameInfoEx,
            data.as_ptr().cast(),
            size as u32,
        )
    }
    .map_err(|_| io::Error::last_os_error())?;
    Ok(())
}

#[cfg(not(windows))]
pub(super) fn replace_open_file<T>(
    temporary: NamedTempFile,
    path: &Path,
    verify: impl FnOnce() -> StorageResult<T>,
) -> StorageResult<()> {
    let _verified = verify()?;
    publish(temporary, path, true)
}

pub(super) fn write_atomic_with(
    path: &Path,
    replace: bool,
    write: impl FnOnce(&mut File) -> StorageResult<()>,
) -> StorageResult<()> {
    let _parents = pin_parent(path)?;
    assert_no_links(path, true)?;
    let temporary = stage_with(path, write)?;
    assert_no_links(path, true)?;
    publish(temporary, path, replace)
}

pub(super) fn write_atomic(path: &Path, bytes: &[u8], replace: bool) -> StorageResult<()> {
    write_atomic_with(path, replace, |file| {
        file.write_all(bytes)?;
        Ok(())
    })
}
