use super::{files, paths, DocumentData, FsNode, Storage, StorageError, StorageResult};
use crate::i18n;
use serde::Serialize;
use std::{
    fs, io,
    path::{Path, PathBuf},
};

const MAX_SIBLINGS: usize = 3_000;

#[derive(Default)]
pub(super) struct DisplayedDocument {
    sequence: u64,
    pub(super) path: Option<PathBuf>,
}

#[derive(Debug, Serialize)]
pub struct DocumentSiblings {
    pub directory: Option<String>,
    pub items: Vec<FsNode>,
    pub truncated: bool,
}

fn supported(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| {
            matches!(
                ext.to_ascii_lowercase().as_str(),
                "md" | "markdown" | "mdown" | "mkd" | "txt"
            )
        })
}

fn stale_document() -> StorageError {
    StorageError::invalid(i18n::text("error.siblingChanged"))
}

fn list_directory(current: &Path, show_hidden: bool) -> StorageResult<DocumentSiblings> {
    let directory = current.parent().ok_or_else(stale_document)?;
    let _parent_handles = paths::pin_parent(current)?;
    let mut result = DocumentSiblings {
        directory: Some(paths::path_string(directory)?),
        items: Vec::new(),
        truncated: false,
    };
    for entry in fs::read_dir(directory)? {
        let entry = entry?;
        let entry_path = entry.path();
        if entry_path == current || !supported(&entry_path) {
            continue;
        }
        let name = entry.file_name();
        let Some(name) = name
            .to_str()
            .filter(|name| !name.contains(".inkstone-") && paths::valid_component(name))
        else {
            continue;
        };
        let metadata = match fs::symlink_metadata(&entry_path) {
            Ok(metadata) => metadata,
            Err(error)
                if matches!(
                    error.kind(),
                    io::ErrorKind::NotFound | io::ErrorKind::PermissionDenied
                ) =>
            {
                continue
            }
            Err(error) => return Err(error.into()),
        };
        if !metadata.is_file()
            || paths::link(&metadata)
            || (!show_hidden && paths::hidden(&entry_path, &metadata))
        {
            continue;
        }
        if result.items.len() == MAX_SIBLINGS {
            result.truncated = true;
            break;
        }
        result.items.push(FsNode {
            name: name.to_owned(),
            path: paths::path_string(&entry_path)?,
            relative_path: name.to_owned(),
            kind: "file",
            children: None,
            preview_eligible: super::preview::eligible(&entry_path, metadata.len()),
        });
    }
    result
        .items
        .sort_by(|left, right| files::compare_names(&left.name, &right.name));
    Ok(result)
}

impl Storage {
    pub fn document_siblings(
        &self,
        displayed: Option<&Path>,
        sequence: u64,
    ) -> StorageResult<DocumentSiblings> {
        let (current, show_hidden) = {
            let mut state = self.lock()?;
            if sequence < state.displayed_document.sequence {
                return Err(stale_document());
            }
            state.displayed_document = DisplayedDocument {
                sequence,
                path: None,
            };
            let current = displayed
                .map(|path| {
                    let canonical = state.authorize(path, false)?;
                    if !state.opened_paths.contains(&canonical) {
                        return Err(stale_document());
                    }
                    Ok(canonical)
                })
                .transpose()?;
            state.displayed_document.path.clone_from(&current);
            (current, state.profile.flag("showHiddenFiles"))
        };
        match current {
            Some(path) => list_directory(&path, show_hidden),
            None => Ok(DocumentSiblings {
                directory: None,
                items: Vec::new(),
                truncated: false,
            }),
        }
    }

    pub fn open_sibling(&self, displayed: &Path, target: &Path) -> StorageResult<DocumentData> {
        self.open_sibling_with_body(displayed, target, None)
    }

    pub(crate) fn open_sibling_with_body(
        &self,
        displayed: &Path,
        target: &Path,
        on_body: Option<files::DocumentBodyProgress>,
    ) -> StorageResult<DocumentData> {
        let current = {
            let state = self.lock()?;
            let current = state.authorize(displayed, false)?;
            if state.displayed_document.path.as_ref() != Some(&current) {
                return Err(stale_document());
            }
            current
        };
        let _parent_handles = paths::pin_parent(&current)?;
        let selected = files::document_path(target, false)?;
        if selected == current || selected.parent() != current.parent() || !supported(&selected) {
            return Err(StorageError::invalid(i18n::text(
                "error.siblingNotDocument",
            )));
        }
        // Reading and decoding must succeed before the selected file gets a grant.
        let (document, baseline) = files::read_document_with_body(&selected, None, on_body)?;
        let mut state = self.lock()?;
        if state.displayed_document.path.as_ref() != Some(&current) || !state.permitted(&current) {
            return Err(stale_document());
        }
        state.grants.insert(selected.clone());
        state.cache(selected, baseline);
        Ok(document)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn siblings_are_listed_without_grants_and_only_the_selected_file_is_opened() -> StorageResult<()>
    {
        let temp = tempfile::tempdir()?;
        let workspace = temp.path().join("workspace");
        let external = temp.path().join("中文 目录");
        fs::create_dir(&workspace)?;
        fs::create_dir_all(external.join("nested"))?;
        let storage = Storage::open(&temp.path().join("profile"), Some(&workspace))?;
        let original = external.join("current.md");
        let second = external.join("chapter 2.TXT");
        let third = external.join("chapter 10.markdown");
        let other = workspace.join("other.txt");
        let nested = external.join("nested").join("nested.txt");
        let invalid = external.join("bad.txt");
        for file in [
            &original,
            &second,
            &third,
            &other,
            &nested,
            &external.join("diagram.mmd"),
        ] {
            fs::write(file, "# Text\n")?;
        }
        fs::write(&invalid, [0x00, 0x01, 0x00, 0xff])?;
        let current = storage.grant_file(&original)?;
        assert!(storage.document_siblings(Some(&current), 1).is_err());
        storage.read_file(&current, None)?;
        let files = storage.document_siblings(Some(&current), 2)?;
        let names = files
            .items
            .iter()
            .map(|file| file.name.as_str())
            .collect::<Vec<_>>();
        assert_eq!(names.len(), 3);
        assert!(names.contains(&"chapter 2.TXT") && names.contains(&"chapter 10.markdown"));
        #[cfg(windows)]
        assert!(
            names.iter().position(|name| *name == "chapter 2.TXT")
                < names.iter().position(|name| *name == "chapter 10.markdown")
        );
        assert!(storage.read_file(&second, None).is_err());
        assert!(storage.open_sibling(&current, &other).is_err());
        assert!(storage.open_sibling(&current, &nested).is_err());
        assert!(storage.open_sibling(&current, &invalid).is_err());
        assert!(storage.authorize_file(&invalid).is_err());
        assert_eq!(
            storage.open_sibling(&current, &second)?.markdown,
            "# Text\n"
        );
        assert!(storage.read_file(&third, None).is_err());
        storage.document_siblings(None, 3)?;
        assert!(storage.document_siblings(Some(&current), 2).is_err());
        assert!(storage.open_sibling(&current, &third).is_err());
        Ok(())
    }
}
