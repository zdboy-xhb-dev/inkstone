//! Feasibility probe for the startup work in
//! `prototype/document-flow/startup-technical-note.md` (first item).
//!
//! This is an isolated integration-test target. It does not touch the product
//! entry path, Tauri commands, or UI. It compiles the production codec source
//! (`src/storage/codec.rs`) directly so the probe is checked against the real
//! BOM/UTF-8/UTF-16 rules and the real full-file decoder.
//!
//! What is proven here:
//! * A bounded first page (default 64 KiB of raw bytes) is decoded and handed
//!   back while the file cursor is still at the end of that prefix. No part of
//!   the remainder has been read from disk.
//! * Continuation reads are explicit, chunked, and stream-decoded. A multi-byte
//!   character, a UTF-16 code unit, a surrogate pair, and a CRLF split across
//!   the first-page/chunk boundary are all reassembled correctly.
//! * A read-suspension hook blocks continuation and proves no OS read happens
//!   until it is resumed.
//! * A request-generation token cancels a stale reader before it reads again.
//! * A version guard stops appending when the path is replaced/truncated/grown
//!   (identity, length, last-write time) and refuses to mix two file versions.
//!
//! Scope / known limitations (also see the test names and output):
//! * Covered encodings: BOM-marked UTF-8 / UTF-16LE / UTF-16BE, unmarked UTF-8,
//!   and the existing zero-distribution heuristic for unmarked UTF-16. Legacy
//!   multi-byte encodings (GBK, GB18030, Big5, Shift_JIS, EUC-KR, Windows-1252)
//!   deliberately stay on the existing full-read decode path.
//! * The first page is a bounded raw prefix, not a renderer-measured viewport.
//! * Version guard is checked between chunks. A same-size in-place rewrite whose
//!   last-write time does not change is not detectable without hashing/reading
//!   the unread remainder; the save-time revision hash remains authoritative. A
//!   replacement via rename can still yield the old snapshot for the chunk that
//!   was already in flight; it is stopped at the next check.
//! * Cancellation is cooperative between chunks, not preemptive inside one read.

#![allow(dead_code)]

mod i18n {
    pub fn text(key: &'static str) -> &'static str {
        key
    }
}

mod storage {
    use sha2::{Digest, Sha256};
    use std::fs::{self, File, Metadata, OpenOptions};
    use std::io::{self, Read, Seek, Write};
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::Arc;
    use std::time::{Duration, Instant, SystemTime};

    use encoding_rs::{Decoder, DecoderResult, UTF_16BE, UTF_16LE, UTF_8};

    // ---------------------------------------------------------------------
    // The only stubs needed by the production codec source below.
    // ---------------------------------------------------------------------

    #[derive(Debug)]
    pub enum StorageError {
        Invalid(String),
    }

    impl StorageError {
        pub fn invalid(message: impl Into<String>) -> Self {
            Self::Invalid(message.into())
        }
    }

    impl std::fmt::Display for StorageError {
        fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            match self {
                Self::Invalid(message) => formatter.write_str(message),
            }
        }
    }

    impl std::error::Error for StorageError {}

    pub type StorageResult<T> = Result<T, StorageError>;

    // Compile the real codec into the probe. The path is resolved relative to
    // this file's inline-module directory (tests/storage/).
    #[path = "../../src/storage/codec.rs"]
    mod codec;

    // ---------------------------------------------------------------------
    // Probe encoding layer
    // ---------------------------------------------------------------------

    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    enum ProbeEncoding {
        Utf8,
        Utf16Le,
        Utf16Be,
    }

    impl ProbeEncoding {
        fn id(self) -> &'static str {
            match self {
                Self::Utf8 => "utf8",
                Self::Utf16Le => "utf16le",
                Self::Utf16Be => "utf16be",
            }
        }

        fn decoder(self) -> Decoder {
            match self {
                Self::Utf8 => UTF_8.new_decoder_without_bom_handling(),
                Self::Utf16Le => UTF_16LE.new_decoder_without_bom_handling(),
                Self::Utf16Be => UTF_16BE.new_decoder_without_bom_handling(),
            }
        }
    }

    struct DetectedEncoding {
        encoding: ProbeEncoding,
        bom_len: usize,
    }

    fn detect_encoding(head: &[u8]) -> Result<DetectedEncoding, ProbeError> {
        // Same precedence as production codec: UTF-32 BOMs must be rejected
        // before UTF-16LE/BE BOMs because they share a prefix.
        if head.starts_with(&[0xff, 0xfe, 0x00, 0x00])
            || head.starts_with(&[0x00, 0x00, 0xfe, 0xff])
        {
            return Err(ProbeError::Unsupported("UTF-32 BOM"));
        }
        let detected = if head.starts_with(&[0xef, 0xbb, 0xbf]) {
            DetectedEncoding {
                encoding: ProbeEncoding::Utf8,
                bom_len: 3,
            }
        } else if head.starts_with(&[0xff, 0xfe]) {
            DetectedEncoding {
                encoding: ProbeEncoding::Utf16Le,
                bom_len: 2,
            }
        } else if head.starts_with(&[0xfe, 0xff]) {
            DetectedEncoding {
                encoding: ProbeEncoding::Utf16Be,
                bom_len: 2,
            }
        } else if let Some(encoding) = unmarked_utf16(head) {
            DetectedEncoding {
                encoding,
                bom_len: 0,
            }
        } else {
            DetectedEncoding {
                encoding: ProbeEncoding::Utf8,
                bom_len: 0,
            }
        };
        Ok(detected)
    }

    // Mirrors codec::unmarked_utf16, applied to the bounded head.
    fn unmarked_utf16(sample: &[u8]) -> Option<ProbeEncoding> {
        if sample.len() < 4 {
            return None;
        }
        let mut zeros = [0usize; 2];
        for (index, byte) in sample.iter().enumerate() {
            if *byte == 0 {
                zeros[index % 2] += 1;
            }
        }
        if zeros[1] > sample.len() / 5 && zeros[1] > 4 * zeros[0] {
            Some(ProbeEncoding::Utf16Le)
        } else if zeros[0] > sample.len() / 5 && zeros[0] > 4 * zeros[1] {
            Some(ProbeEncoding::Utf16Be)
        } else {
            None
        }
    }

    fn binary(text: &str) -> bool {
        text.bytes().any(|byte| matches!(byte, 0..=8 | 14..=31))
    }

    // Streaming decode. `last = false` leaves an incomplete trailing sequence in
    // the decoder's own state; `last = true` rejects it, matching production's
    // `decode_without_bom_handling_and_without_replacement`.
    fn decode_into(
        decoder: &mut Decoder,
        bytes: &[u8],
        last: bool,
        out: &mut String,
    ) -> Result<(), ProbeError> {
        let mut offset = 0usize;
        loop {
            let remaining = bytes.len() - offset;
            let mut buffer = String::with_capacity(remaining.saturating_mul(3).max(16));
            let (result, read) =
                decoder.decode_to_string_without_replacement(&bytes[offset..], &mut buffer, last);
            out.push_str(&buffer);
            offset += read;
            match result {
                DecoderResult::InputEmpty => {
                    if offset != bytes.len() {
                        return Err(ProbeError::Decode(
                            "decoder stopped before consuming all input".to_owned(),
                        ));
                    }
                    return Ok(());
                }
                DecoderResult::OutputFull => {
                    if read == 0 {
                        return Err(ProbeError::Decode(
                            "decoder made no progress with a full output buffer".to_owned(),
                        ));
                    }
                }
                DecoderResult::Malformed(_, _) => {
                    return Err(ProbeError::Decode(format!(
                        "malformed byte sequence at stream offset {offset}"
                    )));
                }
            }
        }
    }

    // ---------------------------------------------------------------------
    // Probe errors, options, generation tokens
    // ---------------------------------------------------------------------

    #[derive(Debug)]
    pub enum ProbeError {
        Io(io::Error),
        Decode(String),
        Unsupported(&'static str),
        Suspended,
        Cancelled,
        VersionChanged,
    }

    impl From<io::Error> for ProbeError {
        fn from(error: io::Error) -> Self {
            Self::Io(error)
        }
    }

    impl std::fmt::Display for ProbeError {
        fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            match self {
                Self::Io(error) => write!(formatter, "io error: {error}"),
                Self::Decode(message) => write!(formatter, "decode error: {message}"),
                Self::Unsupported(message) => write!(formatter, "unsupported: {message}"),
                Self::Suspended => formatter.write_str("continuation suspended"),
                Self::Cancelled => formatter.write_str("request generation superseded"),
                Self::VersionChanged => formatter.write_str("file version changed"),
            }
        }
    }

    impl std::error::Error for ProbeError {}

    #[derive(Clone, Copy, Debug)]
    pub struct ProbeOptions {
        pub head_bytes: usize,
        pub chunk_bytes: usize,
        pub version_guard: bool,
    }

    impl Default for ProbeOptions {
        fn default() -> Self {
            Self {
                head_bytes: 64 * 1024,
                chunk_bytes: 256 * 1024,
                version_guard: true,
            }
        }
    }

    #[derive(Clone)]
    pub struct GenerationGate {
        current: Arc<AtomicU64>,
    }

    impl GenerationGate {
        pub fn new() -> Self {
            Self {
                current: Arc::new(AtomicU64::new(1)),
            }
        }

        pub fn token(&self) -> ReaderToken {
            ReaderToken {
                current: Arc::clone(&self.current),
                epoch: self.current.load(Ordering::Acquire),
            }
        }

        pub fn supersede(&self) -> u64 {
            self.current.fetch_add(1, Ordering::AcqRel) + 1
        }

        pub fn current(&self) -> u64 {
            self.current.load(Ordering::Acquire)
        }
    }

    #[derive(Clone)]
    pub struct ReaderToken {
        current: Arc<AtomicU64>,
        epoch: u64,
    }

    impl ReaderToken {
        fn is_current(&self) -> bool {
            self.current.load(Ordering::Acquire) == self.epoch
        }

        pub fn epoch(&self) -> u64 {
            self.epoch
        }
    }

    // ---------------------------------------------------------------------
    // Version guard
    // ---------------------------------------------------------------------

    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    struct FileVersion {
        len: u64,
        identity: Option<(u64, u64)>,
        modified: Option<SystemTime>,
    }

    impl FileVersion {
        fn from_file(file: &File) -> io::Result<Self> {
            let metadata = file.metadata()?;
            Ok(Self {
                len: metadata.len(),
                identity: file_identity(file, &metadata),
                modified: metadata.modified().ok(),
            })
        }
    }

    fn version_of_path(path: &Path) -> io::Result<FileVersion> {
        FileVersion::from_file(&File::open(path)?)
    }

    #[cfg(windows)]
    fn file_identity(file: &File, _metadata: &Metadata) -> Option<(u64, u64)> {
        use std::os::windows::io::AsRawHandle;
        use windows::Win32::{
            Foundation::HANDLE,
            Storage::FileSystem::{GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION},
        };
        let mut info = BY_HANDLE_FILE_INFORMATION::default();
        // SAFETY: the live File owns a readable handle and info is correctly sized.
        unsafe { GetFileInformationByHandle(HANDLE(file.as_raw_handle()), &mut info) }.ok()?;
        Some((
            u64::from(info.dwVolumeSerialNumber),
            (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow),
        ))
    }

    #[cfg(unix)]
    fn file_identity(_file: &File, metadata: &Metadata) -> Option<(u64, u64)> {
        use std::os::unix::fs::MetadataExt;
        Some((metadata.dev(), metadata.ino()))
    }

    #[cfg(not(any(windows, unix)))]
    fn file_identity(_file: &File, _metadata: &Metadata) -> Option<(u64, u64)> {
        None
    }

    // ---------------------------------------------------------------------
    // Bounded first page + incremental reader
    // ---------------------------------------------------------------------

    pub struct FirstPage {
        pub text: String,
        pub encoding: &'static str,
        pub bom: bool,
        pub bytes_read: u64,
        pub read_calls: u64,
        pub file_len: u64,
        pub elapsed: Duration,
        pub held_back_cr: bool,
    }

    #[derive(Debug)]
    pub struct Section {
        pub text: String,
        pub bytes_read: u64,
        pub eof: bool,
    }

    pub struct FirstPageReader {
        path: PathBuf,
        file: File,
        len: u64,
        version: FileVersion,
        decoder: Decoder,
        encoding: ProbeEncoding,
        bom: bool,
        bytes_read: u64,
        read_calls: u64,
        pending_cr: bool,
        finished: bool,
        suspended: bool,
        options: ProbeOptions,
        token: ReaderToken,
    }

    impl FirstPageReader {
        pub fn bytes_read(&self) -> u64 {
            self.bytes_read
        }

        pub fn read_calls(&self) -> u64 {
            self.read_calls
        }

        pub fn file_position(&mut self) -> io::Result<u64> {
            self.file.stream_position()
        }

        pub fn encoding(&self) -> &'static str {
            self.encoding.id()
        }

        pub fn bom(&self) -> bool {
            self.bom
        }

        pub fn pending_cr(&self) -> bool {
            self.pending_cr
        }

        pub fn suspend_reads(&mut self) {
            self.suspended = true;
        }

        pub fn resume_reads(&mut self) {
            self.suspended = false;
        }

        pub fn next_section(&mut self) -> Result<Option<Section>, ProbeError> {
            self.check_generation()?;
            if self.finished {
                return Ok(None);
            }
            self.ensure_version()?;
            let remaining = self.len.saturating_sub(self.bytes_read);
            let wanted = (self.options.chunk_bytes as u64).min(remaining) as usize;
            if wanted == 0 {
                // Defensive: the caller already reached EOF through a short read.
                self.finished = true;
                return Ok(None);
            }
            if self.suspended {
                return Err(ProbeError::Suspended);
            }
            let (bytes, calls) = read_upto(&mut self.file, wanted)?;
            self.read_calls += calls;
            self.bytes_read += bytes.len() as u64;
            // Detect a replacement/truncation that happened during the read and
            // discard the chunk instead of appending mixed-version text.
            self.ensure_version()?;
            let last = self.bytes_read == self.len;
            let mut text = String::with_capacity(bytes.len().saturating_mul(2).max(16));
            decode_into(&mut self.decoder, &bytes, last, &mut text)?;
            if self.pending_cr {
                text.insert(0, '\r');
                self.pending_cr = false;
            }
            if last {
                self.finished = true;
            }
            Ok(Some(Section {
                text,
                bytes_read: bytes.len() as u64,
                eof: last,
            }))
        }

        fn check_generation(&self) -> Result<(), ProbeError> {
            if self.token.is_current() {
                Ok(())
            } else {
                Err(ProbeError::Cancelled)
            }
        }

        fn ensure_version(&self) -> Result<(), ProbeError> {
            if !self.options.version_guard {
                return Ok(());
            }
            match version_of_path(&self.path) {
                Ok(version) if version == self.version => Ok(()),
                Ok(_) => Err(ProbeError::VersionChanged),
                Err(error) if error.kind() == io::ErrorKind::NotFound => {
                    Err(ProbeError::VersionChanged)
                }
                Err(error) => Err(ProbeError::Io(error)),
            }
        }
    }

    pub fn open_first_page(
        path: &Path,
        options: ProbeOptions,
        token: ReaderToken,
    ) -> Result<(FirstPage, FirstPageReader), ProbeError> {
        if !token.is_current() {
            return Err(ProbeError::Cancelled);
        }
        let started = Instant::now();
        let mut file = File::open(path)?;
        let metadata = file.metadata()?;
        let len = metadata.len();
        let version = FileVersion::from_file(&file)?;
        let head_wanted = if len > options.head_bytes as u64 {
            options.head_bytes
        } else {
            len as usize
        };
        let (head, head_calls) = read_upto(&mut file, head_wanted)?;
        let head_read = head.len() as u64;
        let eof = head_read == len;
        let detected = detect_encoding(&head)?;
        let payload = &head[detected.bom_len..];
        let mut decoder = detected.encoding.decoder();
        let mut text = String::with_capacity(payload.len().saturating_mul(2).max(16));
        decode_into(&mut decoder, payload, eof, &mut text)?;
        if binary(&text) {
            return Err(ProbeError::Unsupported("binary content"));
        }
        // A trailing CR at the end of a bounded prefix may be the first half of
        // CRLF. Hold it back so the page never ends in a dangling carriage
        // return; the next section emits it before the following LF.
        let held_back_cr = !eof && text.ends_with('\r');
        if held_back_cr {
            text.pop();
        }
        let page = FirstPage {
            text,
            encoding: detected.encoding.id(),
            bom: detected.bom_len > 0,
            bytes_read: head_read,
            read_calls: head_calls,
            file_len: len,
            elapsed: started.elapsed(),
            held_back_cr,
        };
        let reader = FirstPageReader {
            path: path.to_path_buf(),
            file,
            len,
            version,
            decoder,
            encoding: detected.encoding,
            bom: detected.bom_len > 0,
            bytes_read: head_read,
            read_calls: head_calls,
            pending_cr: held_back_cr,
            finished: eof,
            suspended: false,
            options,
            token,
        };
        Ok((page, reader))
    }

    fn read_upto(file: &mut File, max: usize) -> io::Result<(Vec<u8>, u64)> {
        let mut bytes = vec![0u8; max];
        let mut filled = 0usize;
        let mut calls = 0u64;
        while filled < max {
            match file.read(&mut bytes[filled..]) {
                Ok(0) => {
                    calls += 1;
                    break;
                }
                Ok(read) => {
                    calls += 1;
                    filled += read;
                }
                Err(error) if error.kind() == io::ErrorKind::Interrupted => {
                    calls += 1;
                    continue;
                }
                Err(error) => return Err(error),
            }
        }
        bytes.truncate(filled);
        Ok((bytes, calls))
    }

    // ---------------------------------------------------------------------
    // Test helpers
    // ---------------------------------------------------------------------

    fn sha256(text: &str) -> [u8; 32] {
        let mut hasher = Sha256::new();
        hasher.update(text.as_bytes());
        hasher.finalize().into()
    }

    fn fixture_path(name: &str) -> (tempfile::TempDir, PathBuf) {
        let directory = tempfile::Builder::new()
            .prefix("inkstone-first-page-probe-")
            .tempdir()
            .unwrap();
        let path = directory.path().join(name);
        (directory, path)
    }

    struct ProbeRun {
        page: FirstPage,
        combined: String,
        sections: usize,
        total_read: u64,
    }

    fn run_probe(path: &Path, options: ProbeOptions) -> ProbeRun {
        let gate = GenerationGate::new();
        let (page, mut reader) = open_first_page(path, options, gate.token()).unwrap();
        let mut combined = page.text.clone();
        let mut sections = 0usize;
        while let Some(section) = reader.next_section().unwrap() {
            assert!(
                !section.text.contains('\u{fffd}'),
                "stream must not produce replacement characters"
            );
            combined.push_str(&section.text);
            sections += 1;
        }
        ProbeRun {
            page,
            combined,
            sections,
            total_read: reader.bytes_read(),
        }
    }

    fn assert_probe_matches_codec(name: &str, bytes: &[u8], head_bytes: usize) {
        let (_directory, path) = fixture_path("case.txt");
        fs::write(&path, bytes).unwrap();
        let production = codec::decode(bytes, None)
            .unwrap_or_else(|error| panic!("{name}: production codec rejected fixture: {error}"));
        let run = run_probe(
            &path,
            ProbeOptions {
                head_bytes,
                chunk_bytes: 4096,
                version_guard: true,
            },
        );
        assert_eq!(run.page.encoding, production.format.encoding.id(), "{name}");
        assert_eq!(run.page.bom, production.format.bom, "{name}");
        assert!(!run.page.text.is_empty(), "{name}: empty first page");
        if production.format.bom {
            assert!(
                !run.page.text.starts_with('\u{feff}'),
                "{name}: BOM leaked into the first page"
            );
        }
        assert!(
            !run.page.text.ends_with('\r'),
            "{name}: first page ends with a dangling CR"
        );
        assert!(
            production.text.starts_with(&run.page.text),
            "{name}: first page is not a prefix of the production decode"
        );
        assert_eq!(run.combined, production.text.as_ref(), "{name}");
        assert_eq!(run.total_read, bytes.len() as u64, "{name}");
        if head_bytes >= bytes.len() {
            assert_eq!(run.sections, 0, "{name}: head covered the whole fixture");
        } else {
            assert!(run.sections > 0, "{name}: expected at least one section");
        }
    }

    fn encode_utf16_into(text: &str, little_endian: bool, out: &mut Vec<u8>) {
        out.clear();
        for unit in text.encode_utf16() {
            if little_endian {
                out.extend_from_slice(&unit.to_le_bytes());
            } else {
                out.extend_from_slice(&unit.to_be_bytes());
            }
        }
    }

    fn utf16_bytes(text: &str, little_endian: bool) -> Vec<u8> {
        let mut bytes = Vec::new();
        bytes.extend_from_slice(if little_endian {
            &[0xff, 0xfe]
        } else {
            &[0xfe, 0xff]
        });
        let mut encoded = Vec::new();
        encode_utf16_into(text, little_endian, &mut encoded);
        bytes.extend_from_slice(&encoded);
        bytes
    }

    // Reproducible UTF-8 fixture: BOM, mixed ASCII/CJK/emoji, CRLF, exactly
    // `target_bytes` on disk, with the expected text hash accumulated while the
    // file is written.
    fn write_utf8_fixture(path: &Path, target_bytes: u64) -> (Sha256, usize, String) {
        let file = File::create(path).unwrap();
        let mut writer = io::BufWriter::new(file);
        writer.write_all(b"\xef\xbb\xbf").unwrap();
        let mut written = 3u64;
        let mut expected = Sha256::new();
        let mut expected_len = 0usize;
        let mut head_text = String::new();
        let mut index = 0usize;
        while written < target_bytes {
            let line = format!(
                "第{index:07}行 编码测试 😀 café — The quick brown fox jumps over the lazy dog. 中文内容行尾\r\n"
            );
            let line_len = line.len() as u64;
            if written + line_len > target_bytes {
                break;
            }
            writer.write_all(line.as_bytes()).unwrap();
            expected.update(line.as_bytes());
            expected_len += line.len();
            if head_text.len() < 64 * 1024 + 512 {
                head_text.push_str(&line);
            }
            written += line_len;
            index += 1;
        }
        let padding = target_bytes - written;
        let block = [b'x'; 8192];
        let mut left = padding;
        while left > 0 {
            let take = left.min(block.len() as u64) as usize;
            writer.write_all(&block[..take]).unwrap();
            expected.update(&block[..take]);
            expected_len += take;
            left -= take as u64;
        }
        writer.flush().unwrap();
        (expected, expected_len, head_text)
    }

    // Reproducible UTF-16 fixture with exact even byte length.
    fn write_utf16_fixture(
        path: &Path,
        target_bytes: u64,
        little_endian: bool,
    ) -> (Sha256, usize, String) {
        assert_eq!(target_bytes % 2, 0);
        let file = File::create(path).unwrap();
        let mut writer = io::BufWriter::new(file);
        writer
            .write_all(if little_endian {
                &[0xff, 0xfe]
            } else {
                &[0xfe, 0xff]
            })
            .unwrap();
        let mut written = 2u64;
        let mut expected = Sha256::new();
        let mut expected_len = 0usize;
        let mut head_text = String::new();
        let mut index = 0usize;
        let mut encoded = Vec::new();
        while written < target_bytes {
            let line = format!(
                "第{index:07}行 UTF-16 增量解码 😀 café CRLF 行尾\r\n"
            );
            encode_utf16_into(&line, little_endian, &mut encoded);
            let line_bytes = encoded.len() as u64;
            if written + line_bytes > target_bytes {
                break;
            }
            writer.write_all(&encoded).unwrap();
            expected.update(line.as_bytes());
            expected_len += line.len();
            if head_text.len() < 64 * 1024 + 512 {
                head_text.push_str(&line);
            }
            written += line_bytes;
            index += 1;
        }
        // Pad with ASCII 'x' code units so the file stays exactly on target and
        // the expected text remains straightforward.
        let pad_units = ((target_bytes - written) / 2) as usize;
        if pad_units > 0 {
            let padding = "x".repeat(pad_units);
            encode_utf16_into(&padding, little_endian, &mut encoded);
            writer.write_all(&encoded).unwrap();
            expected.update(padding.as_bytes());
            expected_len += padding.len();
            written += (padding.len() * 2) as u64;
        }
        writer.flush().unwrap();
        assert_eq!(written, target_bytes);
        (expected, expected_len, head_text)
    }

    // ---------------------------------------------------------------------
    // Tests
    // ---------------------------------------------------------------------

    #[test]
    fn utf8_bom_crlf_50_mib_first_page_then_incremental_decode() {
        const FIFTY_MIB: u64 = 50 * 1024 * 1024;
        const HEAD_BYTES: usize = 64 * 1024;
        let (_directory, path) = fixture_path("large-utf8.txt");
        let (expected_hasher, expected_len, expected_head) =
            write_utf8_fixture(&path, FIFTY_MIB);
        assert_eq!(fs::metadata(&path).unwrap().len(), FIFTY_MIB);

        let gate = GenerationGate::new();
        let (page, mut reader) = open_first_page(
            &path,
            ProbeOptions {
                head_bytes: HEAD_BYTES,
                chunk_bytes: 256 * 1024,
                version_guard: true,
            },
            gate.token(),
        )
        .unwrap();

        // The first page exists while only the bounded prefix has been read.
        assert!(!page.text.is_empty());
        assert_eq!(page.encoding, "utf8");
        assert!(page.bom);
        assert!(!page.text.starts_with('\u{feff}'));
        assert_eq!(page.bytes_read, HEAD_BYTES as u64);
        assert_eq!(page.read_calls, 1);
        assert_eq!(page.file_len, FIFTY_MIB);
        assert!(page.bytes_read < page.file_len);
        assert!(
            page.bytes_read < page.file_len / 100,
            "first page read too much of the 50 MiB file"
        );
        assert!(!page.text.ends_with('\r'));
        assert!(page.text.len() <= HEAD_BYTES);
        assert!(expected_head.starts_with(&page.text));
        assert_eq!(reader.bytes_read(), HEAD_BYTES as u64);
        assert_eq!(reader.read_calls(), 1);
        assert_eq!(reader.file_position().unwrap(), HEAD_BYTES as u64);

        // Suspending continuation must fail before any OS read is attempted;
        // this is the "manually hold the remaining chunks" check from the note.
        reader.suspend_reads();
        let before_read = reader.bytes_read();
        let before_calls = reader.read_calls();
        let before_position = reader.file_position().unwrap();
        match reader.next_section() {
            Err(ProbeError::Suspended) => {}
            other => panic!("expected Suspended, got {other:?}"),
        }
        assert_eq!(reader.bytes_read(), before_read);
        assert_eq!(reader.read_calls(), before_calls);
        assert_eq!(reader.file_position().unwrap(), before_position);
        reader.resume_reads();

        // Now stream the remainder incrementally.
        let stream_started = Instant::now();
        let mut streamed_hasher = Sha256::new();
        streamed_hasher.update(page.text.as_bytes());
        let mut streamed_len = page.text.len();
        let mut combined = page.text.clone();
        let mut sections = 0usize;
        while let Some(section) = reader.next_section().unwrap() {
            assert!(
                !section.text.contains('\u{fffd}'),
                "stream must not produce replacement characters"
            );
            streamed_hasher.update(section.text.as_bytes());
            streamed_len += section.text.len();
            combined.push_str(&section.text);
            sections += 1;
        }
        let stream_elapsed = stream_started.elapsed();
        assert_eq!(reader.bytes_read(), FIFTY_MIB);
        assert_eq!(streamed_len, expected_len);
        assert_eq!(
            <[u8; 32]>::from(streamed_hasher.finalize()),
            <[u8; 32]>::from(expected_hasher.finalize()),
            "streamed text does not match the deterministic fixture"
        );

        // Full-file production decode as ground truth. This corrects for any
        // mistake in the fixture hash and proves codec parity on 50 MiB.
        let production_started = Instant::now();
        let bytes = fs::read(&path).unwrap();
        let production = codec::decode(&bytes, None).unwrap();
        let production_elapsed = production_started.elapsed();
        assert_eq!(production.format.encoding.id(), "utf8");
        assert!(production.format.bom);
        assert_eq!(production.text.len(), expected_len);
        assert_eq!(sha256(production.text.as_ref()), sha256(&combined));
        assert_eq!(combined.as_str(), production.text.as_ref());

        eprintln!(
            "[50 MiB UTF-8 BOM CRLF] file={FIFTY_MIB} first_page_bytes={} first_page_chars={} \
             first_page_read_calls={} first_page_ms={:.3} held_back_cr={} sections={} \
             stream_ms={:.1} production_decode_ms={:.1} total_streamed_bytes={}",
            page.bytes_read,
            page.text.chars().count(),
            page.read_calls,
            page.elapsed.as_secs_f64() * 1000.0,
            page.held_back_cr,
            sections,
            stream_elapsed.as_secs_f64() * 1000.0,
            production_elapsed.as_secs_f64() * 1000.0,
            streamed_len,
        );
    }

    #[test]
    fn utf16le_splits_code_unit_surrogate_and_crlf_at_boundaries() {
        // Byte layout with LE BOM: BOM[0..2] 'A'[2..4] emoji[4..8] CR[8..10]
        // LF[10..12] 'B'[12..14].
        let text = "A😀\r\nB中文\r\nC";
        let bytes = utf16_bytes(text, true);

        // Head ends one byte into the first surrogate: split code unit.
        assert_probe_matches_codec("utf16le odd byte", &bytes, 5);
        // Head ends after the high surrogate: split surrogate pair.
        assert_probe_matches_codec("utf16le split surrogate", &bytes, 6);
        // Head ends after CR: split CRLF.
        assert_probe_matches_codec("utf16le split crlf", &bytes, 10);
        // Whole file is covered.
        assert_probe_matches_codec("utf16le complete", &bytes, 4096);

        // Force the multi-section path for the CRLF split and verify the held
        // CR is re-emitted in order.
        let (_directory, path) = fixture_path("utf16le-split.txt");
        fs::write(&path, &bytes).unwrap();
        let run = run_probe(
            &path,
            ProbeOptions {
                head_bytes: 10,
                chunk_bytes: 4,
                version_guard: true,
            },
        );
        assert_eq!(run.page.text, "A😀");
        assert!(run.page.held_back_cr);
        assert_eq!(run.combined, text);
        assert!(run.sections > 1);
    }

    #[test]
    fn utf16be_splits_code_unit_and_crlf_at_boundaries() {
        let text = "A😀\r\nB中文\r\nC";
        let bytes = utf16_bytes(text, false);
        assert_probe_matches_codec("utf16be odd byte", &bytes, 5);
        assert_probe_matches_codec("utf16be split surrogate", &bytes, 6);
        assert_probe_matches_codec("utf16be split crlf", &bytes, 10);
        assert_probe_matches_codec("utf16be complete", &bytes, 4096);
    }

    #[test]
    fn large_utf16le_first_page_and_incremental_decode() {
        const FOUR_MIB: u64 = 4 * 1024 * 1024;
        let (_directory, path) = fixture_path("large-utf16le.txt");
        let (expected_hasher, expected_len, expected_head) =
            write_utf16_fixture(&path, FOUR_MIB, true);
        assert_eq!(fs::metadata(&path).unwrap().len(), FOUR_MIB);

        let gate = GenerationGate::new();
        let (page, mut reader) = open_first_page(
            &path,
            ProbeOptions::default(),
            gate.token(),
        )
        .unwrap();
        assert_eq!(page.encoding, "utf16le");
        assert!(page.bom);
        assert!(!page.text.starts_with('\u{feff}'));
        assert_eq!(page.bytes_read, 64 * 1024);
        assert!(page.bytes_read < FOUR_MIB);
        assert!(!page.text.ends_with('\r'));
        assert!(expected_head.starts_with(&page.text));

        let stream_started = Instant::now();
        let mut streamed_hasher = Sha256::new();
        streamed_hasher.update(page.text.as_bytes());
        let mut streamed_len = page.text.len();
        let mut combined = page.text.clone();
        let mut sections = 0usize;
        while let Some(section) = reader.next_section().unwrap() {
            assert!(!section.text.contains('\u{fffd}'));
            streamed_hasher.update(section.text.as_bytes());
            streamed_len += section.text.len();
            combined.push_str(&section.text);
            sections += 1;
        }
        let elapsed = stream_started.elapsed();
        assert_eq!(streamed_len, expected_len);
        assert_eq!(
            <[u8; 32]>::from(streamed_hasher.finalize()),
            <[u8; 32]>::from(expected_hasher.finalize())
        );

        let bytes = fs::read(&path).unwrap();
        let production = codec::decode(&bytes, None).unwrap();
        assert_eq!(production.format.encoding.id(), "utf16le");
        assert!(production.format.bom);
        assert_eq!(combined.as_str(), production.text.as_ref());

        eprintln!(
            "[4 MiB UTF-16LE BOM CRLF] file={FOUR_MIB} first_page_bytes={} \
             first_page_chars={} first_page_ms={:.3} held_back_cr={} sections={} \
             stream_ms={:.1} total_streamed_bytes={}",
            page.bytes_read,
            page.text.chars().count(),
            page.elapsed.as_secs_f64() * 1000.0,
            page.held_back_cr,
            sections,
            elapsed.as_secs_f64() * 1000.0,
            streamed_len,
        );
    }

    #[test]
    fn utf8_multibyte_split_at_first_page_boundary() {
        let text = "A😀B中文\r\nC\r\n";
        let bytes = text.as_bytes();
        // 'A' + 2 of the 4 emoji bytes: a split UTF-8 sequence at the page edge.
        assert_probe_matches_codec("utf8 split emoji 2 bytes", bytes, 3);
        // 'A' + 3 of the 4 emoji bytes: still incomplete.
        assert_probe_matches_codec("utf8 split emoji 3 bytes", bytes, 4);
        // 'A' + the whole emoji: complete page.
        assert_probe_matches_codec("utf8 complete emoji", bytes, 5);
    }

    #[test]
    fn utf8_crlf_split_at_first_page_boundary() {
        const HEAD_BYTES: usize = 64 * 1024;
        let mut bytes = Vec::with_capacity(HEAD_BYTES + 1024);
        bytes.extend(std::iter::repeat(b'A').take(HEAD_BYTES - 1));
        bytes.push(b'\r');
        bytes.push(b'\n');
        bytes.extend_from_slice("第二行 中文 😀 after the split\r\n".as_bytes());
        bytes.extend_from_slice(
            "more deterministic tail content\r\n".repeat(32).as_bytes(),
        );
        assert_probe_matches_codec("utf8 split crlf", &bytes, HEAD_BYTES);
        let text = std::str::from_utf8(&bytes).unwrap();

        let (_directory, path) = fixture_path("utf8-boundary.txt");
        fs::write(&path, &bytes).unwrap();
        let run = run_probe(
            &path,
            ProbeOptions {
                head_bytes: HEAD_BYTES,
                chunk_bytes: 7,
                version_guard: true,
            },
        );
        assert_eq!(run.page.text.len(), HEAD_BYTES - 1);
        assert!(!run.page.text.ends_with('\r'));
        assert!(run.page.held_back_cr);
        assert_eq!(run.combined, text);
        let first = run.combined[HEAD_BYTES - 1..].chars().next().unwrap();
        assert_eq!(first, '\r');
        assert!(run.combined[HEAD_BYTES - 1..].starts_with("\r\n"));
        assert!(run.sections > 1);
    }

    #[test]
    fn unmarked_utf16_and_utf32_bom_scope_matches_codec() {
        // Unmarked UTF-16LE with enough ASCII to trip the zero distribution.
        let text = "Hello world, this is an ASCII-heavy UTF-16LE probe line.\r\n世界 line\r\n";
        let mut bytes = Vec::new();
        let mut encoded = Vec::new();
        encode_utf16_into(text, true, &mut encoded);
        bytes.extend_from_slice(&encoded);
        assert_probe_matches_codec("unmarked utf16le", &bytes, 64 * 1024);

        // A legacy encoding is intentionally out of scope for this probe and
        // must fall back to the existing full-read decode.
        let gbk = [
            0xd6, 0xd0, 0xce, 0xc4, 0xb2, 0xe2, 0xca, 0xd4, 0x0d, 0x0a,
        ];
        assert!(codec::decode(&gbk, None).is_ok());
        let (_directory, path) = fixture_path("legacy-gbk.txt");
        fs::write(&path, gbk).unwrap();
        let gate = GenerationGate::new();
        assert!(matches!(
            open_first_page(&path, ProbeOptions::default(), gate.token()),
            Err(ProbeError::Decode(_))
        ));

        // UTF-32 BOMs are rejected by both paths.
        let utf32 = [0xff, 0xfe, 0x00, 0x00, b'A', 0, 0, 0];
        assert!(codec::decode(&utf32, None).is_err());
        let (_directory, path) = fixture_path("utf32.txt");
        fs::write(&path, utf32).unwrap();
        assert!(matches!(
            open_first_page(&path, ProbeOptions::default(), gate.token()),
            Err(ProbeError::Unsupported("UTF-32 BOM"))
        ));
    }

    #[test]
    fn suspension_and_generation_cancel_stop_before_reading() {
        let (_directory, path) = fixture_path("small.txt");
        let text = "one\r\ntwo\r\nthree\r\nfour\r\nfive\r\nsix\r\n";
        fs::write(&path, text).unwrap();
        let gate = GenerationGate::new();
        let options = ProbeOptions {
            head_bytes: 4,
            chunk_bytes: 4,
            version_guard: true,
        };
        let (page, mut reader) = open_first_page(&path, options, gate.token()).unwrap();
        assert_eq!(page.text, "one");
        assert!(page.held_back_cr);

        reader.suspend_reads();
        let before = reader.bytes_read();
        let calls = reader.read_calls();
        let position = reader.file_position().unwrap();
        match reader.next_section() {
            Err(ProbeError::Suspended) => {}
            other => panic!("expected Suspended, got {other:?}"),
        }
        assert_eq!(reader.bytes_read(), before);
        assert_eq!(reader.read_calls(), calls);
        assert_eq!(reader.file_position().unwrap(), position);
        reader.resume_reads();

        // Supersede the generation while the reader is mid-stream.
        let stale = gate.token();
        gate.supersede();
        let before = reader.bytes_read();
        let calls = reader.read_calls();
        let position = reader.file_position().unwrap();
        match reader.next_section() {
            Err(ProbeError::Cancelled) => {}
            other => panic!("expected Cancelled, got {other:?}"),
        }
        assert_eq!(reader.bytes_read(), before);
        assert_eq!(reader.read_calls(), calls);
        assert_eq!(reader.file_position().unwrap(), position);

        // A stale token cannot even open/read a new request.
        assert!(matches!(
            open_first_page(&path, options, stale),
            Err(ProbeError::Cancelled)
        ));

        // The new generation can open and finish normally.
        let (page, mut reader) = open_first_page(&path, options, gate.token()).unwrap();
        let mut combined = page.text.clone();
        while let Some(section) = reader.next_section().unwrap() {
            combined.push_str(&section.text);
        }
        assert_eq!(combined, text);
    }

    #[test]
    fn version_change_stops_append_without_more_reads() {
        let (_directory, path) = fixture_path("version.txt");
        let text = "first page content\r\n".repeat(64);
        fs::write(&path, text.as_bytes()).unwrap();
        let options = ProbeOptions {
            head_bytes: 32,
            chunk_bytes: 16,
            version_guard: true,
        };

        // Truncation in place.
        let gate = GenerationGate::new();
        let (_page, mut reader) = open_first_page(&path, options, gate.token()).unwrap();
        let before = reader.bytes_read();
        let calls = reader.read_calls();
        let position = reader.file_position().unwrap();
        OpenOptions::new()
            .write(true)
            .open(&path)
            .unwrap()
            .set_len(16)
            .unwrap();
        match reader.next_section() {
            Err(ProbeError::VersionChanged) => {}
            other => panic!("expected VersionChanged after truncate, got {other:?}"),
        }
        assert_eq!(reader.bytes_read(), before);
        assert_eq!(reader.read_calls(), calls);
        assert_eq!(reader.file_position().unwrap(), position);

        // Growth after the first page.
        fs::write(&path, text.as_bytes()).unwrap();
        let gate = GenerationGate::new();
        let (_page, mut reader) = open_first_page(&path, options, gate.token()).unwrap();
        let before = reader.bytes_read();
        let mut file = OpenOptions::new().append(true).open(&path).unwrap();
        file.write_all(b"appended after the first page\r\n").unwrap();
        drop(file);
        match reader.next_section() {
            Err(ProbeError::VersionChanged) => {}
            other => panic!("expected VersionChanged after append, got {other:?}"),
        }
        assert_eq!(reader.bytes_read(), before);

        // Atomic-style replacement: a different file identity at the same path.
        fs::write(&path, text.as_bytes()).unwrap();
        let gate = GenerationGate::new();
        let (_page, mut reader) = open_first_page(&path, options, gate.token()).unwrap();
        let before = reader.bytes_read();
        let replacement = path.with_extension("replacement");
        fs::write(&replacement, b"replacement version\r\n".repeat(64)).unwrap();
        fs::rename(&replacement, &path).unwrap();
        match reader.next_section() {
            Err(ProbeError::VersionChanged) => {}
            other => panic!("expected VersionChanged after replacement, got {other:?}"),
        }
        assert_eq!(reader.bytes_read(), before);
    }
}
