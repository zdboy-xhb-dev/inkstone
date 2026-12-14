'use strict';
// API contracts: https://github.com/pillarjs/iconv-lite and https://github.com/runk/node-chardet
const iconv = require('iconv-lite');
const chardet = require('chardet');
const encodings = require('../shared/text-encodings.json');
const ids = new Set(encodings.map(value => value.id));
const marks = { utf8: Buffer.from([0xef, 0xbb, 0xbf]), utf16le: Buffer.from([0xff, 0xfe]), utf16be: Buffer.from([0xfe, 0xff]) };
function validEncoding(encoding) {
  if (!ids.has(encoding)) throw new Error('不支持的文本编码。');
  return encoding;
}
function decodeAs(bytes, encoding) {
  const text = iconv.decode(bytes, validEncoding(encoding), { stripBOM: false });
  if (!iconv.encode(text, encoding).equals(bytes)) throw new Error('文件字节不符合所选编码，请选择其他编码重新打开。');
  if (/[\x00-\x08\x0e-\x1f]/.test(text)) throw new Error('该文件包含二进制内容，无法作为文本打开。');
  return text;
}
function decodeText(bytes, requested) {
  if (requested == null) requested = 'auto'; // JSON array transport represents an omitted argument as null.
  if (requested !== undefined && requested !== 'auto') validEncoding(requested);
  if (bytes.subarray(0, 4).equals(Buffer.from([0xff, 0xfe, 0, 0])) || bytes.subarray(0, 4).equals(Buffer.from([0, 0, 0xfe, 0xff]))) throw new Error('暂不支持 UTF-32，请先转为 UTF-8 或 UTF-16。');
  const marked = Object.keys(marks).find(id => bytes.length >= marks[id].length && bytes.subarray(0, marks[id].length).equals(marks[id]));
  let encoding = requested && requested !== 'auto' ? requested : marked;
  let guessed = false;
  if (!encoding) {
    // Detect BOM-less UTF-16 before UTF-8 (ASCII UTF-16 bytes are also valid UTF-8).
    const sample = bytes.subarray(0, 65536);
    let even = 0, odd = 0;
    for (let i = 0; i < sample.length; i++) if (sample[i] === 0) { if (i % 2) odd++; else even++; }
    if (sample.length >= 4 && sample.length % 2 === 0 && (odd > sample.length / 5 || even > sample.length / 5)) { encoding = odd > even ? 'utf16le' : 'utf16be'; guessed = true; }
    else { try { new TextDecoder('utf-8', { fatal: true }).decode(bytes); encoding = 'utf8'; } catch {} }
    if (!encoding) {
      const aliases = { 'GB18030': 'gb18030', 'Big5': 'big5', 'Shift_JIS': 'shift_jis', 'EUC-KR': 'euc-kr', 'windows-1252': 'windows1252', 'ISO-8859-1': 'windows1252', 'ISO-8859-2': 'windows1252' };
      const candidates = chardet.analyse(sample).map(result => aliases[result.name]).filter(Boolean);
      encoding = [...new Set([...candidates, 'gb18030', 'big5', 'shift_jis', 'windows1252'])].find(id => { try { decodeAs(bytes, id); return true; } catch { return false; } });
      if (!encoding) throw new Error('无法识别文本编码，文件可能损坏或含有二进制内容。');
      guessed = true;
    }
  }
  const bom = marked === encoding;
  const text = decodeAs(bom ? bytes.subarray(marks[encoding].length) : bytes, encoding);
  return { text, encoding, bom, encodingGuessed: guessed };
}
function encodeText(text, encoding, bom) {
  validEncoding(encoding);
  const bytes = iconv.encode(text, encoding);
  if (iconv.decode(bytes, encoding, { stripBOM: false }) !== text) throw new Error('当前编码无法完整表示新增字符，未覆盖原文件。请使用底部编码菜单“另存为此编码”，选择 UTF-8。');
  return bom && marks[encoding] ? Buffer.concat([marks[encoding], bytes]) : bytes;
}
module.exports = { decodeText, encodeText, validEncoding };
