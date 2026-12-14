use super::*;
use serde_json::json;
use std::fs;

struct Fixture {
    _temp: tempfile::TempDir,
    data: PathBuf,
    root: PathBuf,
    outside: PathBuf,
    service: Storage,
}

impl Fixture {
    fn new() -> Self {
        let temp = tempfile::Builder::new()
            .prefix("inkstone-tauri-storage-")
            .tempdir()
            .unwrap();
        let root = temp.path().join("工作区 文稿");
        let data = temp.path().join("新用户数据");
        let outside = temp.path().join("外部 文件");
        fs::create_dir(&root).unwrap();
        fs::create_dir(&outside).unwrap();
        let service = Storage::open(&data, Some(&root)).unwrap();
        Self {
            _temp: temp,
            root,
            data,
            outside,
            service,
        }
    }

    fn write(&self, name: &str, bytes: impl AsRef<[u8]>) -> PathBuf {
        let path = self.root.join(name);
        fs::write(&path, bytes).unwrap();
        path
    }
}

fn input(path: Option<&Path>, markdown: impl Into<String>, revision: Option<&str>) -> SaveInput {
    SaveInput {
        path: path.map(|path| path.to_str().unwrap().to_owned()),
        markdown: markdown.into(),
        save_as: false,
        expected_revision: revision.map(str::to_owned),
        encoding: None,
    }
}

fn hex(data: &str) -> Vec<u8> {
    data.as_bytes()
        .chunks_exact(2)
        .map(|pair| u8::from_str_radix(std::str::from_utf8(pair).unwrap(), 16).unwrap())
        .collect()
}

fn no_temps(directory: &Path) {
    assert!(fs::read_dir(directory).unwrap().all(|item| !item
        .unwrap()
        .file_name()
        .to_string_lossy()
        .starts_with(".inkstone-")));
}

fn write_prefix_file(path: &Path, prefix_bytes: usize, total: u64) {
    use std::io::Write;
    let mut file = fs::File::create(path).unwrap();
    if prefix_bytes > 0 {
        file.write_all(&vec![b'a'; prefix_bytes]).unwrap();
    }
    file.set_len(total).unwrap();
}

#[test]
fn picker_publishes_block_two_before_reading_more_then_preserves_the_document() {
    let fixture = Fixture::new();
    // End the first block inside both a CRLF and a supplementary character.
    for (n, split) in ["\r\n", "𠀀"].into_iter().enumerate() {
        let raw = format!(
            "\u{feff}{}{split}SECOND-𠀀-READY\r\n{}END",
            "A".repeat(65532),
            "line\r\n".repeat(180000)
        );
        let path = fixture.write(&format!("picker{n}.txt"), raw.as_bytes());
        let expected = raw[3..].replace("\r\n", "\n");
        let mut read = fixture.service.begin_picker_read(&path).unwrap();
        let mut text = read.preview().unwrap().text.clone();
        let version = read.source_version();
        read.publish_second_block(|start, suffix, bytes| {
            assert_eq!(bytes, 131072);
            assert_eq!(start as usize, text.encode_utf16().count());
            assert!(suffix.contains("SECOND-𠀀-READY"));
            text.push_str(&suffix);
        })
        .unwrap();
        assert!(text.contains("SECOND-𠀀-READY"));
        assert!(expected.starts_with(&text));
        assert_eq!(read.source_version(), version);
        assert!(!read.is_complete());
        read.publish_second_block(|_, _, _| panic!("duplicate segment"))
            .unwrap();
        let document = fixture.service.finish_document_read(read).unwrap();
        assert_eq!(document.markdown, expected);
        assert_eq!(fs::read(path).unwrap(), raw.as_bytes());
    }
}

#[test]
fn startup_stream_stops_before_block_three_for_proven_prefixes_only() {
    let fixture = Fixture::new();
    let service = std::sync::Arc::new(fixture.service);
    for encoding in ["utf8", "utf16le", "utf16be", "ascii"] {
        let (prefix, tail) = match encoding {
            "utf8" => ("A".repeat(65_532), "\r\nSECOND-𠀀\r\n"),
            "ascii" => ("A".repeat(65_536), "SECOND\r\n"),
            _ => ("A".repeat(32_766), "𠀀-SECOND\r\n"),
        };
        let text = format!("{prefix}{tail}{}END", "more\r\n".repeat(177_000));
        let raw = match encoding {
            "utf16le" => std::iter::once(0xfeff)
                .chain(text.encode_utf16())
                .flat_map(u16::to_le_bytes)
                .collect(),
            "utf16be" => std::iter::once(0xfeff)
                .chain(text.encode_utf16())
                .flat_map(u16::to_be_bytes)
                .collect(),
            "ascii" => text.as_bytes().to_vec(),
            _ => format!("\u{feff}{text}").into_bytes(),
        };
        let path = fixture.root.join(format!("cold-{encoding}.txt"));
        fs::write(&path, &raw).unwrap();
        let (mut session, page) = service.begin_visible_document_read(&path, None).unwrap();
        let mut first = page.unwrap().preview;
        assert!(session.verify_text(&mut first).unwrap());
        assert_eq!(first.text, prefix);
        assert_eq!(first.head_bytes, 65_536);
        assert!(session.can_stream_prefix());
        let mut shown = first.text;
        session
            .publish_second_block(|start, suffix, bytes| {
                assert_eq!(bytes, 131_072);
                assert_eq!(start as usize, shown.encode_utf16().count());
                assert!(suffix.contains("SECOND"));
                shown.push_str(&suffix);
            })
            .unwrap();
        assert!(shown.contains("SECOND"));
        assert!(!session.is_complete());
        let expected = text.replace("\r\n", "\n");
        assert!(expected.starts_with(&shown));
        assert_eq!(
            service.finish_document_read(session).unwrap().markdown,
            expected
        );
        assert_eq!(fs::read(&path).unwrap(), raw);
    }
    let path = fixture.root.join("ambiguous.txt");
    let mut raw = vec![b'A'; 1_048_578];
    raw[65536..65538].copy_from_slice(&[0xc3, 0xa9]);
    raw[131072..131074].copy_from_slice(&[0xd6, 0xd0]);
    fs::write(&path, &raw).unwrap();
    let (mut session, _) = service.begin_visible_document_read(&path, None).unwrap();
    session
        .publish_second_block(|_, _, _| panic!("ambiguous second block"))
        .unwrap();
    assert_ne!(
        service.finish_document_read(session).unwrap().encoding,
        "utf8"
    );
    fs::write(&path, format!("\u{feff}{}A", " ".repeat(1_048_576))).unwrap();
    let (mut session, _) = service.begin_visible_document_read(&path, None).unwrap();
    assert!(!session.can_stream_prefix());
    session
        .publish_second_block(|_, _, _| panic!("blank prefix"))
        .unwrap();
}

#[test]
fn ascii_prefix_evidence_keeps_original_legacy_bytes_on_save() {
    let fixture = Fixture::new();
    let path = fixture.root.join("ascii-legacy.txt");
    let mut raw = b"0123456789 row\r\n".repeat(80_000);
    raw.extend_from_slice(&[0xd6, 0xd0]);
    fs::write(&path, &raw).unwrap();
    let service = std::sync::Arc::new(fixture.service);
    for cold in [true, false] {
        let mut session = if cold {
            service.begin_visible_document_read(&path, None).unwrap().0
        } else {
            service.begin_picker_read(&path).unwrap()
        };
        let version = session.source_version();
        let mut shown = session.verified_preview().unwrap().unwrap().text;
        session
            .publish_second_block(|_, suffix, bytes| {
                assert_eq!(bytes, 131072);
                shown.push_str(&suffix);
            })
            .unwrap();
        let doc = service
            .finish_streamed_document_read(session, Some("stream-1".into()))
            .unwrap();
        let proof = doc.invariant_ascii.unwrap();
        assert_eq!(proof.session_id, "stream-1");
        assert_eq!(proof.source_version, version);
        assert_eq!(proof.units, shown.len());
        assert!(proof.units > 65536 && doc.markdown.starts_with(&shown));
        assert_ne!(doc.encoding, "utf8");
        assert!(!doc.bom);
        let saved = service
            .save_file(input(Some(&path), doc.markdown, Some(&doc.revision)), None)
            .unwrap();
        assert_eq!(saved.encoding, doc.encoding);
        assert_eq!(fs::read(&path).unwrap(), raw);
    }
}

#[test]
fn nine_encodings_match_release_fixtures_and_keep_bom_and_eol_on_save_as() {
    let fixture = Fixture::new();
    let text = "中文 😀 café literal **not bold**";
    let mut le = vec![0xff, 0xfe];
    let mut be = vec![0xfe, 0xff];
    for value in format!("{text}\r\n").encode_utf16() {
        le.extend_from_slice(&value.to_le_bytes());
        be.extend_from_slice(&value.to_be_bytes());
    }
    let shared: serde_json::Value =
        serde_json::from_str(include_str!("../../../shared/text-encodings.json")).unwrap();
    let cases = [
        (
            "utf8",
            text,
            [b"\xef\xbb\xbf".as_slice(), text.as_bytes(), b"\r\n"].concat(),
            true,
        ),
        ("utf16le", text, le, true),
        ("utf16be", text, be, true),
        (
            "gb18030",
            "简体中文编码测试，山川与河流。𠀀",
            hex("bcf2cce5d6d0cec4b1e0c2ebb2e2cad4a3acc9bdb4a8d3ebbad3c1f7a1a3953282360d0a"),
            false,
        ),
        (
            "gbk",
            "简体中文编码测试，山川与河流。",
            hex("bcf2cce5d6d0cec4b1e0c2ebb2e2cad4a3acc9bdb4a8d3ebbad3c1f7a1a30d0a"),
            false,
        ),
        (
            "big5",
            "繁體中文編碼測試，山川與河流。",
            hex("c163c5e9a4a4a4e5bd73bd58b4fab8d5a141a473a474bb50aa65ac79a1430d0a"),
            false,
        ),
        (
            "shift_jis",
            "日本語の文字コードを保存します。",
            hex("93fa967b8cea82cc95b68e9a8352815b836882f095db91b682b582dc82b781420d0a"),
            false,
        ),
        (
            "euc-kr",
            "한국어 문자 인코딩 저장 확인입니다.",
            hex("c7d1b1b9beee20b9aec0da20c0cec4dab5f920c0fac0e520c8aec0cec0d4b4cfb4d92e0d0a"),
            false,
        ),
        (
            "windows1252",
            "Café déjà vu — naïve résumé €",
            hex("436166e92064e96ae02076752097206e61ef76652072e973756de920800d0a"),
            false,
        ),
    ];
    assert_eq!(shared.as_array().unwrap().len(), cases.len());
    for (index, (encoding, literal, raw, bom)) in cases.into_iter().enumerate() {
        assert_eq!(shared[index]["id"], encoding);
        let source = fixture.write(&format!("{encoding}.txt"), &raw);
        let opened = fixture.service.read_file(&source, Some(encoding)).unwrap();
        assert_eq!(opened.markdown, format!("{literal}\n"), "{encoding}");
        assert_eq!(opened.encoding, encoding);
        assert_eq!(opened.bom, bom);
        assert!(!opened.encoding_guessed);
        let unchanged = fixture
            .service
            .save_file(
                input(Some(&source), &opened.markdown, Some(&opened.revision)),
                None,
            )
            .unwrap();
        assert_eq!(unchanged.revision, opened.revision);
        assert_eq!(fs::read(&source).unwrap(), raw);

        let edited = format!("{}ASCII appended\n", opened.markdown);
        let target = fixture.outside.join(format!("另存 {encoding}.txt"));
        fs::write(&target, "旧目标").unwrap();
        let saved = fixture
            .service
            .save_file(
                input(Some(&source), &edited, Some(&opened.revision)),
                Some(&target),
            )
            .unwrap();
        let mut expected = raw.clone();
        match encoding {
            "utf16le" | "utf16be" => {
                for unit in "ASCII appended\r\n".encode_utf16() {
                    let pair = if encoding == "utf16le" {
                        unit.to_le_bytes()
                    } else {
                        unit.to_be_bytes()
                    };
                    expected.extend_from_slice(&pair);
                }
            }
            _ => expected.extend_from_slice(b"ASCII appended\r\n"),
        }
        assert_eq!(fs::read(&target).unwrap(), expected, "{encoding}");
        assert_eq!(fs::read(&source).unwrap(), raw);
        assert_eq!(saved.bom, bom);
        assert_eq!(
            fixture
                .service
                .read_file(&target, Some(encoding))
                .unwrap()
                .markdown,
            edited
        );
    }
}

#[test]
fn detects_unicode_and_representative_legacy_text_with_guess_flag() {
    let fixture = Fixture::new();
    let utf16 = "ASCII Chinese 中文 literal\r\n";
    for (encoding, bom) in [
        ("utf16le", false),
        ("utf16be", false),
        ("utf16le", true),
        ("utf16be", true),
    ] {
        let mut raw = Vec::new();
        if bom {
            raw.extend_from_slice(if encoding == "utf16le" {
                b"\xff\xfe"
            } else {
                b"\xfe\xff"
            });
        }
        for code in utf16.encode_utf16() {
            let pair = if encoding == "utf16le" {
                code.to_le_bytes()
            } else {
                code.to_be_bytes()
            };
            raw.extend_from_slice(&pair);
        }
        let path = fixture.write("unicode.txt", raw);
        let doc = fixture.service.read_file(&path, None).unwrap();
        assert_eq!(doc.markdown, utf16.replace("\r\n", "\n"));
        assert_eq!(doc.encoding, encoding);
        assert_eq!(doc.encoding_guessed, !bom);
    }
    let unicode = fixture.write("utf8.txt", "\u{feff}中文测试 😀");
    let doc = fixture.service.read_file(&unicode, Some("auto")).unwrap();
    assert_eq!(doc.markdown, "中文测试 😀");
    assert!(doc.bom);
    assert!(!doc.encoding_guessed);
    for (encoding, literal, raw) in [
        (
            "gb18030",
            "简体中文编码测试，山川与河流。𠀀",
            "bcf2cce5d6d0cec4b1e0c2ebb2e2cad4a3acc9bdb4a8d3ebbad3c1f7a1a3953282360d0a",
        ),
        (
            "big5",
            "繁體中文編碼測試，山川與河流。",
            "c163c5e9a4a4a4e5bd73bd58b4fab8d5a141a473a474bb50aa65ac79a1430d0a",
        ),
        (
            "shift_jis",
            "日本語の文字コードを保存します。",
            "93fa967b8cea82cc95b68e9a8352815b836882f095db91b682b582dc82b781420d0a",
        ),
        (
            "euc-kr",
            "한국어 문자 인코딩 저장 확인입니다.",
            "c7d1b1b9beee20b9aec0da20c0cec4dab5f920c0fac0e520c8aec0cec0d4b4cfb4d92e0d0a",
        ),
        (
            "windows1252",
            "Café déjà vu — naïve résumé €",
            "436166e92064e96ae02076752097206e61ef76652072e973756de920800d0a",
        ),
    ] {
        let path = fixture.write(&format!("auto-{encoding}.txt"), hex(raw).repeat(30));
        let doc = fixture.service.read_file(&path, None).unwrap();
        assert_eq!(doc.encoding, encoding, "{doc:?}");
        assert_eq!(doc.markdown, format!("{literal}\n").repeat(30));
        assert!(doc.encoding_guessed);
    }
}

#[test]
fn a_leading_bom_character_in_document_text_survives_reopening() {
    let fixture = Fixture::new();
    let path = fixture.write("开头标记.md", "原文");
    let opened = fixture.service.read_file(&path, None).unwrap();
    let text = "\u{feff}正文中的首个字符";
    let saved = fixture
        .service
        .save_file(input(Some(&path), text, Some(&opened.revision)), None)
        .unwrap();
    assert!(saved.bom);
    assert_eq!(
        fixture.service.read_file(&path, None).unwrap().markdown,
        text
    );
    assert!(fs::read(&path)
        .unwrap()
        .starts_with(b"\xef\xbb\xbf\xef\xbb\xbf"));
    let created = fixture
        .service
        .create_file(CreateInput {
            name: "新文稿".to_owned(),
            markdown: text.to_owned(),
        })
        .unwrap();
    assert_eq!(
        fixture
            .service
            .read_file(Path::new(&created.document.path), None)
            .unwrap()
            .markdown,
        text
    );
}

#[test]
fn mixed_endings_survive_multiple_local_edits_insertion_and_deletion() {
    let fixture = Fixture::new();
    let original = "\u{feff}头  \r\n换我\n保留 A\r保留 B\n删掉\r\n结尾\r\n\r";
    let file = fixture.write("混合.md", original);
    let opened = fixture.service.read_file(&file, None).unwrap();
    assert_eq!(
        opened.markdown,
        "头  \n换我\n保留 A\n保留 B\n删掉\n结尾\n\n"
    );
    fixture
        .service
        .save_file(
            input(Some(&file), &opened.markdown, Some(&opened.revision)),
            None,
        )
        .unwrap();
    assert_eq!(fs::read_to_string(&file).unwrap(), original);
    let inserted = (0..30)
        .map(|index| format!("新行 {index}\n"))
        .collect::<String>();
    let saved = fixture
        .service
        .save_file(
            input(
                Some(&file),
                format!("头  \n换完\n保留 A\n{inserted}保留 B\n结尾\n\n"),
                Some(&opened.revision),
            ),
            None,
        )
        .unwrap();
    let expected = format!(
        "\u{feff}头  \r\n换完\n保留 A\r{}保留 B\n结尾\r\n\r",
        inserted.replace('\n', "\r\n")
    );
    assert_eq!(fs::read_to_string(&file).unwrap(), expected);
    fixture
        .service
        .save_preferences(json!({"lineEnding":"lf"}).as_object().unwrap().clone())
        .unwrap();
    fixture
        .service
        .save_file(
            input(Some(&file), &saved.markdown, Some(&saved.revision)),
            None,
        )
        .unwrap();
    assert_eq!(
        fs::read_to_string(&file).unwrap(),
        format!("\u{feff}{}", saved.markdown)
    );
}

#[test]
fn fifty_mib_chinese_txt_roundtrips_and_editing_tail_only_changes_exact_bytes() {
    const LIMIT: usize = 50 * 1024 * 1024;
    let fixture = Fixture::new();
    let header = "\u{feff}第一章 开始\r\n".as_bytes();
    let row = "山川与河流之间的故事，作者记录人物生活的变化。\n山川与河流之间的故事。\r山川与河流之间的故事。\r\n".as_bytes();
    let tail = "\n第五百章 尾章未改 \r\n尾随空格  \r\n\r\n".as_bytes();
    let mut raw = Vec::with_capacity(LIMIT);
    raw.extend_from_slice(header);
    while raw.len() + tail.len() + row.len() <= LIMIT {
        raw.extend_from_slice(row);
    }
    raw.resize(LIMIT - tail.len(), b'A');
    raw.extend_from_slice(tail);
    assert_eq!(raw.len(), LIMIT);
    let source = fixture.write("五十 MiB 小说.txt", &raw);
    let opened = fixture.service.read_file(&source, None).unwrap();
    assert!(opened.markdown.starts_with("第一章 开始\n"));
    assert!(opened
        .markdown
        .ends_with("第五百章 尾章未改 \n尾随空格  \n\n"));
    let unchanged = fixture
        .service
        .save_file(
            input(Some(&source), &opened.markdown, Some(&opened.revision)),
            None,
        )
        .unwrap();
    assert_eq!(unchanged.revision, opened.revision);
    assert_eq!(fs::read(&source).unwrap(), raw);
    let edited = opened.markdown.replace("尾章未改", "尾章已改");
    let expected = LIMIT - tail.len() + "\n第五百章 尾章".len();
    raw[expected..expected + "已".len()].copy_from_slice("已".as_bytes());
    let saved = fixture
        .service
        .save_file(input(Some(&source), &edited, Some(&opened.revision)), None)
        .unwrap();
    assert_eq!(fs::read(&source).unwrap(), raw);
    assert_eq!(
        fixture.service.read_file(&source, None).unwrap().markdown,
        edited
    );
    let oversize_save = fixture
        .service
        .save_file(
            input(Some(&source), format!("{edited}X"), Some(&saved.revision)),
            None,
        )
        .unwrap_err();
    assert!(oversize_save.to_string().contains("50 MiB"));
    assert_eq!(fs::read(&source).unwrap(), raw);
    let too_large = fixture.write("超限.txt", b"");
    fs::OpenOptions::new()
        .write(true)
        .open(&too_large)
        .unwrap()
        .set_len(LIMIT as u64 + 1)
        .unwrap();
    assert!(fixture
        .service
        .read_file(&too_large, None)
        .unwrap_err()
        .to_string()
        .contains("50 MiB"));
    no_temps(&fixture.root);
}

#[test]
fn rejects_lossy_reencoding_binary_bad_utf8_and_wrong_gbk() {
    let fixture = Fixture::new();
    let raw = hex("436166e920726573756de90d0a");
    let path = fixture.write("ANSI.txt", &raw);
    let record = fixture
        .service
        .read_file(&path, Some("windows1252"))
        .unwrap();
    let edit = format!("{}新字符 😀\n", record.markdown);
    let error = fixture
        .service
        .save_file(input(Some(&path), &edit, Some(&record.revision)), None)
        .unwrap_err();
    assert!(error.to_string().contains("无法完整表示"));
    assert_eq!(fs::read(&path).unwrap(), raw);
    let target = fixture.outside.join("转为 UTF-8.txt");
    let mut request = input(Some(&path), &edit, Some(&record.revision));
    request.encoding = Some("utf8".to_owned());
    fixture.service.save_file(request, Some(&target)).unwrap();
    assert_eq!(
        fs::read_to_string(&target).unwrap(),
        edit.replace('\n', "\r\n")
    );
    assert_eq!(fs::read(&path).unwrap(), raw);
    for (name, bytes, encoding, message) in [
        ("binary.txt", b"text\0binary".to_vec(), None, "二进制"),
        ("utf8.txt", hex("c328"), Some("utf8"), "不符合"),
        ("utf32.txt", hex("fffe0000"), None, "UTF-32"),
        ("gbk.txt", hex("95328236"), Some("gbk"), "不符合"),
    ] {
        let path = fixture.write(name, &bytes);
        assert!(fixture
            .service
            .read_file(&path, encoding)
            .unwrap_err()
            .to_string()
            .contains(message));
        assert_eq!(fs::read(&path).unwrap(), bytes);
    }
    no_temps(&fixture.root);
    no_temps(&fixture.outside);
}

#[test]
fn parallel_saves_have_one_winner_and_external_modification_requires_a_new_baseline() {
    let fixture = Fixture::new();
    let path = fixture.write("共同.md", "有限基线");
    let doc = fixture.service.read_file(&path, None).unwrap();
    let results = std::thread::scope(|scope| {
        let first = scope.spawn(|| {
            fixture
                .service
                .save_file(input(Some(&path), "草稿甲", Some(&doc.revision)), None)
        });
        let second = scope.spawn(|| {
            fixture
                .service
                .save_file(input(Some(&path), "草稿乙", Some(&doc.revision)), None)
        });
        [first.join().unwrap(), second.join().unwrap()]
    });
    let winner = results
        .iter()
        .find_map(|value| value.as_ref().ok())
        .unwrap();
    assert_eq!(
        results
            .iter()
            .filter(|value| matches!(value, Err(StorageError::Conflict)))
            .count(),
        1
    );
    assert_eq!(fs::read_to_string(&path).unwrap(), winner.markdown);
    fs::write(&path, "外部更新\r\n").unwrap();
    assert!(matches!(
        fixture
            .service
            .save_file(input(Some(&path), "我的改动", Some(&winner.revision)), None),
        Err(StorageError::Conflict)
    ));
    assert!(matches!(
        fixture
            .service
            .save_file(input(Some(&path), "我的改动", None), None),
        Err(StorageError::Conflict)
    ));
    assert_eq!(fs::read_to_string(&path).unwrap(), "外部更新\r\n");
    let fresh = fixture.service.read_file(&path, None).unwrap();
    fixture
        .service
        .save_file(input(Some(&path), "合并\n", Some(&fresh.revision)), None)
        .unwrap();
    assert_eq!(fs::read_to_string(&path).unwrap(), "合并\r\n");
    no_temps(&fixture.root);
}

#[test]
fn final_recheck_preserves_external_edits_and_exclusive_save_as_keeps_new_files() {
    let fixture = Fixture::new();
    let path = fixture.write("临时写入.md", "原始");
    let opened = fixture.service.read_file(&path, None).unwrap();
    let staged = paths::stage(&path, b"candidate").unwrap();
    fs::write(&path, "暂存落盘后外部修改").unwrap();
    assert!(matches!(
        files::commit_document(&path, staged, Some(&opened.revision)),
        Err(StorageError::Conflict)
    ));
    assert_eq!(fs::read_to_string(&path).unwrap(), "暂存落盘后外部修改");
    let destination = fixture.outside.join("另存目标.txt");
    let staged = paths::stage(&destination, b"candidate").unwrap();
    fs::write(&destination, "外部创建的同名文稿").unwrap();
    assert!(files::commit_document(&destination, staged, None).is_err());
    assert_eq!(
        fs::read_to_string(&destination).unwrap(),
        "外部创建的同名文稿"
    );
    no_temps(&fixture.root);
    no_temps(&fixture.outside);
}

#[cfg(windows)]
#[test]
fn readonly_destination_failure_keeps_original_and_does_not_poison_next_save() {
    let fixture = Fixture::new();
    let path = fixture.write("受保护.md", "原文");
    let doc = fixture.service.read_file(&path, None).unwrap();
    let original_permissions = fs::metadata(&path).unwrap().permissions();
    let mut readonly = original_permissions.clone();
    readonly.set_readonly(true);
    fs::set_permissions(&path, readonly).unwrap();
    let failure = fixture
        .service
        .save_file(input(Some(&path), "还未提交", Some(&doc.revision)), None);
    fs::set_permissions(&path, original_permissions).unwrap();
    assert!(failure.is_err());
    assert_eq!(fs::read_to_string(&path).unwrap(), "原文");
    no_temps(&fixture.root);
    fixture
        .service
        .save_file(input(Some(&path), "成功提交", Some(&doc.revision)), None)
        .unwrap();
    assert_eq!(fs::read_to_string(&path).unwrap(), "成功提交");
}

#[test]
fn path_authorization_and_new_document_preserve_other_files() {
    let fixture = Fixture::new();
    let external = fixture.outside.join("选中文稿.md");
    let sibling = fixture.outside.join("外部同目录.md");
    fs::write(&external, "授权内容").unwrap();
    fs::write(&sibling, "其他文稿").unwrap();
    let prefix = fixture._temp.path().join("工作区 文稿-相邻");
    fs::create_dir(&prefix).unwrap();
    let prefix_file = prefix.join("边界外.md");
    fs::write(&prefix_file, "边界外").unwrap();
    assert!(fixture.service.read_file(&external, None).is_err());
    assert!(fixture.service.read_file(&prefix_file, None).is_err());
    assert!(fixture
        .service
        .read_file(&fixture.root.join("..\\外部 文件\\选中文稿.md"), None)
        .is_err());
    let alias = fixture.root.join("正常.md:隐藏.md");
    assert!(fixture.service.read_file(&alias, None).is_err());
    assert!(fixture
        .service
        .save_file(input(None, "无效", None), Some(&alias))
        .is_err());
    assert_eq!(
        fixture
            .service
            .read_file(&fixture.service.grant_file(&external).unwrap(), None)
            .unwrap()
            .markdown,
        "授权内容"
    );
    assert!(fixture.service.read_file(&sibling, None).is_err());
    assert!(fixture.service.open_recent_file(&sibling).is_err());
    let duplicate = fixture.write("文稿.md", "保留原文");
    for name in [
        "文稿.md",
        "../escape.md",
        "CON.md",
        "COM¹.txt",
        "bad?.md",
        "扩展名.exe",
    ] {
        assert!(
            fixture
                .service
                .create_file(CreateInput {
                    name: name.to_owned(),
                    markdown: "新文稿".to_owned()
                })
                .is_err(),
            "{name}"
        );
    }
    assert_eq!(fs::read_to_string(duplicate).unwrap(), "保留原文");
    assert_eq!(
        fixture
            .service
            .create_file(CreateInput {
                name: "正常新文稿".to_owned(),
                markdown: "新文稿".to_owned()
            })
            .unwrap()
            .document
            .name,
        "正常新文稿.md"
    );
}

#[test]
fn html_extensions_are_editable_and_visible_in_the_workspace() {
    let fixture = Fixture::new();
    let raw = "\u{feff}<!doctype html>\r\n<p>原文</p>\r\n<script>example()</script>\r\n";
    let normalized = "<!doctype html>\n<p>原文</p>\n<script>example()</script>\n";
    let edited = normalized.replace("原文", "改稿");
    let expected = raw.replace("原文", "改稿");
    let names = ["小写.html", "短扩展名.htm", "混合.HtMl", "大写.HTM"];

    for name in names {
        let source = fixture.write(name, raw);
        let opened = fixture.service.read_file(&source, None).unwrap();
        assert_eq!(opened.name, name);
        assert_eq!(opened.markdown, normalized);
        assert_eq!(opened.encoding, "utf8");
        assert!(opened.bom);
        assert!(opened.binary_base64.is_none());
        let unchanged = fixture
            .service
            .save_file(
                input(Some(&source), normalized, Some(&opened.revision)),
                None,
            )
            .unwrap();
        assert_eq!(unchanged.revision, opened.revision);
        assert_eq!(fs::read_to_string(&source).unwrap(), raw);

        let copy = fixture.outside.join(format!("副本-{name}"));
        let saved_copy = fixture
            .service
            .save_file(
                input(Some(&source), &edited, Some(&opened.revision)),
                Some(&copy),
            )
            .unwrap();
        assert_eq!(fs::read_to_string(&copy).unwrap(), expected);
        assert_eq!(fs::read_to_string(&source).unwrap(), raw);
        assert_eq!(
            fixture.service.read_file(&copy, None).unwrap().revision,
            saved_copy.revision
        );
        fixture
            .service
            .save_file(input(Some(&source), &edited, Some(&opened.revision)), None)
            .unwrap();
        assert_eq!(fs::read_to_string(&source).unwrap(), expected);
    }

    let folder = fixture.root.join("子目录");
    fs::create_dir(&folder).unwrap();
    fs::write(folder.join("页面.HTm"), "<p>子目录</p>").unwrap();
    fixture.write("不是文稿.htmlx", "<p>排除</p>");
    let created = fixture
        .service
        .create_file(CreateInput {
            name: "新建.HtM".to_owned(),
            markdown: "<p>新建</p>".to_owned(),
        })
        .unwrap();
    assert_eq!(created.document.name, "新建.HtM");
    assert_eq!(
        fs::read_to_string(&created.document.path).unwrap(),
        "<p>新建</p>"
    );
    let workspace = fixture.service.workspace(true).unwrap();
    for name in names.into_iter().chain(["新建.HtM"]) {
        assert!(
            workspace.tree.iter().any(|node| node.name == name),
            "{name}"
        );
    }
    assert!(!workspace
        .tree
        .iter()
        .any(|node| node.name == "不是文稿.htmlx"));
    let directory = workspace
        .tree
        .iter()
        .find(|node| node.name == "子目录")
        .unwrap();
    assert!(directory
        .children
        .as_ref()
        .unwrap()
        .iter()
        .any(|node| node.name == "页面.HTm"));
    assert_eq!(workspace.document.unwrap().markdown, "<p>子目录</p>");
    assert!(fixture
        .service
        .read_file(&fixture.root.join("不是文稿.htmlx"), None)
        .is_err());
}

#[test]
fn html_uses_the_existing_encoding_and_lossless_save_rules() {
    let fixture = Fixture::new();
    let original = "<p>中文 😀</p>\r\n";
    let utf16 = |text: &str| {
        let mut bytes = vec![0xff, 0xfe];
        for unit in text.encode_utf16() {
            bytes.extend_from_slice(&unit.to_le_bytes());
        }
        bytes
    };
    let path = fixture.write("编码.html", utf16(original));
    let opened = fixture.service.read_file(&path, None).unwrap();
    assert_eq!(opened.encoding, "utf16le");
    assert!(opened.bom);
    assert_eq!(opened.markdown, "<p>中文 😀</p>\n");
    fixture
        .service
        .save_file(
            input(Some(&path), &opened.markdown, Some(&opened.revision)),
            None,
        )
        .unwrap();
    assert_eq!(fs::read(&path).unwrap(), utf16(original));
    fixture
        .service
        .save_file(
            input(Some(&path), "<p>修改 😀</p>\n", Some(&opened.revision)),
            None,
        )
        .unwrap();
    assert_eq!(fs::read(&path).unwrap(), utf16("<p>修改 😀</p>\r\n"));

    let legacy = fixture.write("西文.HTM", b"<p>Caf\xe9</p>\r\n");
    let opened = fixture
        .service
        .read_file(&legacy, Some("windows1252"))
        .unwrap();
    assert_eq!(opened.markdown, "<p>Café</p>\n");
    assert!(fixture
        .service
        .save_file(
            input(Some(&legacy), "<p>Café 中文</p>\n", Some(&opened.revision)),
            None
        )
        .is_err());
    assert_eq!(fs::read(&legacy).unwrap(), b"<p>Caf\xe9</p>\r\n");
    let mut request = input(Some(&legacy), "<p>Café 中文</p>\n", Some(&opened.revision));
    request.encoding = Some("utf8".to_owned());
    let copy = fixture.outside.join("转换.html");
    fixture.service.save_file(request, Some(&copy)).unwrap();
    assert_eq!(fs::read_to_string(&copy).unwrap(), "<p>Café 中文</p>\r\n");
    assert_eq!(fs::read(&legacy).unwrap(), b"<p>Caf\xe9</p>\r\n");
}

#[test]
fn html_external_grants_recent_files_and_conflicts_keep_their_boundaries() {
    let fixture = Fixture::new();
    let external = fixture.outside.join("授权.HTML");
    let sibling = fixture.outside.join("未授权.htm");
    fs::write(&external, "<p>初始</p>\r\n").unwrap();
    fs::write(&sibling, "<p>相邻</p>").unwrap();
    assert!(fixture.service.read_file(&external, None).is_err());
    assert!(fixture
        .service
        .save_file(input(Some(&external), "未授权", None), None)
        .is_err());
    let granted = fixture.service.grant_file(&external).unwrap();
    let opened = fixture.service.read_file(&granted, None).unwrap();
    assert!(fixture.service.read_file(&sibling, None).is_err());
    assert!(fixture
        .service
        .read_file(&fixture.root.join("../外部 文件/授权.HTML"), None)
        .is_err());
    fixture.service.remember_document(&granted).unwrap();
    let reloaded = Storage::open(&fixture.data, Some(&fixture.root)).unwrap();
    assert_eq!(
        reloaded.workspace(true).unwrap().document.unwrap().name,
        "授权.HTML"
    );
    assert_eq!(
        reloaded.open_recent_file(&granted).unwrap().markdown,
        opened.markdown
    );
    assert!(reloaded.read_file(&sibling, None).is_err());

    fs::write(&external, "<p>外部修改</p>\r\n").unwrap();
    assert!(matches!(
        fixture.service.save_file(
            input(Some(&granted), "<p>我的修改</p>\n", Some(&opened.revision)),
            None
        ),
        Err(StorageError::Conflict)
    ));
    assert!(matches!(
        fixture
            .service
            .save_file(input(Some(&granted), "<p>我的修改</p>\n", None), None),
        Err(StorageError::Conflict)
    ));
    assert_eq!(
        fs::read_to_string(&external).unwrap(),
        "<p>外部修改</p>\r\n"
    );
    let copy = fixture.outside.join("冲突副本.htm");
    fixture
        .service
        .save_file(
            input(Some(&granted), "<p>我的修改</p>\n", Some(&opened.revision)),
            Some(&copy),
        )
        .unwrap();
    assert_eq!(fs::read_to_string(&copy).unwrap(), "<p>我的修改</p>\r\n");
    assert_eq!(
        fs::read_to_string(&external).unwrap(),
        "<p>外部修改</p>\r\n"
    );
    assert!(fixture.service.read_file(&sibling, None).is_err());
    no_temps(&fixture.outside);
}

#[test]
fn html_keeps_the_existing_size_limit_for_reads_and_writes() {
    let fixture = Fixture::new();
    let source = fixture.write("大小.html", "<p>原文</p>");
    let opened = fixture.service.read_file(&source, None).unwrap();
    let oversized = "a".repeat(codec::MAX_BYTES + 1);
    assert!(fixture
        .service
        .save_file(
            input(Some(&source), oversized, Some(&opened.revision)),
            None
        )
        .unwrap_err()
        .to_string()
        .contains("50 MiB"));
    assert_eq!(fs::read_to_string(&source).unwrap(), "<p>原文</p>");
    for name in ["超限.html", "超限.HTM"] {
        let path = fixture.root.join(name);
        fs::File::create(&path)
            .unwrap()
            .set_len(codec::MAX_BYTES as u64 + 1)
            .unwrap();
        assert!(fixture
            .service
            .read_file(&path, None)
            .unwrap_err()
            .to_string()
            .contains("50 MiB"));
        assert!(fixture
            .service
            .save_file(input(None, "<p>新内容</p>", None), Some(&path))
            .is_err());
        assert_eq!(
            fs::metadata(&path).unwrap().len(),
            codec::MAX_BYTES as u64 + 1
        );
    }
    no_temps(&fixture.root);
}

#[test]
fn xmind_uses_the_document_wire_shape_and_remains_readonly() {
    let fixture = Fixture::new();
    let archive = b"PK\x03\x04\0\xff";
    let file = fixture.outside.join("思维导图.xmind");
    fs::write(&file, archive).unwrap();
    assert!(fixture.service.read_file(&file, None).is_err());
    let granted = fixture.service.grant_file(&file).unwrap();
    let doc = fixture.service.read_file(&granted, None).unwrap();
    let serialized = serde_json::to_value(&doc).unwrap();
    assert_eq!(serialized["binaryBase64"], "UEsDBAD/");
    assert!(serialized.get("encoding").is_none());
    assert_eq!(doc.name, "思维导图.xmind");
    assert!(fixture.service.read_file(&file, Some("utf8")).is_err());
    assert!(fixture
        .service
        .save_file(input(Some(&file), "改稿", Some(&doc.revision)), None)
        .is_err());
    assert!(fixture
        .service
        .save_file(input(None, "改稿", None), Some(&file))
        .is_err());
    assert_eq!(fs::read(&file).unwrap(), archive);
    fixture.service.remember_document(&granted).unwrap();
    let reloaded = Storage::open(&fixture.data, Some(&fixture.root)).unwrap();
    assert_eq!(
        reloaded.open_recent_file(&granted).unwrap().revision,
        doc.revision
    );
}

#[cfg(windows)]
#[test]
fn windows_junction_ancestors_are_rejected_by_grant_read_save_and_tree() {
    use std::process::Command;
    let fixture = Fixture::new();
    let target = fixture.outside.join("目标.md");
    fs::write(&target, "不经联接读取").unwrap();
    let junction = fixture.root.join("文稿联接");
    let output = Command::new("cmd.exe")
        .args(["/D", "/C", "mklink", "/J"])
        .arg(&junction)
        .arg(&fixture.outside)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let path = junction.join("目标.md");
    assert!(fixture.service.grant_file(&path).is_err());
    assert!(fixture.service.read_file(&path, None).is_err());
    assert!(fixture
        .service
        .save_file(input(None, "未授权", None), Some(&path))
        .is_err());
    let html_target = fixture.outside.join("目标.HTML");
    fs::write(&html_target, "<p>不经联接读取</p>").unwrap();
    let html_path = junction.join("目标.HTML");
    assert!(fixture.service.grant_file(&html_path).is_err());
    assert!(fixture.service.read_file(&html_path, None).is_err());
    assert!(fixture
        .service
        .save_file(input(None, "未授权", None), Some(&html_path))
        .is_err());
    assert_eq!(
        fs::read_to_string(html_target).unwrap(),
        "<p>不经联接读取</p>"
    );
    assert!(!fixture
        .service
        .workspace(false)
        .unwrap()
        .tree
        .iter()
        .any(|node| node.name == "文稿联接"));
    assert_eq!(fs::read_to_string(target).unwrap(), "不经联接读取");
    fs::remove_dir(junction).unwrap();
}

#[test]
fn all_shipped_preferences_validate_and_roundtrip_in_a_fresh_profile() {
    let fixture = Fixture::new();
    let defaults = fixture.service.preferences().unwrap();
    assert_eq!(defaults.len(), 52);
    assert_eq!(defaults["arrowScrollStep"], 48);
    assert_eq!(defaults["uiLanguage"], "system");
    let profile: serde_json::Value = serde_json::from_str(r#"{
        "autoSave":true,"autoSaveDelay":3500,"restoreLastFile":false,"saveOnSwitch":true,
        "showHiddenFiles":true,"rememberRecent":false,"autoHideMenuBar":true,"alwaysOnTop":true,
        "theme":"night","fontFamily":"sans","fontSize":21,"lineHeight":2.2,"contentWidth":900,
        "codeFontFamily":"Consolas","codeFontSize":17,"sourceFontSize":18,"showStatusBar":false,
        "showWordCount":false,"wordsPerMinute":320,"showToolbar":false,"showOutline":false,
        "underlineLinks":false,"headingAutoNumber":true,"typewriter":true,"arrowScrollStep":96,
        "sourceLineNumbers":false,"sourceWordWrap":false,"tabSize":4,"spellcheck":true,
        "copyMarkdownByDefault":true,"lineWiseCopyCut":false,"lineEnding":"crlf","markdownShortcuts":false,
        "pasteMarkdown":false,"autoPairBrackets":false,"autoPairQuotes":false,"smartPunctuation":true,
        "highlightEnabled":false,"superscriptEnabled":false,"subscriptEnabled":false,"markdownBullet":"+",
        "imageInsertAction":"copy","imageFolder":"assets/中文 images","preferRelativeImages":false,
        "exportPageSize":"Letter","exportLandscape":true,"exportMargin":25,"exportPrintBackground":false,
        "exportIncludeTitle":true,"exportFontSize":13,"exportOpenAfter":true,"uiLanguage":"en"
    }"#).unwrap();
    let patch = profile.as_object().unwrap();
    assert!(patch.keys().eq(defaults.keys()));
    assert!(patch.iter().all(|(key, value)| &defaults[key] != value));
    assert_eq!(
        fixture.service.save_preferences(patch.clone()).unwrap(),
        *patch
    );
    let before = fs::read(fixture.data.join("preferences.json")).unwrap();
    for invalid in [
        json!({"fontSize":25,"arrowScrollStep":241}),
        json!({"__proto__":{}}),
        json!({"fontSize":"24"}),
        json!({"tabSize":3}),
        json!({"imageFolder":"assets/../outside"}),
        json!({"lineEnding":"native"}),
    ] {
        assert!(fixture
            .service
            .save_preferences(invalid.as_object().unwrap().clone())
            .is_err());
    }
    assert_eq!(
        fs::read(fixture.data.join("preferences.json")).unwrap(),
        before
    );
    let reloaded = Storage::open(&fixture.data, Some(&fixture.root)).unwrap();
    assert_eq!(reloaded.preferences().unwrap(), *patch);
    assert_eq!(reloaded.reset_preferences().unwrap(), defaults);
    let second = Storage::open(&fixture.data, Some(&fixture.root)).unwrap();
    assert_eq!(second.preferences().unwrap(), defaults);
}

#[test]
fn workspace_samples_recent_hidden_and_selection_follow_the_profile() {
    let fixture = Fixture::new();
    let standalone = fixture._temp.path().join("默认档案");
    let storage = Storage::open(&standalone, None).unwrap();
    let initial = storage.workspace(true).unwrap();
    assert_eq!(initial.tree.len(), 3);
    assert_eq!(initial.document.unwrap().name, "01 开始使用.md");
    let samples = storage.root().unwrap();
    fs::remove_file(samples.join("01 开始使用.md")).unwrap();
    assert_eq!(
        Storage::open(&standalone, None)
            .unwrap()
            .workspace(false)
            .unwrap()
            .tree
            .len(),
        2
    );
    fixture.write("阅读 10.txt", "十");
    fixture.write("阅读 2.txt", "二");
    fixture.write(".隐藏.md", "隐藏");
    let listed = fixture.service.workspace(false).unwrap();
    assert!(listed.document.is_none());
    #[cfg(windows)]
    assert_eq!(listed.tree[0].name, "阅读 2.txt");
    assert_eq!(listed.tree.len(), 2);
    fixture
        .service
        .save_preferences(json!({"showHiddenFiles":true}).as_object().unwrap().clone())
        .unwrap();
    assert_eq!(fixture.service.workspace(false).unwrap().tree.len(), 3);

    let external = fixture.outside.join("外部 文章.md");
    fs::write(&external, "独立授权").unwrap();
    let granted = fixture.service.grant_file(&external).unwrap();
    fixture.service.remember_document(&granted).unwrap();
    fixture.service.remember_document(&granted).unwrap();
    assert_eq!(
        fixture.service.recent_files().unwrap(),
        vec![granted.clone()]
    );
    let new_instance = Storage::open(&fixture.data, Some(&fixture.root)).unwrap();
    assert_eq!(
        new_instance
            .workspace(true)
            .unwrap()
            .document
            .unwrap()
            .markdown,
        "独立授权"
    );
    assert_eq!(
        new_instance.open_recent_file(&granted).unwrap().markdown,
        "独立授权"
    );
    new_instance.clear_recent().unwrap();
    assert!(new_instance.recent_files().unwrap().is_empty());
    assert_eq!(
        new_instance
            .workspace(true)
            .unwrap()
            .document
            .unwrap()
            .markdown,
        "独立授权"
    );
    new_instance
        .save_preferences(
            json!({"restoreLastFile":false,"rememberRecent":false})
                .as_object()
                .unwrap()
                .clone(),
        )
        .unwrap();
    let picked = new_instance.select_workspace(&fixture.outside).unwrap();
    assert_eq!(picked.document.unwrap().markdown, "独立授权");
    assert_eq!(
        Storage::open(&fixture.data, None).unwrap().root().unwrap(),
        Path::new(&picked.root)
    );
}

#[test]
fn image_resolution_handles_authorized_copy_embed_and_percent_encoded_paths() {
    let fixture = Fixture::new();
    let doc = fixture.write("图片文稿.md", "内容");
    let image = fixture.outside.join("展示 图 (#).png");
    let content = b"\x89PNG\r\n\x1a\n";
    fs::write(&image, content).unwrap();
    let url = fixture.service.pick_image(None, &image).unwrap().src;
    assert_eq!(url, "data:image/png;base64,iVBORw0KGgo=");
    let resolve = |src: String| {
        fixture.service.resolve_image(ImageSource {
            document_path: Some(doc.to_str().unwrap().to_owned()),
            src,
        })
    };
    assert!(resolve(image.to_str().unwrap().to_owned())
        .unwrap()
        .is_none());
    assert!(resolve("https://example.invalid/remote.png".to_owned())
        .unwrap()
        .is_none());
    fixture
        .service
        .save_preferences(
            json!({"imageInsertAction":"copy","imageFolder":"assets/中文 图"})
                .as_object()
                .unwrap()
                .clone(),
        )
        .unwrap();
    assert!(fixture.service.pick_image(None, &image).is_err());
    let stored = fixture.service.pick_image(Some(&doc), &image).unwrap();
    assert!(stored.src.starts_with("assets/%E4%B8%AD"));
    assert_eq!(stored.alt, "展示 图 (#).png");
    assert_eq!(resolve(stored.src).unwrap().unwrap(), url);
    fixture
        .service
        .save_preferences(
            json!({"preferRelativeImages":false})
                .as_object()
                .unwrap()
                .clone(),
        )
        .unwrap();
    let absolute = fixture.service.pick_image(Some(&doc), &image).unwrap();
    assert!(absolute.src.starts_with("file:"));
    assert_eq!(resolve(absolute.src).unwrap().unwrap(), url);
    let big = fixture.outside.join("过大.png");
    fs::File::create(&big)
        .unwrap()
        .set_len(8 * 1024 * 1024 + 1)
        .unwrap();
    assert!(fixture.service.pick_image(Some(&doc), &big).is_err());
}

#[test]
fn legacy_snapshot_is_read_only_and_stale_or_missing_draft_baselines_cannot_overwrite() {
    let fixture = Fixture::new();
    let legacy = fixture._temp.path().join("旧档案快照");
    fs::create_dir(&legacy).unwrap();
    let pref_file = legacy.join("preferences.json");
    let workspace_file = legacy.join("workspace.json");
    let old_profile = serde_json::to_vec(&json!({"version":1,"preferences":{"theme":"night","arrowScrollStep":155,"fontSize":"错误值"}})).unwrap();
    let old_workspace = serde_json::to_vec(&json!({"root":fixture.root})).unwrap();
    fs::write(&pref_file, &old_profile).unwrap();
    fs::write(&workspace_file, &old_workspace).unwrap();
    let path = fixture.write("外部改写.md", "原始磁盘\n");
    let original = fixture.service.read_file(&path, None).unwrap();
    fs::write(&path, "更新磁盘\n").unwrap();
    let no_history = fixture.write("历史未知.md", "不同的磁盘\n");
    let mut source = LegacySnapshot {
        preferences_file: Some(pref_file.clone()),
        workspace_file: Some(workspace_file.clone()),
        drafts: Vec::new(),
    };
    let values = std::collections::BTreeMap::from([
        (
            format!("inkstone:draft:v1:{}", path.display()),
            json!({"markdown":"旧草稿\n","baseRevision":original.revision}).to_string(),
        ),
        (
            format!("inkstone:draft:v1:{}", no_history.display()),
            json!({"markdown":"缺基线旧草稿\n"}).to_string(),
        ),
        (
            "inkstone:draft:v1:__untitled".to_owned(),
            json!({"markdown":"旧未命名","baseRevision":""}).to_string(),
        ),
    ]);
    assert!(source.add_web_storage(values).is_empty());
    let migration = fixture.service.migrate_legacy(&source).unwrap();
    assert_eq!(
        (
            migration.imported_preferences,
            migration.imported_workspace,
            migration.imported_drafts
        ),
        (1, 1, 3)
    );
    assert!(migration.errors.is_empty());
    assert_eq!(
        fixture.service.preferences().unwrap()["arrowScrollStep"],
        155
    );
    assert_eq!(fixture.service.preferences().unwrap()["fontSize"], 16);
    assert_eq!(
        fixture.service.load_draft(None).unwrap().unwrap().markdown,
        "旧未命名"
    );
    assert_eq!(fs::read(&pref_file).unwrap(), old_profile);
    assert_eq!(fs::read(&workspace_file).unwrap(), old_workspace);

    let service = Storage::open(&fixture.data, Some(&fixture.root)).unwrap();
    let disk = service.read_file(&path, None).unwrap();
    let draft = service.load_draft(Some(&path)).unwrap().unwrap();
    assert_ne!(draft.base_revision.as_deref(), Some(disk.revision.as_str()));
    assert!(draft.base_markdown.is_none());
    assert!(matches!(
        service.save_file(
            input(Some(&path), &draft.markdown, draft.base_revision.as_deref()),
            None
        ),
        Err(StorageError::Conflict)
    ));
    // Even if a caller sends the freshly opened disk revision, the persisted
    // stale draft still guards the destination, including Save As to itself.
    assert!(service
        .save_draft(
            Some(&path),
            Draft {
                markdown: draft.markdown.clone(),
                base_revision: Some(disk.revision.clone()),
                base_markdown: Some(disk.markdown.clone())
            }
        )
        .is_err());
    assert!(matches!(
        service.save_file(
            input(Some(&path), &draft.markdown, Some(&disk.revision)),
            Some(&path)
        ),
        Err(StorageError::Conflict)
    ));
    let copy = fixture.outside.join("恢复副本.md");
    service
        .save_file(
            input(Some(&path), &draft.markdown, draft.base_revision.as_deref()),
            Some(&copy),
        )
        .unwrap();
    assert_eq!(fs::read_to_string(&copy).unwrap(), draft.markdown);
    assert_eq!(fs::read_to_string(&path).unwrap(), "更新磁盘\n");
    let disk_without_history = service.read_file(&no_history, None).unwrap();
    let without_history = service.load_draft(Some(&no_history)).unwrap().unwrap();
    assert_eq!(without_history.base_revision, None);
    assert!(matches!(
        service.save_file(
            input(
                Some(&no_history),
                &without_history.markdown,
                Some(&disk_without_history.revision)
            ),
            None
        ),
        Err(StorageError::Conflict)
    ));
    assert_eq!(fs::read_to_string(&no_history).unwrap(), "不同的磁盘\n");

    service.remove_draft(Some(&path)).unwrap();
    let repeated = service.migrate_legacy(&source).unwrap();
    assert_eq!(
        (
            repeated.imported_preferences,
            repeated.imported_workspace,
            repeated.imported_drafts
        ),
        (0, 0, 0)
    );
    assert!(repeated.errors.is_empty());
    assert!(service.load_draft(Some(&path)).unwrap().is_none());
    assert!(fixture.data.join("legacy-migration-v1.json").is_file());
}

#[test]
fn persisted_large_new_draft_keeps_matching_original_base_and_existing_record_priority() {
    let fixture = Fixture::new();
    let path = fixture.write("新草稿.txt", "磁盘比较版本");
    let original = fixture.service.read_file(&path, None).unwrap();
    let large = "未保存的中文段落\n".repeat(70_000);
    assert!(large.len() > 1024 * 1024);
    let draft = Draft {
        markdown: large.clone(),
        base_revision: Some(original.revision.clone()),
        base_markdown: Some(original.markdown.clone()),
    };
    fixture.service.save_draft(Some(&path), draft).unwrap();
    let source = LegacySnapshot {
        drafts: vec![(
            Some(path.clone()),
            Draft {
                markdown: "旧记录".to_owned(),
                base_revision: None,
                base_markdown: None,
            },
        )],
        ..LegacySnapshot::default()
    };
    assert_eq!(
        fixture
            .service
            .migrate_legacy(&source)
            .unwrap()
            .imported_drafts,
        0
    );
    let recreated = Storage::open(&fixture.data, Some(&fixture.root)).unwrap();
    let loaded = recreated.load_draft(Some(&path)).unwrap().unwrap();
    assert_eq!(loaded.markdown, large);
    assert_eq!(loaded.base_markdown, Some(original.markdown));
    assert_eq!(
        loaded.base_revision.as_deref(),
        Some(original.revision.as_str())
    );
    recreated
        .save_file(
            input(
                Some(&path),
                loaded.markdown,
                loaded.base_revision.as_deref(),
            ),
            None,
        )
        .unwrap();
    assert_eq!(fs::read_to_string(&path).unwrap(), large);
}

#[test]
fn late_recovery_retains_both_drafts_and_rejects_stale_cleanup() {
    let f = Fixture::new();
    let path = f.write("late.md", "disk");
    let disk = f.service.read_file(&path, None).unwrap();
    let draft = |text: &str| Draft {
        markdown: text.into(),
        base_revision: Some(disk.revision.clone()),
        base_markdown: Some(disk.markdown.clone()),
    };
    let target = Some(path.as_path());
    let old = f
        .service
        .save_draft_checked(target, draft("previous"), None)
        .unwrap();
    assert!(f
        .service
        .save_draft_checked(target, draft("unconfirmed"), None)
        .is_err());
    f.service
        .remove_draft_checked(target, Some(&old), true)
        .unwrap();
    let first = f
        .service
        .save_draft_checked(target, draft("first key"), None)
        .unwrap();
    let last = f
        .service
        .save_draft_checked(target, draft("live"), Some(&first))
        .unwrap();
    for stale in [&old, &first] {
        assert!(f
            .service
            .remove_draft_checked(target, Some(stale), false)
            .is_err());
        assert!(f
            .service
            .save_draft_checked(target, draft("stale"), Some(stale))
            .is_err());
    }
    let reopen = || Storage::open(&f.data, Some(&f.root)).unwrap();
    assert_eq!(
        reopen().load_draft(target).unwrap().unwrap().markdown,
        "live"
    );
    f.service
        .save_file(input(target, "live", Some(&disk.revision)), None)
        .unwrap();
    f.service
        .remove_draft_checked(target, Some(&last), false)
        .unwrap();
    assert!(f
        .service
        .remove_draft_checked(target, Some(&last), false)
        .is_err());
    let recovered = reopen().load_draft_versioned(target).unwrap().unwrap();
    assert_eq!(recovered.draft.markdown, "previous");
    assert_eq!(recovered.draft.base_revision, Some(disk.revision));
    assert_eq!(fs::read_to_string(&path).unwrap(), "live");
    f.service
        .remove_draft_checked(target, Some(&recovered.draft_id), false)
        .unwrap();
    assert!(reopen().load_draft(target).unwrap().is_none());
}

#[test]
fn first_page_decoder_holds_incomplete_utf8_utf16_and_crlf() {
    let text = "A😀\r\nB";
    let bytes = text.as_bytes();
    assert_eq!(
        super::codec::decode_first_page(&bytes[..3], bytes.len() as u64)
            .unwrap()
            .text,
        "A"
    );
    assert_eq!(
        super::codec::decode_first_page(&bytes[..4], bytes.len() as u64)
            .unwrap()
            .text,
        "A"
    );
    assert_eq!(
        super::codec::decode_first_page(&bytes[..5], bytes.len() as u64)
            .unwrap()
            .text,
        "A😀"
    );

    let mut utf16 = vec![0xff, 0xfe];
    for unit in text.encode_utf16() {
        utf16.extend_from_slice(&unit.to_le_bytes());
    }
    let page = super::codec::decode_first_page(&utf16[..6], utf16.len() as u64).unwrap();
    assert_eq!(page.text, "A");
    let page = super::codec::decode_first_page(&utf16[..10], utf16.len() as u64).unwrap();
    assert_eq!(page.text, "A😀\r");
    assert!(!page.text.contains('\u{fffd}'));
}

#[test]
fn preview_does_not_publish_ambiguous_utf8_before_a_legacy_suffix() {
    let f = Fixture::new();
    let mut raw = vec![b'A'; 1_048_578];
    raw[..2].copy_from_slice(&[0xc3, 0xa9]);
    raw[65536..65538].copy_from_slice(&[0xd6, 0xd0]);
    let file = f.write("ambiguous.txt", &raw);
    let mut picker = f.service.begin_picker_read(&file).unwrap();
    let tentative = picker.preview().unwrap();
    assert!(tentative.text.starts_with('é') && !tentative.text_verified);
    assert!(picker.verified_preview().unwrap().is_none());
    assert!(picker.is_complete());
    let doc = f.service.finish_document_read(picker).unwrap();
    assert_ne!(doc.encoding, "utf8");
    assert!(!doc.markdown.starts_with('é'));
    assert_eq!(doc.revision, files::digest(&raw));
    assert!(f
        .service
        .read_document_preview(Some(&file))
        .unwrap()
        .is_none());
    let mut first = false;
    f.service
        .read_document_with_first_page(&file, None, |_| first = true)
        .unwrap();
    assert!(!first);
    raw[..2].copy_from_slice(b"AB");
    let file = f.write("invariant.txt", &raw);
    let mut picker = f.service.begin_picker_read(&file).unwrap();
    let page = picker.verified_preview().unwrap().unwrap();
    assert!(page.text_verified && !picker.is_complete());
    assert!(f
        .service
        .finish_document_read(picker)
        .unwrap()
        .markdown
        .starts_with(&page.text));
    raw[..2].copy_from_slice(&[0xc3, 0xa9]);
    raw[65536..65538].copy_from_slice(b"CD");
    let file = f.write("verified.txt", &raw);
    let mut picker = f.service.begin_document_read(&file, None).unwrap();
    let page = picker.verified_preview().unwrap().unwrap();
    assert!(page.text_verified && page.text.starts_with('é') && picker.is_complete());
    assert_eq!(
        f.service.finish_document_read(picker).unwrap().revision,
        files::digest(&raw)
    );
}

#[test]
fn first_page_preview_is_bounded_normalized_and_matches_the_full_read() {
    let fixture = Fixture::new();
    let mut raw = Vec::new();
    raw.extend_from_slice(b"\xef\xbb\xbf");
    // Place CR at byte 65,535 and LF at 65,536 so the 64 KiB boundary splits CRLF.
    raw.extend(std::iter::repeat(b'A').take(65_532));
    raw.extend_from_slice(b"\r\n");
    for index in 0..30_000 {
        raw.extend_from_slice(format!("第{index:05}行 café 😀 CRLF 行尾\r\n").as_bytes());
    }
    assert!(raw.len() > 1024 * 1024);
    let path = fixture.write("large-crlf.txt", &raw);

    let preview = fixture
        .service
        .read_document_preview(Some(&path))
        .unwrap()
        .unwrap();
    assert_eq!(preview.encoding, "utf8");
    assert!(preview.bom);
    assert_eq!(preview.total_bytes, raw.len() as u64);
    assert_eq!(preview.head_bytes, 65_536);
    assert_eq!(preview.text, "A".repeat(65_532));
    assert!(!preview.text.ends_with('\r'));
    assert!(!preview.text.contains('\r'));

    // The production record is normalized too, so the bounded prefix is a true
    // prefix and cannot trigger a false "file changed" notice.
    let full = fixture.service.read_file(&path, None).unwrap();
    assert!(full.markdown.starts_with(&preview.text));
    assert_eq!(full.markdown.as_bytes()[preview.text.len()], b'\n');
}

#[test]
fn nonindexed_switch_checks_the_same_authorized_disk_version() {
    let f = Fixture::new();
    for (name, raw) in [
        ("legacy.txt", hex("d6d0cec4b2e2cad4")),
        ("mind.xmind", b"PK\x03\x04synthetic".to_vec()),
    ] {
        let file = f.write(name, &raw);
        let first = f.service.read_file(&file, None).unwrap();
        assert!(f
            .service
            .lock()
            .unwrap()
            .baselines
            .get(&file)
            .unwrap()
            .index
            .is_none());
        f.service.verify_target(&file, &first.revision).unwrap();
        assert!(f.service.verify_target(&file, "wrong-revision").is_err());
        fs::write(&file, b"changed on disk after read").unwrap();
        assert!(f.service.verify_target(&file, &first.revision).is_err());
    }
}

#[test]
fn first_page_preview_handles_utf16_and_legacy_files_keep_the_full_read() {
    let fixture = Fixture::new();
    let mut text = String::from("A😀中文\r\n");
    for index in 0..20_000 {
        text.push_str(&format!("第{index:05}行 UTF-16 增量 😀 café\r\n"));
    }
    let mut raw = vec![0xff, 0xfe];
    for unit in text.encode_utf16() {
        raw.extend_from_slice(&unit.to_le_bytes());
    }
    assert!(raw.len() > 1024 * 1024);
    let path = fixture.write("large-utf16.txt", &raw);
    let preview = fixture
        .service
        .read_document_preview(Some(&path))
        .unwrap()
        .unwrap();
    assert_eq!(preview.encoding, "utf16le");
    assert!(preview.bom);
    assert!(!preview.text.contains('\u{fffd}'));
    let full = fixture.service.read_file(&path, None).unwrap();
    assert!(full.markdown.starts_with(&preview.text));

    let line = hex("bcf2cce5d6d0cec4b1e0c2ebb2e2cad4a3acc9bdb4a8d3ebbad3c1f7a1a30d0a");
    let mut legacy = Vec::new();
    while legacy.len() < 1024 * 1024 + 64 {
        legacy.extend_from_slice(&line);
    }
    let legacy_path = fixture.write("large-gbk.txt", &legacy);
    assert!(fixture
        .service
        .read_document_preview(Some(&legacy_path))
        .unwrap()
        .is_none());
    assert!(fixture.service.read_file(&legacy_path, None).is_ok());
}

#[test]
fn first_page_preview_eligibility_uses_the_existing_file_limits() {
    let fixture = Fixture::new();
    let small = fixture.write("small.txt", "hello\r\n");
    assert!(fixture
        .service
        .read_document_preview(Some(&small))
        .unwrap()
        .is_none());
    assert!(!super::preview::eligible(
        Path::new("book.txt"),
        1024 * 1024
    ));
    assert!(super::preview::eligible(
        Path::new("book.txt"),
        1024 * 1024 + 1
    ));
    assert!(!super::preview::eligible(
        Path::new("book.md"),
        4 * 1024 * 1024 + 4
    ));
    assert!(super::preview::eligible(
        Path::new("book.md"),
        4 * 1024 * 1024 + 5
    ));
    assert!(super::preview::eligible(
        Path::new("book.txt"),
        super::codec::MAX_BYTES as u64
    ));
    assert!(!super::preview::eligible(
        Path::new("book.txt"),
        super::codec::MAX_BYTES as u64 + 1
    ));
    assert!(!super::preview::eligible(
        Path::new("page.html"),
        super::codec::MAX_BYTES as u64
    ));

    // Exactly at the existing 50 MiB limit the preview is still bounded.
    let fifty = fixture.root.join("fifty.txt");
    write_prefix_file(&fifty, 64 * 1024, super::codec::MAX_BYTES as u64);
    let preview = fixture
        .service
        .read_document_preview(Some(&fifty))
        .unwrap()
        .unwrap();
    assert_eq!(preview.total_bytes, super::codec::MAX_BYTES as u64);
    assert_eq!(preview.head_bytes, 64 * 1024);

    // One byte over the limit must never appear readable; the ordinary read
    // returns the existing size error.
    let over = fixture.root.join("over.txt");
    write_prefix_file(&over, 0, super::codec::MAX_BYTES as u64 + 1);
    assert!(fixture
        .service
        .read_document_preview(Some(&over))
        .unwrap()
        .is_none());
    assert!(matches!(
        fixture.service.read_file(&over, None),
        Err(StorageError::Invalid(_))
    ));
}

#[test]
fn startup_document_metadata_tracks_the_last_document_without_reading_it() {
    let fixture = Fixture::new();
    let small = fixture.write("small.txt", "hello\r\n");
    fixture.service.remember_document(&small).unwrap();
    let small_info = fixture.service.startup_document().unwrap().unwrap();
    assert!(Path::new(&small_info.path).ends_with("small.txt"));
    assert_eq!(small_info.bytes, 7);
    assert!(!small_info.preview_eligible);

    let large = fixture.root.join("large.txt");
    fs::write(&large, vec![b'a'; 1024 * 1024 + 1]).unwrap();
    fixture.service.remember_document(&large).unwrap();
    let large_info = fixture.service.startup_document().unwrap().unwrap();
    assert!(Path::new(&large_info.path).ends_with("large.txt"));
    assert_eq!(large_info.bytes, 1024 * 1024 + 1);
    assert!(large_info.preview_eligible);
}

#[test]
fn sibling_preview_requires_the_displayed_directory_and_marks_large_files() {
    let fixture = Fixture::new();
    let current = fixture.write("current.txt", "current\r\n");
    let other = fixture.write("other.txt", "other\r\n");
    let large = fixture.root.join("large.txt");
    fs::write(&large, vec![b'a'; 1024 * 1024 + 1]).unwrap();
    fixture.service.read_file(&current, None).unwrap();
    let siblings = fixture
        .service
        .document_siblings(Some(&current), 1)
        .unwrap();
    assert!(siblings
        .items
        .iter()
        .any(|item| item.name == "large.txt" && item.preview_eligible));
    let preview = fixture
        .service
        .read_sibling_preview(&current, &large)
        .unwrap()
        .unwrap();
    assert!(Path::new(&preview.path).ends_with("large.txt"));
    assert_eq!(preview.text, "a".repeat(64 * 1024));
    assert!(fixture
        .service
        .read_sibling_preview(&other, &large)
        .is_err());
}

fn view_state(anchor: u64, scroll_top: f64, mode: &str) -> DocumentViewState {
    DocumentViewState {
        anchor,
        scroll_top,
        mode: mode.to_owned(),
        revision: None,
        excerpt: None,
        page_offset: None,
        page_inset: None,
        byte_offset: None,
        encoding: None,
        bom: None,
        encoding_guessed: None,
        updated_ms: None,
    }
}

#[test]
fn view_state_is_bounded_persisted_and_requires_authorization() {
    let fixture = Fixture::new();
    let path = fixture.write("reading.md", "# title\nline\n");
    let external = fixture.outside.join("external.md");
    fs::write(&external, "# external\n").unwrap();
    let doc = fixture.service.read_file(&path, None).unwrap();

    let mut state = view_state(8, 42.5, "source");
    state.revision = Some("F".repeat(64));
    state.excerpt = Some("x".repeat(1000));
    fixture
        .service
        .save_document_view_state(&path, state)
        .unwrap();

    let loaded = fixture
        .service
        .document_view_state(Some(&path))
        .unwrap()
        .unwrap();
    assert_eq!(loaded.anchor, 8);
    assert_eq!(loaded.scroll_top, 42.5);
    assert_eq!(loaded.mode, "source");
    // An invalid revision is replaced by the loaded baseline revision.
    assert_eq!(loaded.revision.as_deref(), Some(doc.revision.as_str()));
    assert_eq!(loaded.excerpt.as_ref().unwrap().encode_utf16().count(), 256);
    assert_eq!(loaded.encoding.as_deref(), Some("utf8"));
    assert_eq!(loaded.bom, Some(false));
    assert!(loaded.byte_offset.is_some());

    let records = fs::read_dir(fixture.data.join("view-states")).unwrap();
    let records = records.collect::<Result<Vec<_>, _>>().unwrap();
    assert_eq!(records.len(), 1);
    assert!(records[0].file_name().to_string_lossy().ends_with(".json"));
    assert!(fs::metadata(records[0].path()).unwrap().len() as usize <= 4096);

    assert!(fixture
        .service
        .document_view_state(Some(&external))
        .is_err());
    assert!(fixture
        .service
        .save_document_view_state(&external, view_state(1, 0.0, "rich"))
        .is_err());

    let reopened = Storage::open(&fixture.data, Some(&fixture.root)).unwrap();
    assert_eq!(
        reopened.document_view_state(Some(&path)).unwrap().unwrap(),
        loaded
    );
}

#[test]
fn view_state_follows_recent_privacy_and_clear_actions() {
    let fixture = Fixture::new();
    let path = fixture.write("privacy.md", "abcdef\n");
    fixture.service.read_file(&path, None).unwrap();
    fixture.service.remember_document(&path).unwrap();
    fixture
        .service
        .save_document_view_state(&path, view_state(2, 10.0, "rich"))
        .unwrap();
    assert!(fixture.data.join("view-states").exists());
    let startup = fixture.service.startup_document().unwrap().unwrap();
    assert_eq!(startup.view.as_ref().map(|view| view.anchor), Some(2));
    let startup_wire = serde_json::to_value(&startup).unwrap();
    assert_eq!(startup_wire["view"]["anchor"], json!(2));
    assert_eq!(startup_wire["view"]["mode"], json!("rich"));

    let mut patch = PreferencesPatch::new();
    patch.insert("rememberRecent".into(), json!(false));
    fixture.service.save_preferences(patch).unwrap();
    assert!(!fixture.data.join("view-states").exists());
    assert!(fixture
        .service
        .document_view_state(Some(&path))
        .unwrap()
        .is_none());
    assert!(fixture
        .service
        .startup_document()
        .unwrap()
        .unwrap()
        .view
        .is_none());

    // Saving while the privacy switch is off is a no-op, not an error.
    fixture
        .service
        .save_document_view_state(&path, view_state(3, 1.0, "source"))
        .unwrap();
    assert!(!fixture.data.join("view-states").exists());

    let mut patch = PreferencesPatch::new();
    patch.insert("rememberRecent".into(), json!(true));
    fixture.service.save_preferences(patch).unwrap();
    fixture
        .service
        .save_document_view_state(&path, view_state(3, 1.0, "source"))
        .unwrap();
    assert!(fixture
        .service
        .document_view_state(Some(&path))
        .unwrap()
        .is_some());
    fixture.service.clear_recent().unwrap();
    assert!(fixture
        .service
        .document_view_state(Some(&path))
        .unwrap()
        .is_none());
}

#[test]
fn history_preview_returns_a_bounded_utf8_window_around_the_saved_anchor() {
    let fixture = Fixture::new();
    let mut content = String::new();
    for line in 0..4000 {
        content.push_str(&format!("line {line:04} 中文 😀 value\n"));
    }
    let path = fixture.write("history.txt", content.as_bytes());
    let doc = fixture.service.read_file(&path, None).unwrap();
    let needle = "line 2500 中文 😀 value";
    let byte = content.find(needle).unwrap();
    let anchor = content[..byte].encode_utf16().count() as u64;
    let mut state = view_state(anchor, 123.5, "source");
    state.revision = Some(doc.revision.clone());
    state.excerpt = Some(needle.to_owned());
    state.page_offset = Some(anchor - 20);
    state.page_inset = Some(7.0);
    fixture
        .service
        .save_document_view_state(&path, state)
        .unwrap();

    let preview = fixture
        .service
        .read_document_preview(Some(&path))
        .unwrap()
        .unwrap();
    assert_eq!(
        preview.view_start.unwrap() + preview.view_anchor.unwrap(),
        anchor
    );
    assert_eq!(preview.view_scroll_top, Some(123.5));
    assert_eq!(preview.view_mode.as_deref(), Some("source"));
    assert_eq!(preview.view_page_offset, Some(anchor - 20));
    assert_eq!(preview.view_page_inset, Some(7.0));
    assert!(preview.text.contains(needle));
    assert_eq!(preview.total_bytes, content.len() as u64);
    assert_eq!(preview.encoding, "utf8");
    assert!(preview.head_bytes <= 320 * 1024);
    assert!(preview.view_anchor.unwrap() <= preview.text.encode_utf16().count() as u64);
    let wire = serde_json::to_value(&preview).unwrap();
    assert_eq!(wire["viewStart"], json!(preview.view_start.unwrap()));
    assert_eq!(wire["viewAnchor"], json!(preview.view_anchor.unwrap()));
    assert_eq!(wire["viewScrollTop"], json!(123.5));
    assert_eq!(wire["viewMode"], json!("source"));
    assert_eq!(wire["viewPageOffset"], json!(anchor - 20));
    assert_eq!(wire["viewPageInset"], json!(7.0));
    assert!(wire.get("revision").is_none());

    // Even if the old editor saves its position after an external edit, the
    // old checkpoints cannot become valid for the new on-disk version.
    fs::write(&path, format!("new prefix\n{content}")).unwrap();
    let mut stale = view_state(anchor, 123.5, "source");
    stale.revision = Some(doc.revision);
    fixture
        .service
        .save_document_view_state(&path, stale)
        .unwrap();
    assert!(fixture
        .service
        .read_document_preview(Some(&path))
        .unwrap()
        .is_none());
}

#[test]
fn ascii_history_preserves_raw_offsets_across_crlf_checkpoints() {
    let fixture = Fixture::new();
    let raw = format!(
        "{}\r\n\r\n{}\r\n",
        "a".repeat(64 * 1024),
        "b".repeat(64 * 1024)
    );
    let path = fixture.write("ascii-history.txt", raw.as_bytes());
    let document = fixture.service.read_file(&path, None).unwrap();
    let checkpoint = 64 * 1024;
    for (anchor, expected) in [
        (checkpoint, checkpoint),
        (checkpoint + 1, checkpoint + 2),
        (2 * checkpoint, 2 * checkpoint + 2),
    ] {
        let mut state = view_state(anchor, 0.0, "source");
        state.revision = Some(document.revision.clone());
        fixture
            .service
            .save_document_view_state(&path, state)
            .unwrap();
        let saved = fixture
            .service
            .document_view_state(Some(&path))
            .unwrap()
            .unwrap();
        assert_eq!(saved.byte_offset, Some(expected));
    }
}

#[test]
fn history_preview_maps_utf16le_crlf_and_surrogate_positions() {
    let fixture = Fixture::new();
    let mut text = String::new();
    for line in 0..1500 {
        text.push_str(&format!("第{line:04}行 😀 中文内容\r\n"));
    }
    let mut bytes = vec![0xff, 0xfe];
    for unit in text.encode_utf16() {
        bytes.extend_from_slice(&unit.to_le_bytes());
    }
    let path = fixture.write("utf16.txt", &bytes);
    let doc = fixture.service.read_file(&path, None).unwrap();
    assert_eq!(doc.encoding, "utf16le");
    let needle = "第1200行 😀 中文内容";
    let byte = doc.markdown.find(needle).unwrap();
    let anchor =
        doc.markdown[..byte].encode_utf16().count() as u64 + needle.encode_utf16().count() as u64;
    let mut state = view_state(anchor, 5.0, "reading");
    state.revision = Some(doc.revision.clone());
    fixture
        .service
        .save_document_view_state(&path, state)
        .unwrap();

    let preview = fixture
        .service
        .read_document_preview(Some(&path))
        .unwrap()
        .unwrap();
    assert_eq!(preview.encoding, "utf16le");
    assert!(preview.bom);
    assert_eq!(
        preview.view_start.unwrap() + preview.view_anchor.unwrap(),
        anchor
    );
    assert!(preview.text.contains(needle));
    assert_eq!(preview.total_bytes, bytes.len() as u64);
    assert!(preview.view_anchor.unwrap() <= preview.text.encode_utf16().count() as u64);
    assert!(!preview.text.contains('\r'));
}

#[test]
fn unsafe_legacy_history_suppresses_preview_instead_of_page_zero() {
    let fixture = Fixture::new();
    let gbk = hex("bcf2cce5d6d0cec4b1e0c2ebb2e2cad4a3acc9bdb4a8d3ebbad3c1f7a1a30d0a");
    let mut bytes = Vec::new();
    for _ in 0..2000 {
        bytes.extend_from_slice(&gbk);
    }
    let path = fixture.write("legacy.txt", &bytes);
    let doc = fixture.service.read_file(&path, Some("gbk")).unwrap();
    assert_eq!(doc.encoding, "gbk");
    let mut state = view_state(10, 4.0, "source");
    state.revision = Some(doc.revision.clone());
    fixture
        .service
        .save_document_view_state(&path, state)
        .unwrap();
    // The full read still restores the anchor, but the bounded preview cannot
    // prove a byte window for a legacy multi-byte encoding.
    assert!(fixture
        .service
        .read_document_preview(Some(&path))
        .unwrap()
        .is_none());
    assert!(fixture.service.read_file(&path, None).is_ok());
}

#[test]
fn same_handle_session_previews_first_page_and_finishes_one_revision() {
    let fixture = Fixture::new();
    let text = format!("{}\r\n😀中", "a".repeat(1024 * 1024 + 32));
    let path = fixture.write("big.txt", text.as_bytes());
    let session = fixture.service.begin_document_read(&path, None).unwrap();
    assert!(!session.is_complete());
    assert_eq!(session.total_bytes(), text.len() as u64);
    let preview = session.preview().cloned().unwrap();
    assert_eq!(preview.total_bytes, text.len() as u64);
    assert_eq!(preview.encoding, "utf8");
    assert!(text.starts_with(&preview.text));
    assert_eq!(preview.view_start, None);

    let document = fixture.service.finish_document_read(session).unwrap();
    assert_eq!(document.markdown, text.replace("\r\n", "\n"));
    assert_eq!(document.revision, super::files::digest(text.as_bytes()));
    assert_eq!(
        document.revision,
        fixture.service.read_file(&path, None).unwrap().revision
    );
}

#[test]
fn session_preview_uses_saved_history_and_rejects_a_changed_length() {
    let fixture = Fixture::new();
    let mut content = String::new();
    for line in 0..4000 {
        content.push_str(&format!("session {line:04} 中文 content\n"));
    }
    let path = fixture.write("session.txt", content.as_bytes());
    let doc = fixture.service.read_file(&path, None).unwrap();
    let needle = "session 2500 中文 content";
    let byte = content.find(needle).unwrap();
    let anchor = content[..byte].encode_utf16().count() as u64;
    let mut state = view_state(anchor, 9.0, "source");
    state.revision = Some(doc.revision);
    fixture
        .service
        .save_document_view_state(&path, state)
        .unwrap();

    let session = fixture.service.begin_document_read(&path, None).unwrap();
    let preview = session.preview().cloned().unwrap();
    assert_eq!(
        preview.view_start.unwrap() + preview.view_anchor.unwrap(),
        anchor
    );
    assert!(preview.text.contains(needle));
    let document = fixture.service.finish_document_read(session).unwrap();
    assert_eq!(document.markdown, content);

    let session = fixture.service.begin_document_read(&path, None).unwrap();
    let file = fs::OpenOptions::new().write(true).open(&path).unwrap();
    file.set_len(content.len() as u64 + 1).unwrap();
    drop(file);
    assert!(fixture.service.finish_document_read(session).is_err());
}

#[test]
fn requested_session_allows_a_trusted_external_path_without_caching_a_grant() {
    let fixture = Fixture::new();
    let external = fixture.outside.join("requested.txt");
    fs::write(&external, vec![b'x'; 1024 * 1024 + 5]).unwrap();
    assert!(fixture
        .service
        .begin_document_read(&external, None)
        .is_err());
    let session = fixture
        .service
        .begin_requested_document_read(&external, None)
        .unwrap();
    assert!(session.preview().is_some());
    let document = fixture.service.finish_document_read(session).unwrap();
    assert_eq!(document.markdown.len(), 1024 * 1024 + 5);
    // The trusted prefetch does not grant the path to ordinary reads.
    assert!(fixture.service.read_file(&external, None).is_err());
}

#[test]
fn requested_preview_reads_history_for_an_external_path_without_a_grant() {
    let fixture = Fixture::new();
    let external = fixture.outside.join("activated.txt");
    let mut content = String::new();
    for line in 0..3000 {
        content.push_str(&format!("activated {line:04} 中文 content\n"));
    }
    fs::write(&external, &content).unwrap();
    let granted = fixture.service.grant_file(&external).unwrap();
    let doc = fixture.service.read_file(&granted, None).unwrap();
    let needle = "activated 2000 中文 content";
    let byte = content.find(needle).unwrap();
    let anchor = content[..byte].encode_utf16().count() as u64;
    let mut state = view_state(anchor, 12.0, "source");
    state.revision = Some(doc.revision);
    fixture
        .service
        .save_document_view_state(&granted, state)
        .unwrap();

    let reopened = Storage::open(&fixture.data, Some(&fixture.root)).unwrap();
    // Ordinary preview authority still rejects the external path.
    assert!(reopened.read_document_preview(Some(&external)).is_err());
    // The trusted activation route may use the saved window.
    let preview = reopened.read_requested_preview(&external).unwrap().unwrap();
    assert_eq!(
        preview.view_start.unwrap() + preview.view_anchor.unwrap(),
        anchor
    );
    assert!(preview.text.contains(needle));
}

// Public storage entry points only. The cache module maps the executable root
// to this fixture's synthetic-program under cfg(test).
mod startup_functional {
    use super::*;
    use std::io::Write;

    const MARKER: &str = "中间可见行 𠀀 TARGET 17";

    struct History {
        fixture: Fixture,
        file: PathBuf,
        raw: Vec<u8>,
        normalized: String,
        view: DocumentViewState,
    }

    impl History {
        fn new() -> Self {
            let fixture = Fixture::new();
            fs::create_dir_all(fixture.data.join("synthetic-program")).unwrap();
            let before = format!("abc\r\n{}", "prefix 😀 text\r\n".repeat(26_000));
            let text = format!(
                "{before}{MARKER}\r\n{}",
                "suffix 12345678\r\n".repeat(48_000)
            );
            let raw = format!("\u{feff}{text}").into_bytes();
            let normalized = text.replace("\r\n", "\n");
            assert!(normalized.encode_utf16().count() > 1024 * 1024);
            let file = fixture.write("中页.txt", &raw);
            let doc = fixture.service.read_file(&file, None).unwrap();
            assert_eq!(doc.markdown, normalized);
            let anchor = before.replace("\r\n", "\n").encode_utf16().count() as u64;
            let mut view = view_state(anchor, 234.0, "source");
            view.revision = Some(doc.revision);
            view.excerpt = Some(MARKER.to_owned());
            fixture
                .service
                .save_document_view_state(&file, view.clone())
                .unwrap();
            Self {
                fixture,
                file,
                raw,
                normalized,
                view,
            }
        }

        fn save(&self, layout: Option<&PageLayout>) -> (PageTicket, PageCandidate) {
            let service = &self.fixture.service;
            let ticket = service.page_ticket().unwrap();
            service
                .save_visible_page(&self.file, &self.view, layout, &ticket)
                .unwrap();
            let candidate = service
                .probe_visible_page(&self.file, &ticket)
                .expect("missing candidate");
            (ticket, candidate)
        }

        fn record(&self) -> PathBuf {
            let directory = self
                .fixture
                .data
                .join("synthetic-program/cache/visible-pages");
            let mut profiles = fs::read_dir(directory).unwrap();
            let profile = profiles.next().unwrap().unwrap().path();
            assert!(profiles.next().is_none());
            let key = files::digest(paths::path_string(&self.file).unwrap().as_bytes());
            profile.join(format!("{key}.json"))
        }

        fn assert_page(&self, preview: &DocumentPreview) {
            assert!(preview.bom);
            assert_eq!(preview.total_bytes, self.raw.len() as u64);
            assert!(!preview.text.contains('\r'));
            assert!(preview.text.len() <= 64 * 1024);
            let start = preview.view_start.unwrap();
            let relative = preview.view_anchor.unwrap();
            assert_eq!(start + relative, self.view.anchor);
            let body: Vec<_> = self.normalized.encode_utf16().collect();
            let shown: Vec<_> = preview.text.encode_utf16().collect();
            assert_eq!(&body[start as usize..][..shown.len()], shown.as_slice());
            assert!(
                shown[relative as usize..].starts_with(&MARKER.encode_utf16().collect::<Vec<_>>())
            );
        }
    }

    #[test]
    fn cache_candidate_is_verified_only_before_the_first_visible_page_and_never_replaces_full_read()
    {
        let h = History::new();
        let (ticket, candidate) = h.save(None);
        let store = &h.fixture.service;
        let record = h.record();
        let bytes = fs::read(&record).unwrap();
        let modified = record.metadata().unwrap().modified().unwrap();
        assert!(bytes.len() <= 128 * 1024);
        let data: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        let page = &data["page"];
        assert_eq!(
            page["expiresMs"].as_u64().unwrap() - page["writtenMs"].as_u64().unwrap(),
            604_800_000
        );
        let session = store.begin_document_read(&h.file, None).unwrap();
        assert!(!session.is_complete());
        let hit = session.visible_page(Some(&candidate)).unwrap();
        assert!(hit.cache_hit && hit.layout.is_none());
        h.assert_page(&hit.preview);
        let doc = store.finish_document_read(session).unwrap();
        assert_eq!(doc.markdown, h.normalized);
        assert_eq!(Some(doc.revision), h.view.revision);

        let session = store.begin_document_read(&h.file, None).unwrap();
        h.assert_page(session.preview().unwrap());
        let late = store.probe_visible_page(&h.file, &ticket).unwrap();
        let fallback = session.visible_page(Some(&late)).unwrap();
        assert!(!fallback.cache_hit);
        h.assert_page(&fallback.preview);
        assert_eq!(fs::read(&record).unwrap(), bytes);
        assert_eq!(record.metadata().unwrap().modified().unwrap(), modified);
        assert_eq!(
            store.finish_document_read(session).unwrap().markdown,
            h.normalized
        );
    }

    #[test]
    fn same_length_and_mtime_prefix_edit_invalidates_both_history_and_cached_anchor() {
        let h = History::new();
        let (_, candidate) = h.save(None);
        let store = &h.fixture.service;
        let normal = store.read_document_preview(Some(&h.file)).unwrap().unwrap();
        h.assert_page(&normal);
        let prior = h.file.metadata().unwrap().modified().unwrap();
        let mut changed = h.raw.clone();
        assert_eq!(&changed[3..6], b"abc");
        changed[3..6].copy_from_slice("汉".as_bytes());
        assert_eq!(&changed[65536..], &h.raw[65536..]);
        let mut file = fs::File::create(&h.file).unwrap();
        file.write_all(&changed).unwrap();
        file.set_modified(prior).unwrap();
        drop(file);
        assert_eq!(h.file.metadata().unwrap().modified().unwrap(), prior);
        assert_eq!(h.file.metadata().unwrap().len(), h.raw.len() as u64);
        let session = store.begin_document_read(&h.file, None).unwrap();
        assert!(session.visible_page(Some(&candidate)).is_none());
        assert!(session.preview().is_none());
        assert!(store
            .read_document_preview(Some(&h.file))
            .unwrap()
            .is_none());
        assert!(store.read_requested_preview(&h.file).unwrap().is_none());
        let doc = store.finish_document_read(session).unwrap();
        assert_eq!(doc.markdown, h.normalized.replacen("abc", "汉", 1));
        let pos = doc.markdown.find(MARKER).unwrap();
        assert_eq!(
            doc.markdown[..pos].encode_utf16().count() as u64 + 2,
            h.view.anchor
        );
        assert_ne!(Some(doc.revision), h.view.revision);
    }

    #[test]
    fn replacement_between_preview_and_finish_and_revoked_workspace_are_rejected() {
        let h = History::new();
        let store = &h.fixture.service;
        let session = store.begin_document_read(&h.file, None).unwrap();
        h.assert_page(session.preview().unwrap());
        let prior = h.file.metadata().unwrap().modified().unwrap();
        let old = h.fixture.root.join("retired.txt");
        fs::rename(&h.file, &old).unwrap();
        fs::write(&h.file, &h.raw).unwrap();
        fs::File::options()
            .write(true)
            .open(&h.file)
            .unwrap()
            .set_modified(prior)
            .unwrap();
        assert!(store.finish_document_read(session).is_err());
        assert!(store
            .read_document_preview(Some(&h.file))
            .unwrap()
            .is_none());
        assert_eq!(fs::read(&old).unwrap(), h.raw);

        let session = store.begin_document_read(&old, None).unwrap();
        let ticket = store.page_ticket().unwrap();
        assert!(session.preview().is_some());
        store.select_workspace(&h.fixture.outside).unwrap();
        assert!(session.preview().is_none());
        assert!(store.finish_document_read(session).is_err());
        assert!(store.probe_visible_page(&old, &ticket).is_none());
        assert!(store.begin_document_read(&old, None).is_err());
    }

    #[test]
    fn cancellation_clear_and_disable_reject_late_readers_and_writers_after_reenable() {
        for disable in [false, true] {
            let h = History::new();
            let store = &h.fixture.service;
            let (ticket, candidate) = h.save(None);
            let cancelled = store.page_ticket().unwrap();
            let stale = store.probe_visible_page(&h.file, &cancelled).unwrap();
            cancelled.clone().cancel();
            assert!(store.probe_visible_page(&h.file, &cancelled).is_none());
            let session = store.begin_document_read(&h.file, None).unwrap();
            let page = session.visible_page(Some(&stale)).unwrap();
            assert!(!page.cache_hit);
            h.assert_page(&page.preview);
            let mut wrong_view = h.view.clone();
            wrong_view.anchor = 0;
            wrong_view.excerpt = None;
            store
                .save_visible_page(&h.file, &wrong_view, None, &cancelled)
                .unwrap();
            assert_eq!(
                store
                    .document_view_state(Some(&h.file))
                    .unwrap()
                    .unwrap()
                    .anchor,
                h.view.anchor
            );
            let pending = store.begin_document_read(&h.file, None).unwrap();
            std::thread::scope(|scope| {
                let (release, wait) = std::sync::mpsc::channel();
                let view = &h.view;
                let path = &h.file;
                let old_ticket = ticket.clone();
                let writer = scope.spawn(move || {
                    wait.recv().unwrap();
                    store
                        .save_visible_page(path, view, None, &old_ticket)
                        .unwrap();
                });
                if disable {
                    let mut patch = PreferencesPatch::new();
                    patch.insert("rememberRecent".into(), json!(false));
                    store.save_preferences(patch).unwrap();
                    assert!(store.page_ticket().is_none());
                    let mut patch = PreferencesPatch::new();
                    patch.insert("rememberRecent".into(), json!(true));
                    store.save_preferences(patch).unwrap();
                } else {
                    store.clear_recent().unwrap();
                }
                release.send(()).unwrap();
                writer.join().unwrap();
            });
            assert!(pending.visible_page(Some(&candidate)).is_none());
            assert!(session.preview().is_none());
            assert!(store.probe_visible_page(&h.file, &ticket).is_none());
            assert!(store
                .probe_visible_page(&h.file, &store.page_ticket().unwrap())
                .is_none());
            assert!(store.document_view_state(Some(&h.file)).unwrap().is_none());
            assert_eq!(
                store.finish_document_read(pending).unwrap().markdown,
                h.normalized
            );
        }
    }

    #[test]
    fn pending_draft_and_corrupt_draft_prevent_cache_reuse_and_publication() {
        let h = History::new();
        let (ticket, old) = h.save(None);
        let store = &h.fixture.service;
        let original = fs::read(h.record()).unwrap();
        let session = store.begin_document_read(&h.file, None).unwrap();
        let draft = Draft {
            markdown: "人工未保存编辑".into(),
            base_revision: h.view.revision.clone(),
            base_markdown: None,
        };
        store.save_draft(Some(&h.file), draft).unwrap();
        assert!(store.load_draft(Some(&h.file)).unwrap().is_some());
        assert!(store.probe_visible_page(&h.file, &ticket).is_none());
        assert!(!session.visible_page(Some(&old)).unwrap().cache_hit);
        let mut changed = h.view.clone();
        changed.mode = "reading".into();
        store
            .save_visible_page(&h.file, &changed, None, &ticket)
            .unwrap();
        assert_eq!(fs::read(h.record()).unwrap(), original);
        let draft_file = store.draft_file(Some(&h.file)).unwrap();
        fs::write(&draft_file, b"{").unwrap();
        assert!(store.load_draft(Some(&h.file)).is_err());
        assert!(store.probe_visible_page(&h.file, &ticket).is_none());
        store
            .save_visible_page(&h.file, &changed, None, &ticket)
            .unwrap();
        assert_eq!(fs::read(h.record()).unwrap(), original);
        assert_eq!(fs::read(&draft_file).unwrap(), b"{");
        assert_eq!(fs::read(&h.file).unwrap(), h.raw);
    }

    #[test]
    fn save_as_reopens_on_its_own_revision_without_retargeting_old_candidate_or_profile() {
        let h = History::new();
        let (ticket, old) = h.save(None);
        let store = &h.fixture.service;
        let original_record = fs::read(h.record()).unwrap();
        let target = h.fixture.root.join("另存后.txt");
        let edit = format!("新𠀀\n{}", h.normalized);
        let mut request = input(Some(&h.file), &edit, h.view.revision.as_deref());
        request.save_as = true;
        let saved = store.save_file(request, Some(&target)).unwrap();
        let expected = format!("\u{feff}{}", edit.replace('\n', "\r\n")).into_bytes();
        assert_eq!(fs::read(&target).unwrap(), expected);
        assert_eq!(saved.revision, files::digest(&expected));
        assert_eq!(fs::read(&h.file).unwrap(), h.raw);
        assert_ne!(Some(&saved.revision), h.view.revision.as_ref());

        let mut moved = h.view.clone();
        moved.revision = Some(saved.revision);
        moved.anchor += "新𠀀\n".encode_utf16().count() as u64;
        store
            .save_visible_page(&target, &moved, None, &ticket)
            .unwrap();
        assert_eq!(fs::read(h.record()).unwrap(), original_record);
        let target_reader = store.begin_document_read(&target, None).unwrap();
        let fallback = target_reader.visible_page(Some(&old)).unwrap();
        assert!(!fallback.cache_hit);
        assert_eq!(
            fallback.preview.view_start.unwrap() + fallback.preview.view_anchor.unwrap(),
            moved.anchor
        );
        assert_eq!(
            store.finish_document_read(target_reader).unwrap().markdown,
            edit
        );

        let reopened = Storage::open(&h.fixture.data, Some(&h.fixture.root)).unwrap();
        let candidate = reopened
            .probe_visible_page(&target, &reopened.page_ticket().unwrap())
            .unwrap();
        let session = reopened.begin_document_read(&target, None).unwrap();
        let hit = session.visible_page(Some(&candidate)).unwrap();
        assert!(hit.cache_hit && hit.preview.text.contains(MARKER));
        assert_eq!(
            hit.preview.view_start.unwrap() + hit.preview.view_anchor.unwrap(),
            moved.anchor
        );
        assert_eq!(
            reopened.finish_document_read(session).unwrap().markdown,
            edit
        );
        let other =
            Storage::open(&h.fixture.data.join("other-profile"), Some(&h.fixture.root)).unwrap();
        assert!(other
            .probe_visible_page(&target, &other.page_ticket().unwrap())
            .is_none());
        let foreign = other.begin_document_read(&target, None).unwrap();
        assert!(!foreign.visible_page(Some(&candidate)).unwrap().cache_hit);
        assert!(other
            .finish_document_read(store.begin_document_read(&target, None).unwrap())
            .is_err());

        fs::write(&target, b"changed outside").unwrap();
        assert!(matches!(
            reopened.save_file(
                input(Some(&target), "overwrite", moved.revision.as_deref()),
                None
            ),
            Err(StorageError::Conflict)
        ));
        assert_eq!(fs::read(&target).unwrap(), b"changed outside");
        assert_eq!(fs::read(&h.file).unwrap(), h.raw);
    }

    #[test]
    fn a_valid_unmarked_head_cannot_authorize_cached_text_after_tail_reclassification() {
        let h = History::new();
        let store = &h.fixture.service;
        let mut bytes = "readable ASCII\r\n".repeat(76_000).into_bytes();
        let path = h.fixture.write("late-encoding.txt", &bytes);
        let first = store.read_file(&path, None).unwrap();
        assert_eq!(first.encoding, "utf8");
        assert!(!first.bom);
        let mut view = view_state(15 * 10_000, 0.0, "source");
        view.revision = Some(first.revision);
        let ticket = store.page_ticket().unwrap();
        store
            .save_visible_page(&path, &view, None, &ticket)
            .unwrap();
        let candidate = store.probe_visible_page(&path, &ticket).unwrap();
        let initial = store.begin_document_read(&path, None).unwrap();
        assert!(!initial.is_complete());
        assert!(!initial.visible_page(Some(&candidate)).unwrap().cache_hit);
        assert_eq!(
            store.finish_document_read(initial).unwrap().markdown,
            first.markdown
        );

        let modified = path.metadata().unwrap().modified().unwrap();
        let end = bytes.len() - 4;
        bytes[end..end + 2].copy_from_slice(&[0xd6, 0xd0]);
        assert!(std::str::from_utf8(&bytes[..65536]).is_ok());
        assert!(std::str::from_utf8(&bytes).is_err());
        fs::write(&path, &bytes).unwrap();
        fs::File::options()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(modified)
            .unwrap();
        let reader = store.begin_document_read(&path, None).unwrap();
        assert!(!reader
            .visible_page(Some(&candidate))
            .is_some_and(|page| page.cache_hit));
        let actual = store.finish_document_read(reader).unwrap();
        assert_ne!(actual.encoding, "utf8");
        assert!(actual.encoding_guessed);
        assert_eq!(actual.revision, files::digest(&bytes));
        assert_ne!(actual.markdown, first.markdown);
        assert_eq!(fs::read(&path).unwrap(), bytes);
    }

    #[test]
    fn wrong_layout_discards_only_geometry_but_corrupt_text_falls_back_to_verified_file() {
        let h = History::new();
        let store = &h.fixture.service;
        let first = store.read_document_preview(Some(&h.file)).unwrap().unwrap();
        let start = first.view_anchor.unwrap();
        let layout = PageLayout {
            key: "synthetic-layout-96dpi".into(),
            lines: vec![VisibleLine {
                start,
                end: start + MARKER.encode_utf16().count() as u64 + 1,
                x: 0,
                y: 0,
                baseline: 16 * 64,
                height: 24 * 64,
            }],
        };
        let (ticket, candidate) = h.save(Some(&layout));
        let session = store.begin_document_read(&h.file, None).unwrap();
        let loaded = session.visible_page(Some(&candidate)).unwrap();
        assert!(loaded.cache_hit);
        assert_eq!(loaded.layout.as_ref(), Some(&layout));
        let record = h.record();
        let mut json: serde_json::Value =
            serde_json::from_slice(&fs::read(&record).unwrap()).unwrap();
        json["layout"]["data"]["lines"][0]["x"] = json!(64);
        fs::write(&record, serde_json::to_vec(&json).unwrap()).unwrap();
        let candidate = store.probe_visible_page(&h.file, &ticket).unwrap();
        let reader = store.begin_document_read(&h.file, None).unwrap();
        let text_only = reader.visible_page(Some(&candidate)).unwrap();
        assert!(text_only.cache_hit && text_only.layout.is_none());
        h.assert_page(&text_only.preview);
        json["page"]["text"] = json!("wrong page");
        for damaged in [
            serde_json::to_vec(&json).unwrap(),
            vec![b'{'],
            vec![b' '; 128 * 1024 + 1],
        ] {
            fs::write(&record, damaged).unwrap();
            assert!(store.probe_visible_page(&h.file, &ticket).is_none());
            let reader = store.begin_document_read(&h.file, None).unwrap();
            let page = reader.visible_page(None).unwrap();
            assert!(!page.cache_hit && page.layout.is_none());
            h.assert_page(&page.preview);
        }
    }
}
