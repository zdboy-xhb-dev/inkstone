use super::*;
use crate::storage::{Draft, SaveInput};
use std::io::{Seek, SeekFrom, Write};

struct Fixture {
    store: Storage,
    path: PathBuf,
    view: DocumentViewState,
    ticket: PageTicket,
    _temp: tempfile::TempDir,
}

const TARGET: &str = "历史目标 😀 甲乙丙";
fn content() -> String {
    format!(
        "\u{feff}abc\r\n{}{TARGET}\r\n{}",
        "前一行 abc 😀\r\n".repeat(18000),
        "后一行 xyz 😀\r\n".repeat(54000)
    )
}
fn layout() -> PageLayout {
    PageLayout {
        key: files::digest(b"synthetic layout"),
        lines: vec![VisibleLine {
            start: 0,
            end: TARGET.encode_utf16().count() as u64 + 1,
            x: 0,
            y: -32,
            baseline: 800,
            height: 1024,
        }],
    }
}
impl Fixture {
    fn new() -> Self {
        Self::with_content(content().as_bytes())
    }

    fn with_content(raw: &[u8]) -> Self {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("fixture");
        let profile = temp.path().join("profile");
        fs::create_dir_all(&root).unwrap();
        fs::create_dir_all(profile.join("synthetic-program")).unwrap();
        let store = Storage::open(&profile, Some(&root)).unwrap();
        let path = root.join("测试.txt");
        fs::write(&path, raw).unwrap();
        let path = store.resolve_authorized(&path).unwrap();
        let doc = store.read_file(&path, None).unwrap();
        let anchor = doc.markdown[..doc.markdown.find(TARGET).unwrap()]
            .encode_utf16()
            .count() as u64;
        let view = DocumentViewState {
            anchor,
            mode: "source".to_owned(),
            revision: Some(doc.revision),
            excerpt: Some(TARGET.to_owned()),
            page_inset: Some(-0.5),
            ..Default::default()
        };
        let ticket = store.page_ticket().unwrap();
        Self {
            store,
            path,
            view,
            ticket,
            _temp: temp,
        }
    }

    fn save(&self) {
        self.store
            .save_visible_page(&self.path, &self.view, Some(&layout()), &self.ticket)
            .unwrap();
    }
    fn probe(&self) -> Option<PageCandidate> {
        self.store.probe_visible_page(&self.path, &self.ticket)
    }
    fn file(&self) -> PathBuf {
        Location::open(&self.store.pages, false)
            .expect("private test cache directory")
            .record(&key(&self.path).unwrap())
    }
}

#[test]
fn utf16_both_byte_orders_preserve_raw_ranges_and_non_bmp_line_starts() {
    for big_endian in [false, true] {
        let raw: Vec<u8> = content()
            .encode_utf16()
            .flat_map(|v| {
                if big_endian {
                    v.to_be_bytes()
                } else {
                    v.to_le_bytes()
                }
            })
            .collect();
        let f = Fixture::with_content(&raw);
        f.save();
        let candidate = f.probe().unwrap();
        let session = f.store.begin_document_read(&f.path, None).unwrap();
        let hit = session.visible_page(Some(&candidate)).unwrap();
        assert!(hit.cache_hit && hit.preview.bom);
        assert_eq!(
            hit.preview.encoding,
            if big_endian { "utf16be" } else { "utf16le" }
        );
        assert_eq!(hit.layout, Some(layout()));
        assert!(hit.preview.text.starts_with(TARGET));
        assert_eq!(
            candidate.page.source.start,
            (content()[..content().find(TARGET).unwrap()]
                .encode_utf16()
                .count()
                * 2) as u64
        );
        let full = f.store.finish_document_read(session).unwrap();
        assert_eq!(full.revision, files::digest(&raw));
        assert_eq!(full.markdown, content()[3..].replace("\r\n", "\n"));
    }
}

#[test]
fn no_bom_unread_suffix_is_not_an_encoding_proof_and_legacy_tail_is_reclassified() {
    let f = Fixture::with_content(&content().as_bytes()[3..]);
    f.save();
    let candidate = f.probe().unwrap();
    let session = f.store.begin_document_read(&f.path, None).unwrap();
    assert!(!session.is_complete());
    assert!(!session.visible_page(Some(&candidate)).unwrap().cache_hit);
    assert_eq!(
        f.store.finish_document_read(session).unwrap().encoding,
        "utf8"
    );
    let legacy = f.path.with_file_name("suffix.txt");
    let mut bytes = b"ascii\r\n".repeat(160000);
    bytes.extend_from_slice(&[0xd6, 0xd0, 0xce, 0xc4, 0xb2, 0xe2, 0xca, 0xd4]);
    fs::write(&legacy, &bytes).unwrap();
    let reader = f.store.begin_document_read(&legacy, None).unwrap();
    let head = reader.visible_page(Some(&candidate)).unwrap();
    assert!(!head.cache_hit && !head.preview.bom);
    assert_eq!(head.preview.encoding, "utf8");
    let doc = f.store.finish_document_read(reader).unwrap();
    assert_ne!(doc.encoding, "utf8");
    assert_eq!(doc.revision, files::digest(&bytes));
}

#[test]
fn near_eof_page_preserves_context_and_uses_the_existing_full_revision_check() {
    let raw = format!("{}{TARGET}\r\nlast 😀", "line 🙂\r\n".repeat(500_000));
    assert!(raw.len() >= 5 * 1024 * 1024);
    let f = Fixture::with_content(raw.as_bytes());
    f.save();
    let candidate = f.probe().unwrap();
    let session = f.store.begin_document_read(&f.path, None).unwrap();
    let hit = session.visible_page(Some(&candidate)).unwrap();
    assert!(hit.cache_hit && !hit.preview.bom);
    assert!(hit.preview.view_start.unwrap() > 0);
    assert!(hit.preview.view_anchor.unwrap() > 0);
    assert_eq!(
        hit.preview.view_anchor.unwrap() + hit.preview.view_start.unwrap(),
        f.view.anchor
    );
    assert!(hit.preview.text.ends_with(&format!("{TARGET}\nlast 😀")));
    assert_eq!(hit.preview.text, session.preview().unwrap().text);
    let full = f.store.finish_document_read(session).unwrap();
    assert_eq!(full.revision, files::digest(raw.as_bytes()));
    assert_eq!(full.markdown, raw.replace("\r\n", "\n"));
}

#[test]
fn no_line_boundary_near_target_suppresses_instead_of_showing_page_zero() {
    let content = format!(
        "\u{feff}first\r\n{}{TARGET}{}\r\n",
        "a".repeat(600_000),
        "x".repeat(600_000)
    );
    let f = Fixture::with_content(content.as_bytes());
    f.store
        .save_document_view_state(&f.path, f.view.clone())
        .unwrap();
    f.save();
    assert!(f.probe().is_none());
    let session = f.store.begin_document_read(&f.path, None).unwrap();
    assert!(session.preview().is_none());
    assert_eq!(
        f.store.finish_document_read(session).unwrap().revision,
        files::digest(content.as_bytes())
    );
}

#[test]
fn save_as_publishes_only_for_the_final_path_and_revision() {
    let f = Fixture::new();
    let copy = f.path.with_file_name("另存.txt");
    let markdown = format!("{}后续更改\n", content()[3..].replace("\r\n", "\n"));
    let saved = f
        .store
        .save_file(
            SaveInput {
                path: Some(paths::path_string(&f.path).unwrap()),
                save_as: true,
                encoding: None,
                expected_revision: f.view.revision.clone(),
                markdown: markdown.clone(),
            },
            Some(&copy),
        )
        .unwrap();
    assert_ne!(Some(&saved.revision), f.view.revision.as_ref());
    f.store
        .save_visible_page(&copy, &f.view, None, &f.ticket)
        .unwrap();
    assert!(f.store.probe_visible_page(&copy, &f.ticket).is_none());
    let mut view = f.view.clone();
    view.revision = Some(saved.revision.clone());
    f.store
        .save_visible_page(&copy, &view, None, &f.ticket)
        .unwrap();
    let candidate = f.store.probe_visible_page(&copy, &f.ticket).unwrap();
    assert!(f.probe().is_none());
    let reader = f.store.begin_document_read(&copy, None).unwrap();
    assert!(reader.visible_page(Some(&candidate)).unwrap().cache_hit);
    let full = f.store.finish_document_read(reader).unwrap();
    assert_eq!(full.revision, saved.revision);
    assert_eq!(full.markdown, markdown);
    assert_eq!(fs::read(&f.path).unwrap(), content().as_bytes());
}

#[test]
fn busy_accounting_and_a_delayed_candidate_do_not_hold_the_reader() {
    let f = Fixture::new();
    f.save();
    let inventory = f.store.pages.inventory.lock().unwrap();
    let (release, wait) = std::sync::mpsc::channel();
    let (send, receive) = std::sync::mpsc::channel();
    std::thread::scope(|scope| {
        let fixture = &f;
        let delayed = scope.spawn(move || {
            wait.recv_timeout(std::time::Duration::from_secs(10))
                .unwrap();
            let candidate = fixture.probe().unwrap();
            // A late result must find the receiving side already gone.
            send.send(candidate).unwrap_err().0
        });
        let (session, cold) = f.store.read_while_probing(&f.path, Some(receive)).unwrap();
        let cold = cold.unwrap();
        assert!(!cold.cache_hit && cold.preview.text.starts_with(TARGET));
        release.send(()).unwrap();
        let candidate = delayed.join().unwrap();
        assert!(!session.visible_page(Some(&candidate)).unwrap().cache_hit);
        let full = f.store.finish_document_read(session).unwrap();
        assert_eq!(Some(full.revision), f.view.revision);
    });
    drop(inventory);
}

// Count actual bytes returned by the OS. Pause at the first sequential read
// after the target seek, when the ready cache and local window are both in
// hand but the absolute position is still unproven.
#[test]
fn history_prefix_barrier_records_middle_and_tail_before_publication() {
    use std::io::{self, Read};
    use std::sync::mpsc;
    use std::time::Duration;
    const HEAD: usize = 65536;
    const LEN: usize = 10 * 1024 * 1024;
    struct CountingFile {
        file: fs::File,
        bytes: usize,
        gate: Option<(mpsc::Sender<usize>, mpsc::Receiver<()>)>,
    }
    impl Seek for CountingFile {
        fn seek(&mut self, pos: SeekFrom) -> io::Result<u64> {
            self.file.seek(pos)
        }
    }
    impl Read for CountingFile {
        fn read(&mut self, dst: &mut [u8]) -> io::Result<usize> {
            if self.bytes > HEAD && self.file.stream_position()? == HEAD as u64 {
                if let Some((arrived, release)) = self.gate.take() {
                    arrived.send(self.bytes).unwrap();
                    release.recv_timeout(Duration::from_secs(15)).unwrap();
                }
            }
            let read = self.file.read(dst)?;
            self.bytes += read;
            Ok(read)
        }
    }
    for offset in [LEN / 2, LEN - 24 * 64] {
        let mut raw = vec![b'x'; LEN];
        for i in (63..LEN).step_by(64) {
            raw[i] = b'\n';
        }
        raw[..3].copy_from_slice(b"\xef\xbb\xbf");
        raw[offset..offset + TARGET.len()].copy_from_slice(TARGET.as_bytes());
        let f = Fixture::with_content(&raw);
        f.save();
        let candidate = f.probe().expect("the page must be ready before reading");
        let record = f.store.read_record(&f.path).unwrap().unwrap();
        let proof = record.proof.unwrap();
        let file = paths::open_file(&f.path, false).unwrap();
        let disk = DiskVersion::read(&file).unwrap();
        let (arrived, waiting) = mpsc::channel();
        let (release, ready) = mpsc::channel();
        let (publish, output) = mpsc::channel();
        let mut reader = CountingFile {
            file,
            bytes: 0,
            gate: Some((arrived, ready)),
        };
        let mut bytes = vec![0; HEAD];
        reader.read_exact(&mut bytes).unwrap();
        std::thread::scope(|scope| {
            scope.spawn(|| {
                let window = proof
                    .read(&record.state, &mut reader, &mut bytes, disk)
                    .unwrap()
                    .unwrap();
                let hit = candidate
                    .accept(&f.store.pages, &f.path, &bytes, &window)
                    .unwrap();
                publish.send(hit).unwrap();
            });
            let paused = waiting.recv_timeout(Duration::from_secs(15)).unwrap();
            assert!(paused > HEAD && paused < offset);
            assert!(matches!(output.try_recv(), Err(mpsc::TryRecvError::Empty)));
            release.send(()).unwrap();
            let hit = output.recv_timeout(Duration::from_secs(15)).unwrap();
            assert!(hit.cache_hit);
            let p = hit.preview;
            assert_eq!(
                p.view_start.unwrap() + p.view_anchor.unwrap(),
                f.view.anchor
            );
            assert!(p.text[p.view_anchor.unwrap() as usize..].starts_with(TARGET));
            println!("offset={offset} before_prefix={paused} published_while_paused=false");
        });
        println!(
            "offset={offset} verified_bytes={} total={LEN} capacity={}",
            reader.bytes,
            bytes.capacity()
        );
        assert_eq!(reader.bytes, bytes.len());
        assert_eq!(reader.file.stream_position().unwrap(), bytes.len() as u64);
        assert_eq!(bytes, raw[..reader.bytes]);
        assert!(reader.bytes > offset);
        assert_eq!(reader.bytes == LEN, offset > LEN / 2);
        let mut session = f.store.begin_document_read(&f.path, None).unwrap();
        let mut page = session.visible_page(Some(&candidate)).unwrap();
        assert!(page.cache_hit && session.verify_text(&mut page.preview).unwrap());
        assert_eq!(session.is_complete(), reader.bytes == LEN);
        let doc = f.store.finish_document_read(session).unwrap();
        assert_eq!(Some(doc.revision), f.view.revision);
        assert_eq!(doc.markdown.as_bytes(), &raw[3..]);
    }
}

#[test]
fn ready_probe_and_live_worker_both_keep_one_authorized_reader() {
    let f = Fixture::new();
    f.save();
    let candidate = f.probe().unwrap();
    let (send, receive) = std::sync::mpsc::channel();
    send.send(candidate).unwrap();
    let (session, ready) = f.store.read_while_probing(&f.path, Some(receive)).unwrap();
    let ready = ready.unwrap();
    assert!(ready.cache_hit && session.has_body());
    assert_eq!(session.preview().unwrap().text, ready.preview.text);
    assert_eq!(
        Some(f.store.finish_document_read(session).unwrap().revision),
        f.view.revision
    );
    let service = Arc::new(f.store);
    for ticket in [None, Some(&f.ticket)] {
        let (reader, first) = service
            .begin_visible_document_read(&f.path, ticket)
            .unwrap();
        let first = first.unwrap();
        if ticket.is_none() {
            assert!(!first.cache_hit);
        }
        assert_eq!(first.preview.text, ready.preview.text);
        assert_eq!(first.preview.view_start, ready.preview.view_start);
        assert_eq!(
            Some(service.finish_document_read(reader).unwrap().revision),
            f.view.revision
        );
    }
}

#[test]
fn interrupted_temp_is_reclaimed_and_linked_records_are_never_trusted() {
    let f = Fixture::new();
    f.save();
    let file = f.file();
    let extra = f._temp.path().join("other-name.json");
    fs::hard_link(&file, &extra).unwrap();
    assert!(f.probe().is_none());
    f.store.maintain_visible_pages();
    assert!(extra.exists() && file.exists());
    fs::remove_file(&extra).unwrap();
    let location = Location::open(&f.store.pages, false).unwrap();
    let (handle, tmp) = location.stage(b"interrupted").unwrap().keep().unwrap();
    drop(handle);
    let unknown = location.directory.join("unrelated.tmp");
    fs::write(&unknown, b"keep").unwrap();
    f.store.maintain_visible_pages();
    assert!(!tmp.exists());
    assert_eq!(fs::read(unknown).unwrap(), b"keep");
    assert!(f.probe().is_some());
}

#[cfg(windows)]
#[test]
fn cache_directory_junction_is_not_followed_or_modified() {
    use std::{os::windows::process::CommandExt, process::Command};
    let f = Fixture::new();
    let link = f.store.user_data.join("synthetic-program").join("cache");
    let outside = f._temp.path().join("outside");
    fs::create_dir(&outside).unwrap();
    let output = Command::new("cmd.exe")
        .creation_flags(0x08000000)
        .args(["/D", "/C", "mklink", "/J"])
        .arg(&link)
        .arg(&outside)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    f.save();
    f.store.maintain_visible_pages();
    assert!(f.probe().is_none());
    assert!(fs::read_dir(&outside).unwrap().next().is_none());
    fs::remove_dir(link).unwrap();
}

#[test]
fn same_handle_miss_hit_layout_and_full_revision() {
    let f = Fixture::new();
    assert!(f.probe().is_none());
    assert!(!f.store.user_data.join("synthetic-program/cache").exists());
    f.save();
    let raw = fs::read(f.file()).unwrap();
    assert!(raw.len() <= MAX_RECORD);
    let candidate = f.probe().unwrap();
    let session = f.store.begin_document_read(&f.path, None).unwrap();
    assert!(!session.is_complete());
    assert!(session.has_body());
    let hit = session.visible_page(Some(&candidate)).unwrap();
    assert!(hit.cache_hit);
    assert!(session.has_body());
    assert_eq!(hit.layout, Some(layout()));
    let cold = session.visible_page(None).unwrap();
    assert!(!cold.cache_hit);
    assert_eq!(cold.preview.text, hit.preview.text);
    assert!(hit.preview.text.starts_with(TARGET));
    assert!(!hit.preview.text.contains('\r'));
    assert_eq!(
        hit.preview.view_anchor.unwrap() + hit.preview.view_start.unwrap(),
        f.view.anchor
    );
    assert_eq!(
        fs::read(f.file()).unwrap(),
        raw,
        "a probe must not extend expiration"
    );
    let full = f.store.finish_document_read(session).unwrap();
    assert_eq!(full.revision, files::digest(content().as_bytes()));
    assert_eq!(
        full.markdown,
        content()
            .trim_start_matches('\u{feff}')
            .replace("\r\n", "\n")
    );
}

#[test]
fn layout_corruption_only_drops_layout_and_body_corruption_is_a_miss() {
    let f = Fixture::new();
    f.save();
    let path = f.file();
    let mut json: serde_json::Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    json["layout"]["data"]["lines"][0]["x"] = 64.into();
    fs::write(&path, serde_json::to_vec(&json).unwrap()).unwrap();
    let candidate = f.probe().unwrap();
    assert!(candidate.layout.is_none());
    let session = f.store.begin_document_read(&f.path, None).unwrap();
    assert!(session.visible_page(Some(&candidate)).unwrap().cache_hit);
    json["page"]["text"] = "伪造正文".into();
    fs::write(&path, serde_json::to_vec(&json).unwrap()).unwrap();
    assert!(f.probe().is_none());
    fs::write(&path, vec![b' '; MAX_RECORD + 1]).unwrap();
    assert!(f.probe().is_none());
    fs::write(&path, b"{").unwrap();
    assert!(f.probe().is_none());
    f.store.maintain_visible_pages();
    assert!(!path.exists());
}

#[test]
fn whitespace_and_bom_only_are_not_page_content_even_with_a_valid_checksum() {
    let blank = "\u{feff}\u{0085}\n\t\u{2003}\u{2028}\u{3000}\u{feff}";
    let f = Fixture::new();
    let bytes = blank.as_bytes();
    assert!(!files::prefix_has_body(&f.path, bytes, bytes.len() as u64));
    assert!(crate::storage::has_document_text("\u{200b}"));
    f.save();
    let path = f.file();
    let mut record: serde_json::Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    record["page"]["text"] = blank.into();
    let page: Page = serde_json::from_value(record["page"].clone()).unwrap();
    record["pageSha256"] = files::digest(&serde_json::to_vec(&page).unwrap()).into();
    fs::write(&path, serde_json::to_vec(&record).unwrap()).unwrap();
    assert!(f.probe().is_none());
}

#[test]
fn valid_checksum_is_insufficient_and_layout_cannot_split_surrogates() {
    let f = Fixture::new();
    let mut invalid = layout();
    invalid.lines[0].end = TARGET.split('😀').next().unwrap().encode_utf16().count() as u64 + 1;
    f.store
        .save_visible_page(&f.path, &f.view, Some(&invalid), &f.ticket)
        .unwrap();
    assert!(f.probe().unwrap().layout.is_none());
    let path = f.file();
    let mut json: serde_json::Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    json["page"]["text"] = "另一个目标\n".into();
    let page: Page = serde_json::from_value(json["page"].clone()).unwrap();
    json["pageSha256"] = files::digest(&serde_json::to_vec(&page).unwrap()).into();
    fs::write(&path, serde_json::to_vec(&json).unwrap()).unwrap();
    let candidate = f.probe().unwrap();
    let session = f.store.begin_document_read(&f.path, None).unwrap();
    let result = session.visible_page(Some(&candidate)).unwrap();
    assert!(!result.cache_hit);
    assert!(result.preview.text.starts_with(TARGET));
}

#[test]
fn a_shortened_record_with_valid_raw_bytes_and_checksums_cannot_split_crlf() {
    let f = Fixture::new();
    f.save();
    let file = f.file();
    let mut json: serde_json::Value = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
    let start = json["page"]["source"]["start"].as_u64().unwrap();
    let end = start + TARGET.len() as u64 + 1;
    let raw = fs::read(&f.path).unwrap();
    assert_eq!(&raw[end as usize - 1..end as usize + 1], b"\r\n");
    json["page"]["text"] = format!("{TARGET}\n").into();
    json["page"]["source"]["end"] = end.into();
    json["page"]["source"]["sha256"] = files::digest(&raw[start as usize..end as usize]).into();
    json["page"]["source"]["proof"]["pageBytes"][1] = end.into();
    let page: Page = serde_json::from_value(json["page"].clone()).unwrap();
    json["pageSha256"] = files::digest(&serde_json::to_vec(&page).unwrap()).into();
    fs::write(&file, serde_json::to_vec(&json).unwrap()).unwrap();
    let candidate = f.probe().unwrap();
    let session = f.store.begin_document_read(&f.path, None).unwrap();
    let result = session.visible_page(Some(&candidate)).unwrap();
    assert!(!result.cache_hit);
    assert!(result
        .preview
        .text
        .starts_with(&format!("{TARGET}\n后一行")));
    assert_eq!(
        Some(f.store.finish_document_read(session).unwrap().revision),
        f.view.revision
    );
}

#[test]
fn expired_record_is_skipped_before_idle_removal_and_history_still_works() {
    let f = Fixture::new();
    f.save();
    let file = f.file();
    let mut json: serde_json::Value = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
    let expired = now_ms() - 1;
    json["page"]["writtenMs"] = (expired - TTL).into();
    json["page"]["expiresMs"] = expired.into();
    let page: Page = serde_json::from_value(json["page"].clone()).unwrap();
    json["pageSha256"] = files::digest(&serde_json::to_vec(&page).unwrap()).into();
    let bytes = serde_json::to_vec(&json).unwrap();
    fs::write(&file, &bytes).unwrap();
    assert!(Page::decode(&bytes, &key(&f.path).unwrap()).is_some());
    assert!(f.probe().is_none());
    assert_eq!(fs::read(&file).unwrap(), bytes);
    f.store.maintain_visible_pages();
    assert!(!file.exists());
    let session = f.store.begin_document_read(&f.path, None).unwrap();
    assert!(session.preview().unwrap().text.starts_with(TARGET));
}

#[test]
fn utc_expiry_is_exclusive_and_idle_cleanup_enforces_quota() {
    let f = Fixture::new();
    f.save();
    let candidate = f.probe().unwrap();
    let written = candidate.page.written_ms;
    assert!(!candidate.page.fresh(f.ticket.epoch, written - 1));
    assert!(candidate.page.fresh(f.ticket.epoch, written + TTL - 1));
    assert!(!candidate.page.fresh(f.ticket.epoch, written + TTL));
    let file = f.file();
    let data = fs::read(&file).unwrap();
    let directory = file.parent().unwrap();
    let filler = directory.join("unrelated.bin");
    fs::File::create(&filler)
        .unwrap()
        .set_len(MAX_DIRECTORY - data.len() as u64 + 1)
        .unwrap();
    f.store.maintain_visible_pages();
    assert!(!file.exists());
    assert!(filler.exists());
    f.save();
    assert!(!file.exists());
}

#[test]
fn changed_prefix_with_same_bytes_and_mtime_cannot_reuse_history_or_cache() {
    let f = Fixture::new();
    f.save();
    let candidate = f.probe().unwrap();
    let time = fs::metadata(&f.path).unwrap().modified().unwrap();
    let mut handle = fs::OpenOptions::new().write(true).open(&f.path).unwrap();
    handle.seek(SeekFrom::Start(3)).unwrap();
    handle.write_all("汉".as_bytes()).unwrap();
    handle.set_modified(time).unwrap();
    drop(handle);
    assert_eq!(fs::metadata(&f.path).unwrap().len(), content().len() as u64);
    assert_eq!(fs::metadata(&f.path).unwrap().modified().unwrap(), time);
    // Simulate coincident metadata to exercise the prefix proof itself, even
    // on volumes whose change timestamp already catches this edit.
    let record = f.store.read_record(&f.path).unwrap().unwrap();
    let mut proof = record.proof.unwrap();
    let mut file = paths::open_file(&f.path, false).unwrap();
    proof.disk = DiskVersion::read(&file).unwrap();
    let mut bytes = vec![0; 65536];
    std::io::Read::read_exact(&mut file, &mut bytes).unwrap();
    assert!(proof
        .read(&record.state, &mut file, &mut bytes, proof.disk)
        .unwrap()
        .is_none());
    let session = f.store.begin_document_read(&f.path, None).unwrap();
    assert!(session.visible_page(Some(&candidate)).is_none());
    assert!(session.preview().is_none());
    let full = f.store.finish_document_read(session).unwrap();
    assert!(full.markdown.starts_with("汉\n"));
    assert_eq!(
        full.markdown[..full.markdown.find(TARGET).unwrap()]
            .encode_utf16()
            .count() as u64,
        f.view.anchor - 2
    );
}

#[test]
fn replace_while_reading_and_revoked_grant_are_rejected() {
    let f = Fixture::new();
    f.save();
    let session = f.store.begin_document_read(&f.path, None).unwrap();
    fs::rename(&f.path, f.path.with_extension("old")).unwrap();
    fs::write(&f.path, content()).unwrap();
    assert!(f.store.finish_document_read(session).is_err());
    let session = f.store.begin_document_read(&f.path, None).unwrap();
    assert!(session.preview().is_none());
    f.store.pages.revoke_authority();
    assert!(f.probe().is_none());
    assert!(f.store.finish_document_read(session).is_err());
    let outside = f._temp.path().join("outside.txt");
    fs::write(&outside, content()).unwrap();
    let ticket = f.store.page_ticket().unwrap();
    assert!(f.store.probe_visible_page(&outside, &ticket).is_none());
    assert!(f
        .store
        .save_visible_page(&outside, &f.view, None, &ticket)
        .is_err());
}

#[test]
fn cancelled_close_privacy_epoch_and_late_view_are_not_published() {
    let f = Fixture::new();
    let cancelled = f.store.page_ticket().unwrap();
    cancelled.cancel();
    f.store
        .save_visible_page(&f.path, &f.view, None, &cancelled)
        .unwrap();
    assert!(f
        .store
        .document_view_state(Some(&f.path))
        .unwrap()
        .is_none());
    f.save();
    let candidate = f.probe().unwrap();
    let session = f.store.begin_document_read(&f.path, None).unwrap();
    f.store.clear_recent().unwrap();
    f.save();
    assert!(session.visible_page(Some(&candidate)).is_none());
    assert!(f
        .store
        .document_view_state(Some(&f.path))
        .unwrap()
        .is_none());
    assert!(f.probe().is_none());
    f.store
        .save_preferences(
            serde_json::from_value(serde_json::json!({"rememberRecent":false})).unwrap(),
        )
        .unwrap();
    assert!(f.store.page_ticket().is_none());
    f.store
        .save_preferences(
            serde_json::from_value(serde_json::json!({"rememberRecent":true})).unwrap(),
        )
        .unwrap();
    assert!(!f.ticket.live(&f.store.pages));
    f.store
        .save_document_view_state_with_ticket(&f.path, f.view.clone(), &f.ticket)
        .unwrap();
    assert!(f
        .store
        .document_view_state(Some(&f.path))
        .unwrap()
        .is_none());
    let reopened = Storage::open(&f.store.user_data, Some(f.path.parent().unwrap())).unwrap();
    assert_eq!(reopened.pages.epoch(), f.store.pages.epoch());
    let ticket = reopened.page_ticket().unwrap();
    assert!(reopened.probe_visible_page(&f.path, &ticket).is_none());
}

#[test]
fn draft_or_unreadable_draft_blocks_both_cache_operations() {
    let f = Fixture::new();
    f.save();
    let candidate = f.probe().unwrap();
    let session = f.store.begin_document_read(&f.path, None).unwrap();
    let bytes = fs::read(f.file()).unwrap();
    let draft = Draft {
        markdown: "unsaved".into(),
        base_revision: f.view.revision.clone(),
        base_markdown: None,
    };
    f.store.save_draft(Some(&f.path), draft).unwrap();
    assert!(f.store.load_draft(Some(&f.path)).unwrap().is_some());
    assert!(!session.visible_page(Some(&candidate)).unwrap().cache_hit);
    assert!(f.probe().is_none());
    f.save();
    assert_eq!(fs::read(f.file()).unwrap(), bytes);
    let draft = f.store.draft_file(Some(&f.path)).unwrap();
    fs::write(&draft, b"{invalid").unwrap();
    assert!(f.store.load_draft(Some(&f.path)).is_err());
    assert!(f.probe().is_none());
    f.save();
    assert_eq!(fs::read(f.file()).unwrap(), bytes);
    assert_eq!(fs::read(draft).unwrap(), b"{invalid");
}

#[test]
fn stale_discard_invalid_path_and_read_only_cache_are_optional() {
    let f = Fixture::new();
    let mut discarded = f.view.clone();
    discarded.excerpt = Some("unsaved change".into());
    f.store
        .save_visible_page(&f.path, &discarded, None, &f.ticket)
        .unwrap();
    assert!(f.probe().is_none());
    assert!(f
        .store
        .save_visible_page(Path::new("../bad.txt"), &f.view, None, &f.ticket)
        .is_err());
    f.save();
    let path = f.file();
    let dir = path.parent().unwrap();
    let original = dir.metadata().unwrap().permissions();
    let mut readonly = original.clone();
    readonly.set_readonly(true);
    fs::set_permissions(dir, readonly).unwrap();
    let miss = f.probe().is_none();
    let ordinary = f
        .store
        .begin_document_read(&f.path, None)
        .unwrap()
        .preview()
        .is_some();
    fs::set_permissions(dir, original).unwrap();
    assert!(miss && ordinary);
    let conflict = SaveInput {
        path: Some(paths::path_string(&f.path).unwrap()),
        markdown: "conflict".into(),
        save_as: false,
        expected_revision: Some("0".repeat(64)),
        encoding: None,
    };
    assert!(f.store.save_file(conflict, None).is_err());
    assert_eq!(fs::read(&f.path).unwrap(), content().as_bytes());
}
