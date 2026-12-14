use super::*;
use text::{byte, units, Edit, Operation};

fn fixture() -> (VisiblePage, Arc<DocumentData>) {
    let path = r"C:\synthetic\native-body.txt".to_owned();
    let name = "native-body.txt".to_owned();
    let head = "第一段😀\n第二段有足够的文字供选择。\n第三段用于验证多行。\n".repeat(120);
    let markdown = head.repeat(400);
    let preview = DocumentPreview {
        path: path.clone(),
        name: name.clone(),
        text: head.clone(),
        encoding: "utf8".into(),
        bom: true,
        encoding_guessed: false,
        text_verified: true,
        total_bytes: markdown.len() as u64 + 3,
        head_bytes: head.len() as u64 + 3,
        view_start: None,
        view_anchor: None,
        view_scroll_top: None,
        view_mode: None,
        view_page_offset: None,
        view_page_inset: None,
    };
    let doc = DocumentData {
        invariant_ascii: None,
        path,
        name,
        markdown,
        revision: "a".repeat(64),
        encoding: "utf8".into(),
        bom: true,
        encoding_guessed: false,
        binary_base64: None,
    };
    (
        VisiblePage {
            preview,
            cache_hit: false,
            layout: None,
        },
        Arc::new(doc),
    )
}

#[test]
fn source_eligibility_requires_provable_encoding_and_normalized_length() {
    let (visible, _) = fixture();
    let mut p = visible.preview;
    assert_eq!(page_mode(&p, false).unwrap(), "source");
    let source = std::mem::replace(&mut p.text, "\u{feff}\u{0085}\u{2003}\n\u{feff}".into());
    assert!(page_mode(&p, true).is_err());
    p.text = source;
    p.bom = false;
    assert!(page_mode(&p, false).is_err());
    assert!(page_mode(&p, true).is_ok());
    p.bom = true;
    p.encoding = "utf16le".into();
    p.total_bytes = LARGE_TEXT * 4 + 2;
    assert!(page_mode(&p, false).is_err());
    p.total_bytes += 2;
    assert!(page_mode(&p, false).is_ok());
    p.view_mode = Some("reading".into());
    assert_eq!(page_mode(&p, false).unwrap(), "reading");
    p.path = "test.md".into();
    p.total_bytes += 1;
    assert!(page_mode(&p, false).is_err());
    p.view_mode = Some("rich".into());
    assert!(page_mode(&p, true).is_err());
    p.view_mode = Some("source".into());
    assert!(page_mode(&p, false).is_ok());
    p.view_start = Some(50);
    assert!(page_mode(&p, false).is_err());
    p.view_anchor = Some(4);
    p.total_bytes = 1024;
    assert!(page_mode(&p, true).is_err());
}

#[test]
fn compact_native_snapshot_matches_json_and_preserves_readonly_selection() {
    let (_, document) = fixture();
    let snap = NativeSnapshot {
        generation: 3,
        sequence: 42,
        document,
        selection: Selection {
            anchor: 1537,
            head: 512,
        },
        view: DocumentViewState {
            anchor: 256,
            page_inset: Some(-3.5),
            ..Default::default()
        },
        dirty: true,
        composing: false,
    };
    let expected = serde_json::to_value(&snap).unwrap();
    let start = std::time::Instant::now();
    let bytes = snap.compact().unwrap();
    eprintln!(
        "compact bytes={} elapsed={:?}",
        bytes.len(),
        start.elapsed()
    );
    let body = 4 + u32::from_le_bytes(bytes[..4].try_into().unwrap()) as usize;
    assert!(body < 2048);
    let mut actual: serde_json::Value = serde_json::from_slice(&bytes[4..body]).unwrap();
    assert_eq!(actual["document"]["markdown"], "");
    actual["document"]["markdown"] = std::str::from_utf8(&bytes[body..]).unwrap().into();
    assert_eq!(actual, expected);
}

#[test]
fn startup_admission_is_narrower_than_control_capabilities() {
    let (visible, _) = fixture();
    let p = visible.preview;
    assert!(supports_startup(&p));
    for mutate in [
        |p: &mut DocumentPreview| p.bom = false,
        |p: &mut DocumentPreview| p.encoding = "utf16le".into(),
        |p: &mut DocumentPreview| p.encoding_guessed = true,
        |p: &mut DocumentPreview| p.text_verified = false,
        |p: &mut DocumentPreview| p.path = "source.md".into(),
        |p: &mut DocumentPreview| p.view_mode = Some("reading".into()),
        |p: &mut DocumentPreview| {
            p.view_start = Some(0);
            p.view_anchor = Some(0);
        },
        |p: &mut DocumentPreview| p.total_bytes = 1024,
    ] {
        let mut variant = p.clone();
        mutate(&mut variant);
        assert!(!supports_startup(&variant));
    }
}

#[test]
fn strict_utf16_lines_and_surrogates_round_trip() {
    let original = "a😀行\n𠀀\n";
    let z = text::to_control(original);
    assert_eq!(units(original), 8);
    assert_eq!(z.len(), 9);
    assert_eq!(z[4], 13);
    assert_eq!(text::from_control(&z[..8]).unwrap(), original);
    assert!(byte(original, 2).is_err());
    assert!(byte(original, 6).is_err());
    assert_eq!(byte(original, 8).unwrap(), original.len());
    assert!(byte(original, 9).is_err());
    for invalid in [&[0xd800][..], &[0][..], &[13, 10][..]] {
        assert!(text::from_control(invalid).is_err());
    }
}

#[test]
fn history_page_must_match_the_global_lf_offset_and_line_boundary() {
    let page = Page::new(5, "目标行\n".into()).unwrap();
    assert_eq!(page.check("A😀B\n目标行\n文末").unwrap(), "A😀B\n".len());
    assert!(page.check("汉B\n目标行\n文末").is_err());
    assert!(page.check("A😀Bx目标行\n文末").is_err());
    assert!(page.check("A😀B\n目标已改\n文末").is_err());
    assert!(page.local(4).is_err());
    assert!(Page::new(u64::MAX, "a".into()).is_err());
}

#[test]
fn edit_diff_preserves_reverse_selection_and_never_splits_emoji() {
    let page = Page::new(12, "首😀尾\n".into()).unwrap();
    let before = Selection {
        anchor: 15,
        head: 13,
    };
    let after = Selection::caret(16);
    let edit = Edit::capture(&page, "首😄字尾\n", before, after);
    assert_eq!((edit.from, edit.end()), (13, 15));
    assert_eq!((&*edit.old, &*edit.new), ("😀", "😄字"));
    assert_eq!(edit.inverse().after, before);
    assert_eq!(edit.inverse().before, after);
    assert!(edit.bytes("首🧭尾\n", &page).is_err());
}

#[test]
fn repeated_characters_use_the_actual_caret_not_the_last_occurrence() {
    let page = Page::new(10, "甲甲甲\n".into()).unwrap();
    let edit = Edit::capture(
        &page,
        "甲甲甲甲\n",
        Selection::caret(11),
        Selection::caret(12),
    );
    assert_eq!((edit.from, edit.end(), edit.new.as_str()), (11, 11, "甲"));
    let edit = Edit::capture(&page, "甲甲\n", Selection::caret(12), Selection::caret(11));
    assert_eq!((edit.from, edit.end(), edit.old.as_str()), (11, 12, "甲"));
}

#[test]
fn bind_gate_checks_identity_revision_encoding_and_global_slice() {
    let (visible, doc) = fixture();
    let p = visible.preview;
    let mut session = Session {
        key: FrameKey {
            generation: 7,
            viewport: 1,
            layout: 1,
            paint: 1,
        },
        page: Page::new(0, p.text).unwrap(),
        path: p.path,
        encoding: p.encoding,
        bom: true,
        guessed: false,
        mode: "source".into(),
        document: None,
        journal: Journal::default(),
        changes: Vec::new(),
        selection: Selection::default(),
        view: DocumentViewState::default(),
    };
    assert_eq!(session.check_document(&doc).unwrap(), 0);
    assert!(session.verify(8).is_err());
    assert!(session.doc().is_err());
    let mut invalid = (*doc).clone();
    invalid.revision.clear();
    assert!(session.check_document(&invalid).is_err());
    invalid.revision = doc.revision.clone();
    invalid.bom = false;
    assert!(session.check_document(&invalid).is_err());
    invalid.bom = true;
    invalid.path = "different.txt".into();
    assert!(session.check_document(&invalid).is_err());
    session.page.start = 1;
    assert!(session.check_document(&doc).is_err());
}

#[test]
fn layout_verification_rejects_a_single_pixel_or_line_end() {
    let a = VisibleLine {
        start: 17,
        end: 25,
        x: 64,
        y: 128,
        baseline: 1152,
        height: 1536,
    };
    let mut b = a.clone();
    assert!(layout::same(&a, &b));
    b.x += layout::dip64(1, 144);
    assert!(!layout::same(&a, &b));
    b = a.clone();
    b.end -= 1;
    assert!(!layout::same(&a, &b));
}

#[test]
fn undo_across_pages_changes_sequence_and_rejects_stale_prior_text() {
    let initial = "abcdef😀\n".repeat(24_000);
    let mut model = initial.clone();
    let mut journal = Journal::default();
    for at in [1, 180_001] {
        let page = Page::around(&model, Selection::caret(at)).unwrap();
        assert!(page.length < 61_000);
        let edit = Edit {
            from: at,
            old: "b".into(),
            new: "汉".into(),
            before: Selection {
                anchor: at + 1,
                head: at,
            },
            after: Selection::caret(at + 1),
        };
        let range = edit.bytes(&model, &page).unwrap();
        model.replace_range(range, &edit.new);
        assert!(edit.bytes(&model, &page).is_err());
        journal.commit(edit, Operation::New);
    }
    assert_eq!(journal.sequence, 2);
    journal.saved(1);
    assert!(
        journal.dirty(),
        "a stale save must not acknowledge the second edit"
    );
    journal.saved(2);
    assert!(!journal.dirty());
    for _ in 0..2 {
        let edit = journal.replay(Operation::Undo).unwrap();
        let other_page = Page::around(&model, Selection::caret(units(&model))).unwrap();
        let range = edit.bytes(&model, &other_page).unwrap();
        model.replace_range(range, &edit.new);
        journal.commit(edit, Operation::Undo);
    }
    assert_eq!(model, initial);
    assert!(journal.dirty());
    assert!(journal.replay(Operation::Undo).is_none());
    for _ in 0..2 {
        let edit = journal.replay(Operation::Redo).unwrap();
        let page = Page::around(&model, edit.after).unwrap();
        let range = edit.bytes(&model, &page).unwrap();
        model.replace_range(range, &edit.new);
        journal.commit(edit, Operation::Redo);
    }
    assert_eq!(journal.sequence, 6);
    assert!(!journal.dirty());
    assert_eq!(model.matches('汉').count(), 2);
}

#[test]
fn history_cache_slice_has_valid_utf8_start_end_and_near_eof_context() {
    let full = "段落一😀\n段落二\n".repeat(12_000);
    let mid = full.floor_char_boundary(full.len() / 2 + 3);
    let (start, end) = layout::cache_slice(&full, mid).unwrap();
    assert!(start <= mid && mid < end && end - start <= 65536);
    assert!(full[..start].ends_with('\n') && full[..end].ends_with('\n'));
    let (start, end) = layout::cache_slice(&full, full.len()).unwrap();
    assert_eq!(end, full.len());
    assert!(end - start >= 8192);
    let huge = "a".repeat(text::CONTROL_LIMIT + 1);
    assert!(layout::cache_slice(&huge, 1024).is_none());
    assert!(Page::around(&huge, Selection::caret(1000)).is_err());
}

#[test]
fn dpi_round_trip_rejects_nan_and_preserves_one_pixel() {
    assert!(layout::pixel(f64::NAN, 96).is_err());
    for dpi in [96, 120, 144, 168, 192] {
        for y in -60..60 {
            let dip = layout::dip64(y, dpi) as f64 / 64.0;
            assert_eq!(layout::pixel(dip, dpi).unwrap(), y);
            assert_ne!(layout::dip64(y, dpi), layout::dip64(y + 1, dpi));
        }
    }
}

#[test]
fn ink_gate_rejects_blank_missing_line_and_wrong_theme() {
    let rows = [
        Row {
            start: 0,
            end: 6,
            x: 0,
            y: 0,
            height: 4,
        },
        Row {
            start: 6,
            end: 12,
            x: 0,
            y: 4,
            height: 4,
        },
    ];
    for (bg, fg) in [(0x00f9fcfdu32, 0x002a2b29u32), (0x00222420, 0x00dce5e4)] {
        let mut pixels = vec![bg.swap_bytes() >> 8; 8 * 8];
        assert!(!layout::ink_matches(&pixels, 8, &rows, bg, fg));
        pixels[8..12].fill(fg.swap_bytes() >> 8);
        assert!(!layout::ink_matches(&pixels, 8, &rows, bg, fg));
        pixels[40..44].fill(fg.swap_bytes() >> 8);
        assert!(layout::ink_matches(&pixels, 8, &rows, bg, fg));
        assert!(!layout::ink_matches(&pixels, 8, &rows, fg, bg));
    }
}

/// Run separately under the native-startup feature on a Windows test desktop.
/// No foreground activation, global input, clipboard, user files, or disk I/O.
#[test]
#[ignore = "requires a DWM test desktop with the native-startup feature"]
fn cloaked_real_control_keeps_hwnd_selection_and_unsignalled_last_edit() {
    use windows::{
        core::w,
        Win32::{
            Foundation::{LPARAM, WPARAM},
            Graphics::Dwm::{
                DwmGetWindowAttribute, DwmSetWindowAttribute, DWMWA_CLOAK, DWMWA_CLOAKED,
            },
            System::Com::{CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED},
            UI::WindowsAndMessaging::*,
        },
    };
    struct Parent(HWND);
    impl Drop for Parent {
        fn drop(&mut self) {
            unsafe {
                let _ = DestroyWindow(self.0);
                CoUninitialize();
            }
        }
    }
    let parent = unsafe {
        CoInitializeEx(None, COINIT_APARTMENTTHREADED).ok().unwrap();
        let parent = Parent(
            CreateWindowExW(
                WS_EX_TOOLWINDOW,
                w!("STATIC"),
                w!("synthetic native text"),
                WS_POPUP | WS_CLIPCHILDREN,
                0,
                0,
                700,
                560,
                None,
                None,
                None,
                None,
            )
            .unwrap(),
        );
        DwmSetWindowAttribute(parent.0, DWMWA_CLOAK, (&1u32 as *const u32).cast(), 4).unwrap();
        let mut flags = 0u32;
        DwmGetWindowAttribute(parent.0, DWMWA_CLOAKED, (&mut flags as *mut u32).cast(), 4).unwrap();
        assert_eq!(flags & 1, 1);
        let _ = ShowWindow(parent.0, SW_SHOWNOACTIVATE);
        parent
    };
    let (visible, doc) = fixture();
    let key = FrameKey {
        generation: 3,
        viewport: 1,
        layout: 2,
        paint: 1,
    };
    let mut body = NativeBody::new(
        parent.0,
        BodyRect {
            x: 10,
            y: 10,
            width: 620,
            height: 480,
        },
        false,
    )
    .unwrap();
    let hwnd = body.control.hwnd;
    body.connect(|_, _| {}).unwrap();
    assert!(!body.show_page(key, &visible).unwrap());
    assert!(body.set_editable(3, true).is_err());
    let reverse = Selection { anchor: 3, head: 1 };
    body.navigate(3, 0, 0, 0.0, Some(reverse)).unwrap();
    let first = body.snapshot().unwrap().0;
    assert!(body.bind_full(2, doc.clone()).is_err());
    body.bind_full(3, doc.clone()).unwrap();
    body.set_editable(3, true).unwrap();
    assert_eq!(body.control.hwnd, hwnd);
    let unlocked = body.authoritative().unwrap();
    assert_eq!(unlocked.selection, reverse);
    assert_eq!(unlocked.view.anchor, first.anchor);
    assert_eq!(unlocked.view.page_inset, first.page_inset);
    let had_focus = body.focused();
    for dark in [true, false] {
        body.set_theme(dark).unwrap();
        let themed = body.authoritative().unwrap();
        assert_eq!(body.focused(), had_focus);
        assert_eq!(themed.selection, reverse);
        assert_eq!(themed.sequence, unlocked.sequence);
        assert_eq!(themed.view.anchor, first.anchor);
        assert_eq!(themed.view.page_inset, first.page_inset);
        assert_eq!(themed.document.markdown, doc.markdown);
        assert_eq!(body.control.hwnd, hwnd);
    }
    assert_eq!(unsafe { GetWindowThreadProcessId(hwnd, None) }, unsafe {
        windows::Win32::System::Threading::GetCurrentThreadId()
    });
    unsafe {
        SendMessageW(hwnd, WM_CHAR, Some(WPARAM('Z' as usize)), Some(LPARAM(1)));
    }
    // Intentionally do not pump the posted event. Saving must still see Z once.
    let edited = body.authoritative().unwrap();
    assert!(edited.dirty && edited.document.markdown.starts_with("第Z😀"));
    assert_eq!(edited.sequence, 1);
    assert_eq!(body.drain().unwrap().0.len(), 1);
    assert_eq!(body.drain().unwrap().0.len(), 0);
    body.undo(3, 1, false).unwrap();
    let restored = body.authoritative().unwrap();
    assert_eq!(restored.document.markdown, doc.markdown);
    assert_eq!(restored.selection, reverse);
    assert!(!restored.dirty);
    // A save completing after a newer edit may update the disk revision only.
    let mut saved = (*edited.document).clone();
    saved.revision = "b".repeat(64);
    body.accept_saved(&edited, &saved).unwrap();
    let after_save = body.authoritative().unwrap();
    assert!(after_save.dirty);
    assert_eq!(after_save.document.markdown, doc.markdown);
    assert_eq!(after_save.document.revision, saved.revision);
    assert!(body.accept_saved(&edited, &saved).is_err());
    body.set_reading(3, true, 48).unwrap();
    assert!(body.set_editable(3, true).is_err());
    assert_eq!(body.authoritative().unwrap().selection, reverse);
    body.set_reading(3, false, 48).unwrap();
    body.set_editable(3, true).unwrap();
    assert_eq!(body.control.hwnd, hwnd);

    // Cross-page navigation to the last real line and the final empty
    // paragraph uses UTF-16 positions, including a supplementary character.
    let seq = body.authoritative().unwrap().sequence;
    let end = units(&doc.markdown);
    let backwards = Selection {
        anchor: end - 1,
        head: end - 8,
    };
    body.navigate(3, seq, backwards.head, 0.0, Some(backwards))
        .unwrap();
    assert_eq!(body.authoritative().unwrap().selection, backwards);
    body.replace(3, seq, end - 8, end - 1, "B𠀀", None).unwrap();
    let state = body.authoritative().unwrap();
    assert!(state.document.markdown.ends_with("B𠀀\n"));
    let eof = units(&state.document.markdown);
    body.navigate(3, state.sequence, eof, 0.0, Some(Selection::caret(eof)))
        .unwrap();
    let page = &body.current().unwrap().page;
    // Read the actual line indexes and TOM coordinates, including the
    // supplementary pair before LF and a paragraph above the viewport.
    let final_line = body.control.count() - 1;
    let last_index = body.control.index(final_line).unwrap();
    assert_eq!(last_index, page.length);
    let previous = body.control.index(final_line - 1).unwrap();
    let offscreen = body
        .control
        .position(body.control.index(0).unwrap())
        .unwrap();
    let pair = body.control.position(last_index - 3).unwrap();
    let lf = body.control.position(last_index - 1).unwrap();
    let empty = body.control.position(last_index).unwrap();
    assert!(offscreen.y < 0 && previous <= last_index - 3);
    assert_eq!(pair.y, lf.y);
    assert!(lf.x > pair.x && empty.y > lf.y);
    eprintln!("EM_LINEINDEX={previous}..{last_index} offscreen_y={} pair=({},{}) lf=({},{}) empty=({},{})",
        offscreen.y, pair.x, pair.y, lf.x, lf.y, empty.x, empty.y);
    let rows = body.control.rows(page.length).unwrap();
    let last = rows.last().unwrap();
    assert_eq!((last.start, last.end), (page.length, page.length));
    assert!(rows.windows(2).all(|w| w[0].y < w[1].y));
    eprintln!(
        "page={} first={} last={} final=({}, {})",
        page.length,
        body.control.first(),
        body.control.count() - 1,
        last.x,
        last.y
    );
    body.replace(3, state.sequence, eof - 1, eof, "", None)
        .unwrap();
    let no_lf = body.authoritative().unwrap();
    assert!(no_lf.document.markdown.ends_with("B𠀀"));
    body.undo(3, no_lf.sequence, false).unwrap();
    let with_lf = body.authoritative().unwrap();
    assert_eq!(with_lf.document.markdown, state.document.markdown);
    body.undo(3, with_lf.sequence, false).unwrap();
    let original = body.authoritative().unwrap();
    assert_eq!(original.document.markdown, doc.markdown);
    assert_eq!(original.selection, backwards);
    assert_eq!(body.control.hwnd, hwnd);
}
