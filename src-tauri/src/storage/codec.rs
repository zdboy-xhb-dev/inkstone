use super::{StorageError, StorageResult};
use crate::i18n;
use encoding_rs::{
    DecoderResult, Encoding, BIG5, EUC_KR, GB18030, GBK, SHIFT_JIS, UTF_16BE, UTF_16LE, UTF_8,
    WINDOWS_1252,
};
use std::{borrow::Cow, sync::LazyLock};

pub(super) const MAX_BYTES: usize = 50 * 1024 * 1024;
pub(super) const MAX_TEXT_BYTES: usize = 3 * MAX_BYTES;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum TextEncoding {
    Utf8,
    Utf16Le,
    Utf16Be,
    Gb18030,
    Gbk,
    Big5,
    ShiftJis,
    EucKr,
    Windows1252,
}
use TextEncoding::*;

impl TextEncoding {
    pub(super) fn parse(name: &str) -> StorageResult<Self> {
        let encoding = match name {
            "utf8" => Utf8,
            "utf16le" => Utf16Le,
            "utf16be" => Utf16Be,
            "gb18030" => Gb18030,
            "gbk" => Gbk,
            "big5" => Big5,
            "shift_jis" => ShiftJis,
            "euc-kr" => EucKr,
            "windows1252" => Windows1252,
            _ => {
                return Err(StorageError::invalid(i18n::text(
                    "error.textEncodingUnsupported",
                )))
            }
        };
        Ok(encoding)
    }

    pub(super) fn id(self) -> &'static str {
        match self {
            Utf8 => "utf8",
            Utf16Le => "utf16le",
            Utf16Be => "utf16be",
            Gb18030 => "gb18030",
            Gbk => "gbk",
            Big5 => "big5",
            ShiftJis => "shift_jis",
            EucKr => "euc-kr",
            Windows1252 => "windows1252",
        }
    }

    fn decoder(self) -> &'static Encoding {
        match self {
            Utf8 => UTF_8,
            Utf16Le => UTF_16LE,
            Utf16Be => UTF_16BE,
            Gb18030 => GB18030,
            Gbk => GBK,
            Big5 => BIG5,
            ShiftJis => SHIFT_JIS,
            EucKr => EUC_KR,
            Windows1252 => WINDOWS_1252,
        }
    }

    pub(super) fn mark(self) -> &'static [u8] {
        match self {
            Utf8 => b"\xef\xbb\xbf",
            Utf16Le => b"\xff\xfe",
            Utf16Be => b"\xfe\xff",
            _ => b"",
        }
    }

    pub(super) fn utf16(self) -> bool {
        matches!(self, Utf16Le | Utf16Be)
    }

    fn decode(self, bytes: &[u8]) -> Option<Cow<'_, str>> {
        // encoding_rs shares a GB18030 decoder between the two labels, including
        // four-byte sequences which an explicit Windows-936 reopen must reject.
        if self == Gbk {
            let mut remaining = bytes;
            while let Some((&first, rest)) = remaining.split_first() {
                remaining = if first > 0x80 {
                    let (&next, tail) = rest.split_first()?;
                    if next.is_ascii_digit() {
                        return None;
                    }
                    tail
                } else {
                    rest
                };
            }
        }
        if self == Windows1252
            && bytes
                .iter()
                .any(|byte| matches!(byte, 0x81 | 0x8d | 0x8f | 0x90 | 0x9d))
        {
            return None;
        }
        self.decoder()
            .decode_without_bom_handling_and_without_replacement(bytes)
    }

    fn encode_into(self, text: &str, bytes: &mut Vec<u8>) -> StorageResult<()> {
        if text.is_empty() {
            return Ok(());
        }
        match self {
            Utf8 => bytes.extend_from_slice(text.as_bytes()),
            Utf16Le | Utf16Be => {
                for value in text.encode_utf16() {
                    let pair = if self == Utf16Le {
                        value.to_le_bytes()
                    } else {
                        value.to_be_bytes()
                    };
                    bytes.extend_from_slice(&pair);
                }
            }
            _ => {
                let (encoded, _, lossy) = self.decoder().encode(text);
                if lossy || !self.decode(&encoded).is_some_and(|unique| unique == text) {
                    return Err(StorageError::invalid(i18n::text("error.textEncode")));
                }
                bytes.extend_from_slice(&encoded);
            }
        }
        if bytes.len() > MAX_BYTES {
            return Err(StorageError::invalid(i18n::text("error.encodedTextSize")));
        }
        Ok(())
    }

    fn append_eol(self, bytes: &mut Vec<u8>, eol: &str) {
        for &byte in eol.as_bytes() {
            match self {
                Utf16Le => bytes.extend_from_slice(&[byte, 0]),
                Utf16Be => bytes.extend_from_slice(&[0, byte]),
                _ => bytes.push(byte),
            }
        }
    }
}

#[derive(Clone, Copy, Debug)]
pub(super) struct TextFormat {
    pub encoding: TextEncoding,
    pub bom: bool,
    pub eol: &'static str,
}

impl TextFormat {
    pub(super) fn retain_leading_character(&mut self, text: &str) {
        // A literal U+FEFF at the first position requires a separate BOM so
        // reopening cannot consume the authored character as a format marker.
        if !self.encoding.mark().is_empty() && text.starts_with('\u{feff}') {
            self.bom = true;
        }
    }
}

impl Default for TextFormat {
    fn default() -> Self {
        Self {
            encoding: Utf8,
            bom: false,
            eol: "\n",
        }
    }
}

pub(super) struct Decoded<'a> {
    pub text: Cow<'a, str>,
    pub format: TextFormat,
    pub guessed: bool,
}

impl<'a> Decoded<'a> {
    pub(super) fn payload(&self, raw: &'a [u8]) -> &'a [u8] {
        if self.format.bom {
            &raw[self.format.encoding.mark().len()..]
        } else {
            raw
        }
    }
}

fn binary(text: &str) -> bool {
    text.bytes().any(|byte| matches!(byte, 0..=8 | 14..=31))
}

pub(super) fn equals_normalized(mut source: &str, mut normalized: &str) -> bool {
    while let Some(pos) = source.find('\r') {
        let Some(rest) = normalized
            .strip_prefix(&source[..pos])
            .and_then(|value| value.strip_prefix('\n'))
        else {
            return false;
        };
        source = &source[pos + 1..];
        source = source.strip_prefix('\n').unwrap_or(source);
        normalized = rest;
    }
    source == normalized
}

pub(super) fn validate_text(text: &str) -> StorageResult<()> {
    if text.len() > MAX_TEXT_BYTES || binary(text) {
        return Err(StorageError::invalid(i18n::text("error.invalidText")));
    }
    Ok(())
}

pub(super) fn normalize(text: &str) -> Cow<'_, str> {
    if !text.contains('\r') {
        return Cow::Borrowed(text);
    }
    let mut normalized = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(pos) = rest.find('\r') {
        normalized.push_str(&rest[..pos]);
        normalized.push('\n');
        rest = &rest[pos + 1..];
        if let Some(after_lf) = rest.strip_prefix('\n') {
            rest = after_lf;
        }
    }
    normalized.push_str(rest);
    Cow::Owned(normalized)
}

pub(super) fn decode<'a>(bytes: &'a [u8], requested: Option<&str>) -> StorageResult<Decoded<'a>> {
    if bytes.starts_with(b"\xff\xfe\0\0") || bytes.starts_with(b"\0\0\xfe\xff") {
        return Err(StorageError::invalid(i18n::text("error.textUtf32")));
    }
    let requested = requested
        .filter(|value| *value != "auto")
        .map(TextEncoding::parse)
        .transpose()?;
    let marked = [Utf8, Utf16Le, Utf16Be]
        .into_iter()
        .find(|code| bytes.starts_with(code.mark()));
    let exact = requested.or(marked);
    if let Some(encoding) = exact {
        let bom = marked == Some(encoding);
        let payload = if bom {
            &bytes[encoding.mark().len()..]
        } else {
            bytes
        };
        let text = encoding
            .decode(payload)
            .ok_or_else(|| StorageError::invalid(i18n::text("error.textDecode")))?;
        return decoded(text, encoding, bom, false);
    }
    let sample = &bytes[..bytes.len().min(65536)];
    if let Some(encoding) = unmarked_utf16(sample) {
        if let Some(text) = encoding.decode(bytes) {
            if !binary(&text) {
                return decoded(text, encoding, false, true);
            }
        }
    }
    if let Ok(text) = std::str::from_utf8(bytes) {
        return decoded(Cow::Borrowed(text), Utf8, false, false);
    }
    // In a byte-oriented encoding all these controls occur only as raw bytes.
    if bytes.iter().any(|byte| matches!(byte, 0..=8 | 14..=31)) {
        return Err(StorageError::invalid(i18n::text("error.textBinary")));
    }
    let mut candidates = [Gb18030, Big5, ShiftJis, EucKr, Windows1252].map(|encoding| {
        let score = (0..=usize::min(3, sample.len()))
            .find_map(|tail| {
                encoding
                    .decode(&sample[..sample.len() - tail])
                    .map(|decoded| plausibility(encoding, &decoded))
            })
            .unwrap_or(i64::MIN);
        (encoding, score)
    });
    candidates.sort_by_key(|(_, score)| std::cmp::Reverse(*score));
    for (encoding, _) in candidates {
        if let Some(text) = encoding.decode(bytes) {
            return decoded(text, encoding, false, true);
        }
    }
    Err(StorageError::invalid(i18n::text(
        "error.textEncodingUnknown",
    )))
}

// All legacy candidates in decode() share the ASCII range. An all-ASCII
// head with no NULs also excludes the unmarked UTF-16 heuristic. Never
// infer that a valid non-ASCII UTF-8 prefix proves the rest of a file.
pub(super) fn invariant_ascii_head(bytes: &[u8]) -> bool {
    bytes.len() >= 65536 && bytes.is_ascii() && !bytes.contains(&0)
}

/// A bounded, stream-decoded prefix of a text file.
///
/// The prefix may end inside a multi-byte character, a UTF-16 code unit, a
/// surrogate pair, or a CRLF pair. Incomplete trailing input is left in the
/// decoder instead of becoming a replacement character, so `text` is always a
/// valid prefix of the same decoding rules used by [`decode`].
pub(super) struct FirstPageDecode {
    pub text: String,
    pub format: TextFormat,
    pub guessed: bool,
}

/// Decode a bounded first page using the production BOM and heuristic rules.
///
/// Returns `None` whenever the bounded prefix cannot be decoded with the
/// encodings that [`decode`] can verify from the file head alone. Callers must
/// then use the existing full-file read, which also covers legacy encodings.
/// `file_len` is the observed total length; when the prefix reaches it, the
/// decoder is flushed in its final mode.
pub(super) fn decode_first_page(bytes: &[u8], file_len: u64) -> Option<FirstPageDecode> {
    if bytes.starts_with(b"\xff\xfe\0\0") || bytes.starts_with(b"\0\0\xfe\xff") {
        return None;
    }
    let complete = file_len <= bytes.len() as u64;
    let marked = [Utf8, Utf16Le, Utf16Be]
        .into_iter()
        .find(|code| bytes.starts_with(code.mark()));
    if let Some(encoding) = marked {
        let text = decode_prefix(encoding, &bytes[encoding.mark().len()..], complete)?;
        if binary(&text) {
            return None;
        }
        return Some(FirstPageDecode {
            format: TextFormat {
                encoding,
                bom: true,
                eol: line_ending(&text),
            },
            text,
            guessed: false,
        });
    }
    let sample = &bytes[..bytes.len().min(65536)];
    if let Some(encoding) = unmarked_utf16(sample) {
        if let Some(text) = decode_prefix(encoding, bytes, complete) {
            if !binary(&text) {
                return Some(FirstPageDecode {
                    format: TextFormat {
                        encoding,
                        bom: false,
                        eol: line_ending(&text),
                    },
                    text,
                    guessed: true,
                });
            }
        }
    }
    // An unmarked file whose prefix is not valid UTF-8 may still be a legacy
    // encoding. That decision needs the whole file, so it stays on the
    // existing full-read fallback.
    let text = decode_prefix(Utf8, bytes, complete)?;
    if binary(&text) {
        return None;
    }
    Some(FirstPageDecode {
        format: TextFormat {
            encoding: Utf8,
            bom: false,
            eol: line_ending(&text),
        },
        text,
        guessed: false,
    })
}

pub(super) fn decode_prefix(encoding: TextEncoding, bytes: &[u8], last: bool) -> Option<String> {
    let mut decoder = encoding.decoder().new_decoder_without_bom_handling();
    let mut text = String::with_capacity(bytes.len().saturating_mul(2).max(16));
    let mut offset = 0usize;
    loop {
        let remaining = bytes.len() - offset;
        let mut buffer = String::with_capacity(remaining.saturating_mul(2).max(16));
        let (result, read) =
            decoder.decode_to_string_without_replacement(&bytes[offset..], &mut buffer, last);
        text.push_str(&buffer);
        offset += read;
        match result {
            DecoderResult::InputEmpty => {
                return (offset == bytes.len()).then_some(text);
            }
            DecoderResult::OutputFull => {
                if read == 0 {
                    return None;
                }
            }
            DecoderResult::Malformed(_, _) => return None,
        }
    }
}

fn line_ending(text: &str) -> &'static str {
    if text.contains("\r\n") {
        "\r\n"
    } else if text.contains('\r') {
        "\r"
    } else {
        "\n"
    }
}

fn decoded(
    text: Cow<'_, str>,
    encoding: TextEncoding,
    bom: bool,
    guessed: bool,
) -> StorageResult<Decoded<'_>> {
    if binary(&text) {
        return Err(StorageError::invalid(i18n::text("error.textBinary")));
    }
    let eol = if text.contains("\r\n") {
        "\r\n"
    } else if text.contains('\r') {
        "\r"
    } else {
        "\n"
    };
    Ok(Decoded {
        text,
        format: TextFormat { encoding, bom, eol },
        guessed,
    })
}

fn unmarked_utf16(sample: &[u8]) -> Option<TextEncoding> {
    let mut zeros = [0; 2];
    for (index, byte) in sample.iter().enumerate() {
        if *byte == 0 {
            zeros[index % 2] += 1;
        }
    }
    if sample.len() < 4 {
        return None;
    }
    if zeros[1] > sample.len() / 5 && zeros[1] > 4 * zeros[0] {
        Some(Utf16Le)
    } else if zeros[0] > sample.len() / 5 && zeros[0] > 4 * zeros[1] {
        Some(Utf16Be)
    } else {
        None
    }
}

static COMMON_HAN: LazyLock<Vec<char>> = LazyLock::new(|| {
    let mut chars: Vec<_> = concat!(
        "的一是不了在人有我他这个为之来大以中上们到说国和地也子时道出而要于就下得可你年生自会那后能对着事其里所去行过家十用发天如然作方成者多日都三小军无同么经法当起与好看学进种将还分此心前面又定见只主没公知全工使文情明性高长最样现从开回想物实些把本给世两次身动制向实重意已机点门问力相新机第感正现实真话测试编码代码内容文字河流山川小说生活故事作者之间讲述记录变化人物开始读写保存结束",
        "這個為來們國時會後對著裡過發無麼經當與學進種將還見沒實將給兩動點門問機現實話測試編碼代碼內容文字河流山川小說生活故事作者之間講述記錄變化人物開始讀寫儲存結束"
    ).chars().collect();
    chars.sort_unstable();
    chars
});
const COMMON_HANGUL: &str = "가나다라마바사아자차카타파하이의은는을를에와과한있다되로수도저정확인입니국어문자인코딩저장합학안녕세계서로새로운읽기학교사람한국우리오늘내일내용으로시간그리고영안녕하세요사용한글문서테스트";

fn plausibility(encoding: TextEncoding, text: &str) -> i64 {
    let mut score = 0;
    let mut non_ascii = 0;
    let mut prior = ' ';
    let mut chars = text.chars().peekable();
    while let Some(ch) = chars.next() {
        if !ch.is_ascii() {
            non_ascii += 1;
            score += match ch {
                '\u{3041}'..='\u{30fa}' if encoding == ShiftJis => 15,
                '\u{ac00}'..='\u{d7a3}' if encoding == EucKr => {
                    if COMMON_HANGUL.contains(ch) {
                        14
                    } else {
                        1
                    }
                }
                '\u{4e00}'..='\u{9fff}' if encoding != EucKr => {
                    if COMMON_HAN.binary_search(&ch).is_ok() {
                        11
                    } else {
                        2
                    }
                }
                '\u{3000}'..='\u{303f}' | '\u{ff01}'..='\u{ff60}' if encoding != Windows1252 => 3,
                '\u{ff61}'..='\u{ff9f}' if encoding == ShiftJis => -1,
                '\u{a0}'..='\u{ff}'
                    if encoding == Windows1252
                        && ch.is_alphabetic()
                        && (prior.is_ascii_alphabetic()
                            || chars.peek().is_some_and(char::is_ascii_alphabetic)) =>
                {
                    8
                }
                '“' | '”' | '‘' | '’' | '—' | '–' | '€' | '…' if encoding == Windows1252 => {
                    5
                }
                _ => -7,
            };
        }
        prior = ch;
    }
    score * 1000 / non_ascii.max(1)
}

#[derive(Clone, Copy)]
struct Line<'a> {
    text: &'a str,
    eol: &'static str,
    raw: &'a [u8],
}

#[derive(Clone)]
struct Lines<'a> {
    text: &'a str,
    payload: &'a [u8],
    encoding: TextEncoding,
}

impl<'a> Iterator for Lines<'a> {
    type Item = Line<'a>;
    fn next(&mut self) -> Option<Self::Item> {
        if self.text.is_empty() {
            return None;
        }
        let (text, eol) = take_line(&mut self.text);
        let raw = if self.payload.is_empty() {
            &[]
        } else {
            let (end, eol_width) = match self.encoding {
                Utf8 => (text.len(), 1),
                Utf16Le | Utf16Be => {
                    let pos = self
                        .payload
                        .chunks_exact(2)
                        .position(|pair| match self.encoding {
                            Utf16Le => matches!(pair, [b'\r' | b'\n', 0]),
                            _ => matches!(pair, [0, b'\r' | b'\n']),
                        })
                        .map_or(self.payload.len(), |units| units * 2);
                    (pos, 2)
                }
                _ => (
                    self.payload
                        .iter()
                        .position(|b| matches!(b, b'\r' | b'\n'))
                        .unwrap_or(self.payload.len()),
                    1,
                ),
            };
            let raw = &self.payload[..end];
            self.payload = &self.payload[end + eol_width * eol.len()..];
            raw
        };
        Some(Line { text, eol, raw })
    }
}

fn take_line<'a>(text: &mut &'a str) -> (&'a str, &'static str) {
    let rest = *text;
    let end = rest.find(['\r', '\n']).unwrap_or(rest.len());
    let eol = match rest.as_bytes().get(end..) {
        Some([b'\r', b'\n', ..]) => "\r\n",
        Some([b'\r', ..]) => "\r",
        Some([b'\n', ..]) => "\n",
        _ => "",
    };
    *text = &rest[end + eol.len()..];
    (&rest[..end], eol)
}

fn suffix_starts(mut old: &str, mut new: &str) -> (usize, usize) {
    fn last_line(text: &str) -> (&str, &str) {
        let body = text
            .strip_suffix("\r\n")
            .or_else(|| text.strip_suffix(['\r', '\n']))
            .unwrap_or(text);
        let start = body.rfind(['\r', '\n']).map_or(0, |end| end + 1);
        (&text[..start], &body[start..])
    }
    while !old.is_empty() && !new.is_empty() {
        let (old_prefix, old_line) = last_line(old);
        let (new_prefix, new_line) = last_line(new);
        if old_line != new_line {
            break;
        }
        old = old_prefix;
        new = new_prefix;
    }
    (old.len(), new.len())
}

// Find a nearby common line even when a paste removes and inserts several lines.
// The indexed lookahead is built only at edit boundaries, keeping long unchanged
// sections streaming. The common suffix is recovered separately without a bound.
fn next_anchor(mut old: Lines<'_>, mut new: Lines<'_>, line: Line<'_>) -> Option<(usize, usize)> {
    const LOOKAHEAD: usize = 192;
    let old_line = old.next()?;
    if let Some(skipped) = old
        .clone()
        .take(LOOKAHEAD)
        .position(|prior| prior.text == line.text)
    {
        return Some((skipped + 1, 0));
    }
    if let Some(skipped) = new
        .clone()
        .take(LOOKAHEAD)
        .position(|later| later.text == old_line.text)
    {
        return Some((0, skipped + 1));
    }
    let mut positions = std::collections::HashMap::new();
    for (index, prior) in old.take(LOOKAHEAD).enumerate() {
        positions.entry(prior.text).or_insert(index + 1);
    }
    new.by_ref()
        .take(LOOKAHEAD)
        .enumerate()
        .filter_map(|(index, later)| positions.get(later.text).map(|&prior| (prior, index + 1)))
        .min_by_key(|&(prior, later)| (prior + later, later))
}

// Preserve the actual source line bytes, including duplicate legacy mappings.
pub(super) fn encode<'a>(
    text: &str,
    format: TextFormat,
    eol_preference: &str,
    original: Option<(&Decoded<'_>, &'a [u8])>,
) -> StorageResult<Cow<'a, [u8]>> {
    let forced_eol = match eol_preference {
        "lf" => Some("\n"),
        "crlf" => Some("\r\n"),
        _ => None,
    };
    if let Some((source, bytes)) = original {
        if forced_eol.is_none()
            && format.encoding == source.format.encoding
            && format.bom == source.format.bom
            && equals_normalized(&source.text, text)
        {
            return Ok(Cow::Borrowed(bytes));
        }
    }
    let (source, payload, source_encoding) =
        original.map_or(("", &[][..], format.encoding), |(decoded, raw)| {
            (
                decoded.text.as_ref(),
                decoded.payload(raw),
                decoded.format.encoding,
            )
        });
    let (old_suffix, new_suffix) = suffix_starts(source, text);
    let mut old = Lines {
        text: source,
        payload,
        encoding: source_encoding,
    };
    let mut new = Lines {
        text,
        payload: &[],
        encoding: format.encoding,
    };
    let same_encoding = source_encoding == format.encoding;
    let capacity = if payload.is_empty() {
        text.len()
    } else {
        payload.len()
    };
    let mut output = Vec::with_capacity(capacity.min(MAX_BYTES));
    let mut pending = String::new();
    if format.bom {
        output.extend_from_slice(format.encoding.mark());
    }
    let mut preceding_eol = "";
    let mut edit = (0, 0);
    while let Some(line) = new.next() {
        let suffix = new.text.len() < text.len() - new_suffix;
        let aligned = if suffix {
            while old.text.len() > source.len() - old_suffix {
                old.next();
            }
            old.next()
        } else {
            if edit == (0, 0) {
                if old
                    .clone()
                    .next()
                    .is_some_and(|prior| prior.text != line.text)
                {
                    edit = next_anchor(old.clone(), new.clone(), line).unwrap_or((0, 0));
                    if edit.1 == 0 {
                        for _ in 0..edit.0 {
                            old.next();
                        }
                        edit.0 = 0;
                    }
                }
            }
            if edit.1 == 0 {
                old.next()
            } else {
                edit.1 -= 1;
                if edit.0 > 0 {
                    edit.0 -= 1;
                    let prior = old.next();
                    if edit.1 == 0 {
                        for _ in 0..edit.0 {
                            old.next();
                        }
                        edit.0 = 0;
                    }
                    prior
                } else {
                    None
                }
            }
        };
        let mut eol = if line.eol.is_empty() {
            ""
        } else {
            forced_eol
                .or_else(|| aligned.map(|prior| prior.eol).filter(|eol| !eol.is_empty()))
                .unwrap_or(format.eol)
        };
        // A newly adjacent CR and LF must still represent two normalized lines.
        if line.text.is_empty() && preceding_eol == "\r" && eol == "\n" {
            eol = "\r\n";
        }
        preceding_eol = eol;
        if let Some(prior) = aligned.filter(|prior| prior.text == line.text && same_encoding) {
            if !pending.is_empty() {
                format.encoding.encode_into(&pending, &mut output)?;
                pending.clear();
            }
            output.extend_from_slice(prior.raw);
            format.encoding.append_eol(&mut output, eol);
        } else {
            pending.push_str(line.text);
            pending.push_str(eol);
        }
        if output.len() > MAX_BYTES {
            return Err(StorageError::invalid(i18n::text("error.encodedTextSize")));
        }
    }
    format.encoding.encode_into(&pending, &mut output)?;
    Ok(Cow::Owned(output))
}
