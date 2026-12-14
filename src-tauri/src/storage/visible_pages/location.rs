//! Only the private leaf is trusted. Never repair, chmod or take ownership of
//! an existing directory. A missing, remote or unverifiable location is a miss.
use super::{files, paths, PageStore};
use std::fs::{self, File};
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

pub(super) struct Location {
    pub directory: PathBuf,
    pub created: bool,
    user: platform::User,
    _pinned: Vec<File>,
}

impl Location {
    pub fn open(store: &PageStore, create: bool) -> Option<Self> {
        #[cfg(not(test))]
        let program = std::env::current_exe().ok()?.parent()?.to_owned();
        #[cfg(test)]
        let program = store.profile.join("synthetic-program");
        let program = dunce::simplified(&program);
        paths::assert_no_links(program, false).ok()?;
        if !platform::local(program) || !platform::writable(program) {
            return None;
        }
        let user = platform::User::current()?;
        let mut identity = user.key().to_vec();
        identity.push(0);
        identity.extend_from_slice(paths::path_string(&store.profile).ok()?.as_bytes());
        let name = files::digest(&identity);
        let mut directory = program.to_owned();
        let mut created = false;
        for part in ["cache", "visible-pages", &name] {
            directory.push(part);
            if !create {
                // The final pin below validates every ancestor in order.
                continue;
            }
            let _parent = paths::pin_parent(&directory).ok()?;
            match fs::symlink_metadata(&directory) {
                Ok(metadata) if metadata.is_dir() && !paths::link(&metadata) => (),
                Err(error) if create && error.kind() == ErrorKind::NotFound => {
                    if part == name {
                        user.create(&directory)?;
                        created = true;
                    } else {
                        fs::create_dir(&directory).ok()?;
                    }
                }
                _ => return None,
            }
            paths::assert_no_links(&directory, false).ok()?;
        }
        let pinned = paths::pin_parent(&directory.join("record")).ok()?;
        if !user.private(&directory, true) || !platform::writable(&directory) {
            return None;
        }
        Some(Self {
            directory,
            created,
            user,
            _pinned: pinned,
        })
    }

    pub fn record(&self, key: &str) -> PathBuf {
        self.directory.join(format!("{key}.json"))
    }

    pub fn stage(&self, bytes: &[u8]) -> Option<tempfile::NamedTempFile> {
        use std::io::Write;
        let mut file = tempfile::Builder::new()
            .prefix(".inkstone-page-")
            .suffix(".tmp")
            .rand_bytes(16)
            .tempfile_in(&self.directory)
            .ok()?;
        // Check the actual inherited permissions before writing any plaintext.
        if !self.regular(file.path()) {
            return None;
        }
        file.write_all(bytes).ok()?;
        file.as_file().sync_all().ok()?;
        Some(file)
    }

    pub fn regular(&self, file: &Path) -> bool {
        paths::assert_no_links(file, false).is_ok()
            && fs::symlink_metadata(file).is_ok_and(|m| m.is_file() && !m.permissions().readonly())
            && self.user.private(file, false)
    }
}

#[cfg(windows)]
mod platform {
    use std::{
        fs::OpenOptions,
        mem::size_of,
        os::windows::{ffi::OsStrExt, fs::OpenOptionsExt, io::AsRawHandle},
        path::Path,
    };
    use windows::{
        core::{BOOL, PCWSTR},
        Win32::{Foundation::HANDLE, Security::*, Storage::FileSystem::*},
    };

    fn wide(path: &Path) -> Vec<u16> {
        path.as_os_str().encode_wide().chain([0]).collect()
    }

    pub(super) fn local(path: &Path) -> bool {
        let Some(root) = path.ancestors().last() else {
            return false;
        };
        // Fixed and removable local drives only. ACL verification below also
        // rejects filesystems without persistent per-user permissions.
        matches!(unsafe { GetDriveTypeW(PCWSTR(wide(root).as_ptr())) }, 2 | 3)
    }

    pub(super) fn writable(path: &Path) -> bool {
        if !path
            .metadata()
            .is_ok_and(|m| m.is_dir() && !m.permissions().readonly())
        {
            return false;
        }
        OpenOptions::new()
            .access_mode((FILE_ADD_FILE | FILE_ADD_SUBDIRECTORY).0)
            .custom_flags((FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT).0)
            .share_mode((FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE).0)
            .open(path)
            .is_ok()
    }

    pub(super) struct User(Vec<u64>);
    impl User {
        pub fn current() -> Option<Self> {
            // GetCurrentProcessToken() in winnt.h is a non-owning pseudo
            // handle. TOKEN_USER and its SID remain in this aligned buffer.
            let token = HANDLE((-4isize) as *mut _);
            let mut data = vec![0u64; 32];
            let mut length = 0;
            unsafe {
                GetTokenInformation(
                    token,
                    TokenUser,
                    Some(data.as_mut_ptr().cast()),
                    (data.len() * size_of::<u64>()) as u32,
                    &mut length,
                )
                .ok()?;
                let user = Self(data);
                IsValidSid(user.sid()).as_bool().then_some(user)
            }
        }
        fn sid(&self) -> PSID {
            // `current` only returns a successful TokenUser result.
            unsafe { (*self.0.as_ptr().cast::<TOKEN_USER>()).User.Sid }
        }
        pub fn key(&self) -> &[u8] {
            let sid = self.sid();
            unsafe { std::slice::from_raw_parts(sid.0.cast(), GetLengthSid(sid) as usize) }
        }
        pub fn create(&self, directory: &Path) -> Option<()> {
            let mut data = [0u64; 32];
            let acl = data.as_mut_ptr().cast::<ACL>();
            let mut descriptor = SECURITY_DESCRIPTOR::default();
            let sd = PSECURITY_DESCRIPTOR(std::ptr::from_mut(&mut descriptor).cast());
            // All backing memory outlives the synchronous CreateDirectoryW.
            unsafe {
                InitializeAcl(acl, size_of::<[u64; 32]>() as u32, ACL_REVISION).ok()?;
                AddAccessAllowedAceEx(
                    acl,
                    ACL_REVISION,
                    CONTAINER_INHERIT_ACE | OBJECT_INHERIT_ACE,
                    FILE_ALL_ACCESS.0,
                    self.sid(),
                )
                .ok()?;
                InitializeSecurityDescriptor(sd, 1).ok()?;
                SetSecurityDescriptorControl(sd, SE_DACL_PROTECTED, SE_DACL_PROTECTED).ok()?;
                SetSecurityDescriptorOwner(sd, Some(self.sid()), false).ok()?;
                SetSecurityDescriptorDacl(sd, true, Some(acl), false).ok()?;
                let attributes = SECURITY_ATTRIBUTES {
                    nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
                    lpSecurityDescriptor: sd.0,
                    bInheritHandle: BOOL(0),
                };
                CreateDirectoryW(PCWSTR(wide(directory).as_ptr()), Some(&attributes)).ok()
            }
        }
        pub fn private(&self, path: &Path, directory: bool) -> bool {
            if !directory {
                let Ok(file) = OpenOptions::new()
                    .access_mode(FILE_READ_ATTRIBUTES.0)
                    .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT.0)
                    .open(path)
                else {
                    return false;
                };
                let mut info = BY_HANDLE_FILE_INFORMATION::default();
                // A second name may bypass the privacy or eviction boundary.
                if unsafe { GetFileInformationByHandle(HANDLE(file.as_raw_handle()), &mut info) }
                    .is_err()
                    || info.nNumberOfLinks != 1
                    || info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT.0 != 0
                {
                    return false;
                }
            }
            let mut data = [0u64; 512];
            let descriptor = PSECURITY_DESCRIPTOR(data.as_mut_ptr().cast());
            let mut length = 0;
            let mut defaulted = BOOL(0);
            let mut present = BOOL(0);
            let mut owner = PSID::default();
            let mut acl = std::ptr::null_mut();
            let mut ace = std::ptr::null_mut();
            // Accept only the single standard allow ACE we create and its
            // inherited form. Pointers belong to the checked descriptor.
            unsafe {
                if !GetFileSecurityW(
                    PCWSTR(wide(path).as_ptr()),
                    OWNER_SECURITY_INFORMATION.0 | DACL_SECURITY_INFORMATION.0,
                    Some(descriptor),
                    size_of::<[u64; 512]>() as u32,
                    &mut length,
                )
                .as_bool()
                    || !IsValidSecurityDescriptor(descriptor).as_bool()
                    || GetSecurityDescriptorOwner(descriptor, &mut owner, &mut defaulted).is_err()
                    || owner.is_invalid()
                    || EqualSid(owner, self.sid()).is_err()
                    || GetSecurityDescriptorDacl(descriptor, &mut present, &mut acl, &mut defaulted)
                        .is_err()
                    || !present.as_bool()
                    || acl.is_null()
                    || !IsValidAcl(acl).as_bool()
                    || (*acl).AceCount != 1
                    || GetAce(acl, 0, &mut ace).is_err()
                    || ace.is_null()
                {
                    return false;
                }
                let mut control = 0;
                let mut revision = 0;
                if directory
                    && (GetSecurityDescriptorControl(descriptor, &mut control, &mut revision)
                        .is_err()
                        || control & SE_DACL_PROTECTED.0 == 0)
                {
                    return false;
                }
                let header = &*ace.cast::<ACE_HEADER>();
                if header.AceType != 0
                    || u32::from(header.AceSize) != 8 + GetLengthSid(self.sid())
                    || (directory && header.AceFlags != 3)
                {
                    return false;
                }
                let allowed = ace.cast::<ACCESS_ALLOWED_ACE>();
                let sid = PSID(std::ptr::addr_of_mut!((*allowed).SidStart).cast());
                (*allowed).Mask == FILE_ALL_ACCESS.0
                    && IsValidSid(sid).as_bool()
                    && EqualSid(sid, self.sid()).is_ok()
            }
        }
    }
}

#[cfg(unix)]
mod platform {
    use std::{
        fs,
        os::unix::fs::{DirBuilderExt, MetadataExt},
        path::Path,
    };
    unsafe extern "C" {
        fn geteuid() -> u32;
    }
    pub(super) struct User([u8; 4]);
    pub(super) fn local(_: &Path) -> bool {
        true
    }
    pub(super) fn writable(path: &Path) -> bool {
        path.metadata().is_ok_and(|m| {
            m.is_dir()
                && !m.permissions().readonly()
                && m.uid() == unsafe { geteuid() }
                && m.mode() & 0o200 != 0
        })
    }
    impl User {
        pub fn current() -> Option<Self> {
            Some(Self(unsafe { geteuid() }.to_le_bytes()))
        }
        pub fn key(&self) -> &[u8] {
            &self.0
        }
        pub fn create(&self, path: &Path) -> Option<()> {
            fs::DirBuilder::new().mode(0o700).create(path).ok()
        }
        pub fn private(&self, path: &Path, directory: bool) -> bool {
            path.metadata().is_ok_and(|m| {
                m.uid().to_le_bytes() == self.0
                    && m.mode() & 0o077 == 0
                    && (directory || m.nlink() == 1)
            })
        }
    }
}
