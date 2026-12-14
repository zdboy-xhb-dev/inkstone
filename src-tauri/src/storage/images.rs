use super::{paths, ImageReference, ImageSource, Storage, StorageError, StorageResult};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use percent_encoding::{percent_decode_str, utf8_percent_encode, AsciiSet, CONTROLS};
use std::path::{Path, PathBuf};
use url::Url;

const MAX_IMAGE: usize = 8 * 1024 * 1024;
const IMAGE_ERROR: &str = "请选择 8 MiB 以内的 PNG、JPEG、GIF、WebP 或 AVIF 图片。";
const PATH_ENCODE: &AsciiSet = &CONTROLS
    .add(b' ')
    .add(b'%')
    .add(b'#')
    .add(b'?')
    .add(b'(')
    .add(b')')
    .add(b'[')
    .add(b']')
    .add(b'"')
    .add(b'\'')
    .add(b'<')
    .add(b'>')
    .add(b'`');

fn mime(path: &Path) -> Option<&'static str> {
    match path.extension()?.to_str()?.to_ascii_lowercase().as_str() {
        "png" => Some("png"),
        "jpeg" | "jpg" => Some("jpeg"),
        "gif" => Some("gif"),
        "webp" => Some("webp"),
        "avif" => Some("avif"),
        _ => None,
    }
}

fn embedded(src: &str) -> bool {
    let Some((prefix, contents)) = src.split_once(',') else {
        return false;
    };
    if !matches!(
        prefix.to_ascii_lowercase().as_str(),
        "data:image/png;base64"
            | "data:image/jpeg;base64"
            | "data:image/gif;base64"
            | "data:image/webp;base64"
            | "data:image/avif;base64"
    ) {
        return false;
    }
    !contents.is_empty()
        && contents.len() <= MAX_IMAGE.div_ceil(3) * 4
        && STANDARD
            .decode(contents)
            .is_ok_and(|bytes| bytes.len() <= MAX_IMAGE)
}

fn to_data_url(bytes: &[u8], mime: &str) -> String {
    format!("data:image/{mime};base64,{}", STANDARD.encode(bytes))
}

fn source_path(base: &Path, src: &str) -> StorageResult<Option<PathBuf>> {
    if src.is_empty() || src.starts_with("//") {
        return Ok(None);
    }
    if src
        .get(..5)
        .is_some_and(|value| value.eq_ignore_ascii_case("file:"))
    {
        let path = Url::parse(src).ok().and_then(|url| url.to_file_path().ok());
        return Ok(path);
    }
    let Ok(decoded) = percent_decode_str(src).decode_utf8() else {
        return Ok(None);
    };
    let path = Path::new(decoded.as_ref());
    if path.is_absolute() {
        Ok(Some(path.to_owned()))
    } else if decoded.contains(':') {
        Ok(None)
    } else {
        paths::resolve_relative(base, path).map(Some)
    }
}

impl Storage {
    pub fn resolve_image(&self, input: ImageSource) -> StorageResult<Option<String>> {
        let Some(document_path) = input.document_path.as_deref() else {
            return Ok(None);
        };
        if input
            .src
            .get(..5)
            .is_some_and(|value| value.eq_ignore_ascii_case("data:"))
        {
            return Ok(embedded(&input.src).then_some(input.src));
        }
        let state = self.lock()?;
        let document = state.authorize(Path::new(document_path), false)?;
        let base = document
            .parent()
            .ok_or_else(|| StorageError::invalid("文稿没有上级目录。"))?;
        let Some(selected) = source_path(base, &input.src)? else {
            return Ok(None);
        };
        let Some(mime) = mime(&selected) else {
            return Ok(None);
        };
        let path = match paths::canonical_file(&selected, false) {
            Ok(path) => path,
            Err(error) if error.is_missing() => return Ok(None),
            Err(error) => return Err(error),
        };
        if !path.starts_with(base) && !path.starts_with(&state.root) {
            return Ok(None);
        }
        let file = paths::open_file(&path, false)?;
        if file.metadata()?.len() > MAX_IMAGE as u64 {
            return Ok(None);
        }
        let bytes = paths::read_bounded(&file, MAX_IMAGE, IMAGE_ERROR)?;
        Ok(Some(to_data_url(&bytes, mime)))
    }

    pub fn pick_image(
        &self,
        document_path: Option<&Path>,
        selected: &Path,
    ) -> StorageResult<ImageReference> {
        let state = self.lock()?;
        let selected = paths::canonical_file(selected, false)?;
        let mime = mime(&selected).ok_or_else(|| StorageError::invalid(IMAGE_ERROR))?;
        let alt = paths::name(&selected)?;
        let source = paths::open_file(&selected, false)?;
        let bytes = paths::read_bounded(&source, MAX_IMAGE, IMAGE_ERROR)?;
        if state.profile.text("imageInsertAction") != "copy" {
            return Ok(ImageReference {
                src: to_data_url(&bytes, mime),
                alt,
            });
        }
        let document = state.authorize(
            document_path.ok_or_else(|| {
                StorageError::invalid("请先保存文稿，再复制到图片目录。也可在偏好中选择嵌入图片。")
            })?,
            false,
        )?;
        let base = document
            .parent()
            .ok_or_else(|| StorageError::invalid("文稿没有上级目录。"))?;
        let mut directory = base.to_owned();
        directory.extend(state.profile.text("imageFolder").split(['/', '\\']));
        let directory = paths::ensure_directory(&directory)?;
        if !directory.starts_with(base) {
            return Err(StorageError::invalid("图片目录必须位于文稿目录内。"));
        }
        let suffix = uuid::Uuid::new_v4().simple().to_string();
        let (stem, extension) = alt
            .rsplit_once('.')
            .ok_or_else(|| StorageError::invalid(IMAGE_ERROR))?;
        let stem: String = stem.chars().take(100).collect();
        let destination = directory.join(format!(
            "{stem}-{}.{}",
            &suffix[..8],
            extension.to_ascii_lowercase()
        ));
        let src = if state.profile.flag("preferRelativeImages") {
            destination
                .strip_prefix(base)
                .map_err(|_| StorageError::invalid("图片目录必须位于文稿目录内。"))?
                .iter()
                .map(|part| utf8_percent_encode(&part.to_string_lossy(), PATH_ENCODE).to_string())
                .collect::<Vec<_>>()
                .join("/")
        } else {
            Url::from_file_path(&destination)
                .map_err(|_| StorageError::invalid("无法生成本地图片链接。"))?
                .into()
        };
        paths::write_atomic(&destination, &bytes, false)?;
        Ok(ImageReference { src, alt })
    }
}
