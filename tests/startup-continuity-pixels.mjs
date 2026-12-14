// Pixel analysis is shared by the native desktop path and the in-memory tests.
// No OCR model, application events, or golden screenshots are required.
import { createHash } from 'node:crypto';

export const lines = 163840, middle = lines / 2;
export const marker = i => `Inkstone ${String(i).padStart(6, '0')}`;
// Independently audit the recorder's normalized TXT bounds in events.json.
// The native side also compares every character against the real file.
export function validPageBounds(length, offset, count) {
  return [length, offset, count].every(Number.isSafeInteger) && offset >= 0 && offset < length &&
    count >= Math.min(60000, length - offset) && count <= length - offset;
}
// Four ink runs form an 8-bit word. The first run encodes the phase and
// the other three encode six bits of the line number. Three adjacent rows
// identify their absolute position, even within a page of identical prose.
function word(i) { return ((i % 3) << 6) | ((i >>> (6 * (i % 3))) & 63); }
export function runs(i) {
  const value = word(i);
  return [4, ...[6, 4, 2, 0].map(b => ((value >>> b) & 3) + 1)];
}
export function fixture(kind) {
  const count = kind === 'md' ? 16 : kind === 'small' ? 256 : lines;
  const bytes = Buffer.alloc(count * 64, 32);
  for (let i = 0; i < count; i++) {
    const text = i === middle ? '# INKSTONE MIDDLE'
      : `${runs(i).map(n => 'M'.repeat(n)).join('   ')}   ${marker(i)} local test`;
    if (text.length > 63) throw new Error('Line overflow');
    bytes.write(text, i * 64, 'ascii'); bytes[i * 64 + 63] = 10;
  }
  if (kind === 'bom') {
    // Exactly 10 MiB INCLUDING the BOM. Consume three padding bytes from
    // the final line. All preceding lines still have a 64-character stride.
    bytes.copyWithin(3, 0, bytes.length - 4);
    bytes.set([0xef, 0xbb, 0xbf]);
    return bytes;
  }
  // The rich Markdown view preserves the spacing in a fenced code block.
  return kind === 'md' ? Buffer.from('```\n' + bytes.toString('ascii').replace(/ +\n/g, '\n') + '```\n') : bytes;
}
const triples = new Map();
for (let i = 0; i < lines - 2; ++i) {
  const key = word(i) * 65536 + word(i + 1) * 256 + word(i + 2);
  if (triples.has(key)) throw new Error(`Ambiguous row encoding at ${i}`);
  triples.set(key, i);
}

export function bitmap(bmp) {
  const width = bmp.readInt32LE(18), height = -bmp.readInt32LE(22);
  if (bmp.readUInt16LE(0) !== 0x4d42 || bmp.readUInt32LE(10) !== 54 || bmp.readUInt16LE(28) !== 32 ||
      bmp.readUInt32LE(30) !== 0 || width <= 0 || height <= 0 || width * height * 4 !== bmp.length - 54)
    throw new Error('Expected a top-down 32-bit BGRA capture');
  return { width, height, pixels: bmp.subarray(54) };
}
function bands(hist, min, maxGap) {
  const spans = [];
  let last = -Infinity;
  for (let i = 0; i < hist.length; i++) if (hist[i] >= min) {
    if (i - last > maxGap + 1) spans.push([i, i]);
    else spans.at(-1)[1] = i;
    last = i;
  }
  return spans;
}
function symbol(groups, scale) {
  for (let j = 0; j <= groups.length - 6; j++) {
    const g = groups.slice(j, j + 6);
    // Three spaces between groups. Measure actual on-screen pitch instead
    // of assuming the installed monospace font, zoom, or monitor DPI.
    const unit = (g[1][0] - g[0][0]) / 7;
    if (unit < 5.5 * scale || unit > 12.5 * scale || Math.abs(g[0][1] - g[0][0] + 1 - 4 * unit) > unit * .62 ||
        g[5][1] - g[5][0] < 5 * unit) continue;
    let value = 0;
    for (let k = 1; k <= 4; k++) {
      const span = (g[k + 1][0] - g[k][0]) / unit - 3;
      const size = Math.round(span);
      if (size < 1 || size > (k === 1 ? 3 : 4) || Math.abs(size - span) > .4 ||
          Math.abs(g[k][1] - g[k][0] + 1 - size * unit) > .63 * unit) { value = -1; break; }
      value = value * 4 + size - 1;
    }
    if (value >= 0) return { value, x: g[1][0], pitch: unit };
  }
}
function decode(words, scale) {
  const rows = new Map();
  for (let i = 2; i < words.length; i++) {
    const a = words[i - 2], b = words[i - 1], c = words[i];
    if (Math.abs(a.x - b.x) > 1 || Math.abs(b.x - c.x) > 1 || Math.abs(b.y * 2 - a.y - c.y) > 2 ||
        b.y - a.y < scale * 13 || b.y - a.y > scale * 45) continue;
    const line = triples.get(a.value * 65536 + b.value * 256 + c.value);
    if (line === undefined) continue;
    for (const [n, row] of [a, b, c].entries()) rows.set(row.y, { line: line + n, x: row.x, y: row.y, pitch: row.pitch });
  }
  return [...rows.values()];
}
function railPixels(image, frame, rail, night, scale) {
  if (!rail || frame.state !== 'main') return null;
  const [left, top] = frame.rect;
  const x0 = Math.max(0, rail[0] - left + Math.ceil(2 * scale));
  const x1 = Math.min(image.width, rail[2] - left - Math.ceil(2 * scale));
  const y0 = Math.max(0, rail[1] - top), y1 = Math.min(image.height, rail[3] - top);
  if (x1 - x0 < 5 * scale || y1 - y0 < 24 * scale) return null;
  let rows = 0, first = null, last = null;
  for (let y = y0; y < y1; ++y) {
    let ink = 0;
    for (let x = x0; x < x1; ++x) {
      const n = y * image.width + x;
      const green = image.green ? image.green[n] : image.pixels[n * 4 + 1];
      if (night ? green > 54 : green < 236) ++ink;
    }
    if (ink >= (x1 - x0) * .5) { rows++; first ??= y + top; last = y + top; }
  }
  return { first, last, rows, visible: rows >= 8 * scale };
}
function measure(image, frame, editor, rail, rich = false) {
  const { width: w, height: h, pixels } = image;
  const [left, top, right, bottom] = frame.rect;
  if (right - left !== w || bottom - top !== h) throw new Error('Desktop crop geometry mismatch');
  const s = frame.dpi / 96, hint = frame.state === 'hint';
  const night = frame.night > frame.paper;
  if (!(s >= .75 && s <= 6)) throw new Error('Unsupported capture scale');
  // Search beyond the final editor, so an early shifted page cannot be
  // mistaken for a blank shell. The independent chrome sample excludes text.
  const clip = hint ? [0, 0] : rich ? [Math.max(0, editor[0] - left), Math.max(0, editor[1] - top)]
    : [Math.max(0, editor[0] - left - Math.round(26 * s)),
    Math.max(0, Math.min(editor[1] - top, Math.round(44 * s)))];
  // The rail is measured separately. Its vertical thumb must not merge
  // nearby line bands or count as text outside the loading indicator.
  const bodyRight = rich ? Math.min(w, editor[2] - left)
    : !hint && rail?.[0] >= editor[2] - 2 * s ? Math.min(w, rail[0] - left) : w;
  const mask = new Uint8Array(w * h), hist = new Uint32Array(h);
  const sidebarRight = Math.max(0, Math.min(w, Math.floor(248 * s), Math.floor(editor[0] - left - 14 * s)));
  let chrome = 0, ink = 0, center = 0, outside = 0, sidebar = 0, toolbar = 0, header = 0;
  const centerX = editor[0] + (editor[2] - editor[0]) / 2, centerY = editor[1] + (editor[3] - editor[1]) / 2;
  for (let y = 0, n = 0; y < h; y++) {
    for (let x = 0; x < w; x++, n++) {
      const green = image.green ? image.green[n] : pixels[n * 4 + 1];
      if (night ? green < 126 : green > 157) continue;
      mask[n] = 1;
      if (y < 52 * s || x < Math.min(w / 8, editor[0] - left - 30 * s)) chrome++;
      if (y < 52 * s) {
        header++;
        if (x >= sidebarRight) toolbar++;
      } else if (x < sidebarRight) sidebar++;
      if (x < clip[0] || x >= bodyRight || y < clip[1] || (rich && y + top >= editor[3])) continue;
      hist[y]++; ink++;
      if (x + left > editor[0] + s * 2 && y + top > editor[1] + s * 3 && y + top < editor[3] - s * 3) {
        if (Math.abs(x + left - centerX) < 180 * s && Math.abs(y + top - centerY) < 85 * s) center++;
        else outside++;
      }
    }
  }
  const stripes = bands(hist, Math.ceil(6 * s), Math.floor(2 * s));
  const words = [];
  for (const [y0, y1] of stripes) {
    if (hint || y1 - y0 < s * 5 || y1 - y0 > 30 * s) continue;
    const columns = new Uint16Array(w);
    for (let y = y0; y <= y1; ++y)
      for (let x = clip[0]; x < bodyRight; ++x) columns[x] += mask[y * w + x];
    const match = symbol(bands(columns, Math.max(1, Math.floor(2 * s)), Math.ceil(s * 5)), s);
    if (match) words.push({ ...match, x: match.x + left, y: y0 + top });
  }
  const rows = decode(words, s);
  const brand = hint && ink >= 90 * s * s && stripes.filter(([a, b]) => b - a >= 5 * s).length >= 2;
  const waiting = !hint && !rows.length && center > 40 * s * s && outside < 85 * s * s && chrome > 40 * s * s;
  return { mask, w, h, left, top, s, bodyRight, sidebarRight, detail: { night, chrome, sidebar, toolbar, header, ink, center, outside, stripes: stripes.length,
    words: words.length, rows, brand, waiting, rail: railPixels(image, frame, rail, night, s),
    fingerprintFormat: image.green ? 'green8' : 'bgra32', sha256: createHash('sha256').update(image.green ?? pixels).digest('hex') } };
}

// Count horizontal columns with substantial ink differences inside the same
// editor. A thin, even full-height caret cannot establish desktop key echo.
function delta(base, next, editor) {
  if (!base || !next || base.left !== next.left || base.top !== next.top || base.w !== next.w || base.h !== next.h) return null;
  const { s, left, top, w, h } = base;
  const x0 = Math.max(0, editor[0] - left + 1), x1 = Math.min(w, editor[2] - left - 2);
  const y0 = Math.max(0, editor[1] - top + 1), y1 = Math.min(h, editor[3] - top - 2);
  let columns = 0, pixels = 0;
  const counts = new Uint16Array(w);
  for (let y = y0; y < y1; ++y) {
    for (let x = x0; x < x1; ++x) counts[x] += base.mask[y * w + x] ^ next.mask[y * w + x];
  }
  for (const count of counts) { pixels += count; if (count >= Math.ceil(1.5 * s)) columns++; }
  return { columns, pixels, changed: columns >= Math.ceil(4 * s) && pixels >= Math.ceil(12 * s * s),
    restored: columns <= Math.ceil(2 * s) && pixels <= Math.ceil(70 * s * s) };
}
// Desk evidence must change at the insertion itself. A rotating indicator or
// a second caret elsewhere in the editor cannot stand in for the key glyph.
function insertionBox(events, rows, scale) {
  if (!rows?.length) return null;
  const offset = events.insertionOffset;
  const txt = Number.isInteger(offset) && offset >= 0;
  const line = txt ? Math.floor(offset / 64) : rows[0].line;
  const row = rows.find(r => r.line === line);
  if (!row) return null;
  const x = row.x + ((txt ? offset % 64 : 0) - 7) * row.pitch;
  return [Math.floor(x - 1.5 * row.pitch), Math.floor(row.y - 4 * scale),
    Math.ceil(x + 6 * row.pitch), Math.ceil(row.y + 17 * scale)];
}
function lineInk(image, row) {
  const x0 = Math.max(0, Math.round(row.x - image.left - row.pitch * 7));
  const x1 = Math.min(image.w, Math.round(x0 + row.pitch * 35));
  const y0 = Math.max(0, row.y - image.top);
  const y1 = Math.min(image.h, y0 + Math.ceil(12 * image.s));
  let ink = 0;
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) ink += image.mask[y * image.w + x];
  return ink;
}
// Examine short spans across the complete 64-column fixture, even when its
// marker no longer decodes. A caret alone cannot register or restore a span.
function segments(image, r) {
  const chunks = [];
  const origin = r.x - image.left - 7 * r.pitch;
  const top = r.y - image.top, bottom = Math.min(image.h, top + Math.ceil(12 * image.s));
  for (let col = 0; col < 64; col += 4) {
    const x0 = Math.max(0, Math.round(origin + col * r.pitch));
    const x1 = Math.min(image.bodyRight, Math.round(origin + (col + 4) * r.pitch));
    if (x1 <= x0 || top < 0 || top >= bottom) break;
    let count = 0, width = 0, signature = 0;
    for (let x = x0; x < x1; ++x) {
      let pixels = 0;
      for (let y = top; y < bottom; ++y) pixels += image.mask[y * image.w + x];
      if (pixels) width++;
      signature = Math.imul(signature, 31) + pixels | 0;
      count += pixels;
    }
    chunks.push({ col, count, width, signature });
  }
  return chunks;
}
// Register ink islands at absolute desktop coordinates. Whole-region totals
// cannot distinguish a vanished outline item or letter from its neighbours.
// Only offsets into the in-memory binary mask are retained, never screenshots.
function localInk(tracks, image, frame, fail, kind, x0, y0, x1, y1, line = null, readable = true) {
  const { w, h, mask, left, top, s } = image;
  x0 = Math.max(0, Math.round(x0)); y0 = Math.max(0, Math.round(y0));
  x1 = Math.min(w, Math.round(x1)); y1 = Math.min(h, Math.round(y1));
  if (x1 <= x0 || y1 <= y0) return;
  const key = line === null ? kind : line;
  if (!tracks.has(key)) tracks.set(key, new Map());
  const parts = tracks.get(key);
  for (const part of parts.values()) {
    const [x, y, right, bottom] = part.rect;
    if (w !== part.stride || x < left || y < top || right > left + w || bottom > top + h) continue;
    const start = (y - top) * w + x - left;
    let atOrigin = 0;
    for (const offset of part.offsets) atOrigin += mask[start + offset];
    if (!atOrigin && !part.from) {
      part.from = frame.seq;
      fail(`${kind}_lost`, frame, { rect: part.rect, line, registered: part.seq });
    } else if (part.from && atOrigin === part.offsets.length) {
      fail(`${kind}_same_place_return`, frame, { rect: part.rect, line, from: part.from });
      delete part.from;
    }
  }
  if (!readable) return;
  const heights = new Uint32Array(y1 - y0);
  for (let y = y0; y < y1; ++y) for (let x = x0; x < x1; ++x) heights[y - y0] += mask[y * w + x];
  // A thin blinking caret never registers. Split the left column vertically
  // before splitting the ink horizontally so individual outline rows survive.
  const minWidth = Math.max(3, Math.ceil(2.5 * s));
  for (const [a, b] of bands(heights, minWidth, Math.ceil(s))) {
    if (b - a + 1 < 4 * s) continue;
    const columns = new Uint16Array(x1 - x0);
    for (let y = y0 + a; y <= y0 + b; ++y) for (let x = x0; x < x1; ++x) columns[x - x0] += mask[y * w + x];
    const islands = bands(columns, 1, 0);
    // Adjacent toolbar controls may share a baseline or enclosing outline.
    // A long uninterrupted strip must not turn them into one giant element.
    const step = Math.max(minWidth, Math.round(16 * s));
    const spans = kind === 'toolbar_item' ? islands.flatMap(([a, b]) => {
      const length = b - a + 1, n = length > step * 2 ? Math.ceil(length / step) : 1;
      return Array.from({ length: n }, (_, i) => [a + Math.floor(i * length / n), a + Math.floor((i + 1) * length / n) - 1]);
    }) : islands;
    for (const [lo, hi] of spans) {
      if (hi - lo + 1 < minWidth) continue;
      const x = x0 + lo, y = y0 + a;
      const rect = [left + x, top + y, left + x0 + hi + 1, top + y0 + b + 1];
      const id = rect.join(',');
      if (parts.has(id)) continue;
      const offsets = [];
      for (let j = 0; j <= b - a; ++j) for (let k = 0; k <= hi - lo; ++k)
        if (mask[(y + j) * w + x + k]) offsets.push(j * w + k);
      if (offsets.length < 6 * s * s) continue;
      parts.set(id, { seq: frame.seq, rect, stride: w, offsets: Uint32Array.from(offsets) });
      // A toolbar rule or button outline can remain while the icon vanishes.
      // Track the interior independently without dropping the outer witness.
      if (kind === 'toolbar_item') {
        const inset = Math.ceil(2.5 * s);
        const inside = offsets.filter(offset => {
          const row = Math.floor(offset / w), col = offset % w;
          return row >= inset && row <= b - a - inset && col >= inset && col <= hi - lo - inset;
        });
        if (inside.length >= 6 * s * s)
          parts.set(`${id}:inside`, { seq: frame.seq, rect, stride: w, offsets: Uint32Array.from(inside) });
      }
    }
  }
}
function displacement(original, current) {
  const counts = new Map();
  for (const r of current) {
    const a = original.find(t => t.line === r.line);
    if (!a) continue;
    const dx = r.x - a.x, dy = r.y - a.y, key = `${dx},${dy}`;
    const value = counts.get(key) ?? { dx, dy, matches: 0 };
    counts.set(key, value); value.matches++;
  }
  return [...counts.values()].sort((a, b) => b.matches - a.matches)[0] ?? null;
}
const handle = value => /^0x[0-9a-f]+$/i.test(value) && !/^0x0+$/i.test(value);
// Only the explicitly requested comparison may use a verified control before
// a filename appears. Web and all legacy measurement paths still need title.
export function verifiedPath(e, route = 'default') {
  if ((e.route ?? 'default') !== route || !e.identified || !e.profile || !e.fixture || !e.pageChecked) return false;
  if (route === 'native') return e.mode === 'observe-only' && !!e.richVerified && handle(e.richHwnd) &&
    e.tauriHwnd === e.mainHwnd && handle(e.mainHwnd) && e.richHwnd !== e.mainHwnd && e.pageOffset === 0 &&
    e.pageLength === 65533 && e.richAt >= e.bound && e.controlTextAt >= e.richAt && e.controlTextAt <= e.finish;
  if (route === 'web') return e.mode === 'observe-only' && !!e.title && !e.richVerified && !e.nativeUnlocked && !e.richAt &&
    handle(e.mainHwnd) && e.pageOffset === 0 && validPageBounds(10 * 1024 * 1024 - 3, 0, e.pageLength) &&
    e.controlTextAt >= e.bound && e.controlTextAt <= e.finish;
  return route === 'default' && !!e.title;
}
export function verifiedSample(e, f) {
  if (e.route === 'native' && f.state === 'main') {
    const r = f.richRect;
    if (f.richHwnd !== e.richHwnd || !handle(f.richHwnd) || !Array.isArray(r) || r.length !== 4 ||
        !r.every(Number.isSafeInteger) || r[2] - r[0] < 100 || r[3] - r[1] < 40 ||
        r[0] >= f.rect[2] || r[1] >= f.rect[3] || r[2] <= f.rect[0] || r[3] <= f.rect[1]) return false;
  }
  return (f.state === 'hint' || (f.state === 'main' && f.hwnd === e.mainHwnd)) &&
    f.ownerPid === e.pid && f.ownerCreated === e.creation && /^0x[0-9a-f]+$/i.test(f.hwnd) && !/^0x0+$/i.test(f.hwnd) &&
    !f.masked && !f.rejected && Boolean(f.bracketed) && f.preAt >= e.bound && f.preAt <= f.begin &&
    f.preAt <= f.present && f.present - f.preAt <= e.hz / 30 && f.present <= f.acquired && f.acquired <= f.inspected;
}
// Window state checks are independent of changed desktop images. Never
// infer missing screen pixels from a window event, or invent a present.
function analyzeWindows(e, ticks, owned, frames, fail, lack) {
  const count = { runs: ticks.length, checks: 0, absences: 0, returns: 0, rejected: 0 };
  if (!owned) return count;
  if (!ticks.length || ticks.length !== e.windowRuns) lack('window_journal_incomplete');
  let seen, absent, last = e.bound, idx = 0;
  for (const [index, t] of ticks.entries()) {
    const origin = { source: 'window', windowEvent: index, at: t.at };
    if (!(Number.isSafeInteger(t.at) && t.at >= last && Number.isSafeInteger(t.through) && t.through >= t.at &&
          Number.isSafeInteger(t.checks) && t.checks > 0 && t.ownerPid === e.pid && t.ownerCreated === e.creation)) {
      lack('window_tick_unverified', null, origin); count.rejected++; continue;
    }
    last = t.through;
    if (t.at > e.finish) continue;
    count.checks += t.checks;
    if (t.state === 'absent' && !t.reason && !handle(t.hwnd) && seen) {
      if (!absent) {
        fail(seen.state === 'hint' ? 'no_successor' : 'window_lost', null, origin);
        absent = t; count.absences++;
      }
      continue;
    }
    if (t.reason || !['main', 'hint'].includes(t.state) || !handle(t.hwnd) ||
        t.state === 'main' && t.hwnd !== e.mainHwnd || !Array.isArray(t.rect) || t.rect.length !== 4 ||
        !t.rect.every(Number.isSafeInteger) || t.rect[0] >= t.rect[2] || t.rect[1] >= t.rect[3]) {
      lack(t.state === 'occluded' ? 'window_occluded' : 'window_tick_unverified', null, { ...origin, detail: t.reason });
      count.rejected++; continue;
    }
    if (seen?.state === 'main' && t.state === 'hint') fail('hint_after_main', null, origin);
    if (absent && seen.state === t.state && seen.rect.every((v, i) => v === t.rect[i])) {
      fail('window_same_place_return', null, { ...origin, from: absent.at }); count.returns++;
    }
    if (seen?.state === t.state && seen.hwnd !== t.hwnd) lack('window_handle_changed', null, origin);
    seen = t; absent = null;
  }
  if (last < e.stableEnd) lack('window_journal_incomplete');
  for (const frame of frames) {
    if (!frame.image || frame.present < e.launch || frame.present > e.finish) continue;
    while (idx < ticks.length && ticks[idx].through < frame.present) idx++;
    const t = ticks[idx];
    if (!t || t.at > frame.present || t.state !== frame.state || t.hwnd !== frame.hwnd ||
        !Array.isArray(t.rect) || !frame.rect.every((v, i) => v === t.rect[i])) lack('no_window_tick_for_frame', frame);
  }
  return count;
}
export function analyze({ events: e, frames, windows, load, theme, target = 0, reference = null, seed = false, mode, route = 'default' }) {
  if (!['observe-only', 'exclusive-desktop'].includes(mode) || mode !== e.mode) throw new Error('Missing or inconsistent recorder mode');
  const observe = mode === 'observe-only', verifyKeys = !observe && !seed;
  const failures = [], missing = [], sampled = [], landmarks = {}, rejections = new Map();
  function add(out, reason, f, data) {
    const seq = f?.seq ?? null;
    if (!out.some(item => item.reason === reason && item.seq === seq && item.windowEvent === data?.windowEvent))
      out.push({ reason, seq, ...data });
  }
  const fail = (name, f, data) => add(failures, name, f, data);
  const lack = (name, f, data) => add(missing, name, f, data);
  const point = (name, f) => landmarks[name] ??= { seq: f.seq, present: f.present, previous: f.previous, image: f.image };
  const ms = (now, then = e.launch) => now && then ? Math.round((now - then) * 1e6 / e.hz) / 1000 : null;
  const native = route === 'native', comparison = native || route === 'web';
  if (comparison) {
    if (!observe || e.route !== route || seed || target !== 0) lack('comparison_path_unverified');
    if (e.tauriHwnd !== e.mainHwnd || !(e.tauriAt >= e.bound && e.tauriAt <= e.finish)) lack('tauri_window_unverified');
    const hierarchy = [e.tauriHwnd, e.containerHwnd, e.controllerChild, ...native ? [e.richHwnd] : []];
    if (!hierarchy.every(handle) || new Set(hierarchy).size !== hierarchy.length ||
        !(e.containerAt >= e.tauriAt && e.controllerWindowAt >= e.containerAt && e.controllerWindowAt <= e.finish) ||
        !(e.controllerPid > 0 && /^\d+$/.test(e.controllerCreated) && /^\d+$/.test(e.creation) &&
          (e.controllerPid === e.pid ? e.controllerCreated === e.creation : BigInt(e.controllerCreated) >= BigInt(e.creation))))
      lack('webview2_child_unverified');
    if (!(e.controlTextAt >= e.bound && e.controlTextAt <= e.finish && e.focusedAt >= e.bound && e.focusedAt <= e.writable))
      lack('control_evidence_incomplete');
    if (native && (!e.richVerified || !e.nativeUnlocked || !(e.controlTextAt <= e.writable))) lack('rich_edit_not_verified');
    if (!native && (e.richVerified || e.nativeUnlocked || e.richAt)) fail('web_unexpected_rich_edit');
  }
  const owned = verifiedPath(e, route) && e.pid > 0 && e.bound >= e.launch &&
    /^\d+$/.test(e.creation) && /^\d+$/.test(e.earliest) && /^\d+$/.test(e.latest) &&
    BigInt(e.earliest) > 0 && BigInt(e.creation) >= BigInt(e.earliest) && BigInt(e.creation) <= BigInt(e.latest);
  if (observe && (seed || e.navigation || e.send || e.sent || e.echo || e.undo || e.undoSent || e.restored || e.echoExact ||
      e.undoExact || e.forced || e.focusPid)) fail('observer_activity');
  if (observe && (!(e.writable >= e.launch && e.writable <= e.stableStart) || !(e.stableChecked >= e.stableEnd && e.stableChecked <= e.finish)))
    lack('editor_readiness_not_stable');
  if (e.code === 1) fail(e.reason);
  if (e.code === 2) lack(e.reason);
  if (!owned) lack('ownership_unverified');
  const windowChecks = windows ? analyzeWindows(e, windows, owned, frames, fail, lack) : undefined;
  if (!windows && e.windowRuns !== undefined) lack('window_journal_incomplete');
  if (!e.foreground) lack('natural_foreground_unavailable');
  if (verifyKeys && (!e.echoExact || !e.undoExact)) lack('editor_value_not_verified');
  if (!e.normal) lack('normal_exit_unverified');
  if (!e.hz || !e.launch || !e.first || e.first >= e.launch || !frames.length || frames[0].state !== 'baseline') lack('no_prelaunch_baseline');
  if (e.captureError || !e.finish || !e.last || e.last < (e.restored || e.navigation || e.launch)) lack('capture_incomplete');
  if (!e.displayHz) lack('display_refresh_unknown');
  let previous = null, lastImage = null, lastMeasurement = null, active = null, prior = null;
  let anchor = null, before = null, echo = null, lost = null, bodyLoss = null, chromePeak = 0;
  let finalRows = null, maxDx = 0, maxDy = 0;
  // Keep the original page for the whole-block vote. Independently register
  // every newly legible line, including ones missing on the very first frame.
  const registered = new Map((reference ?? []).map(r => [r.line, r]));
  const inkByLine = new Map(), absent = new Map(), displaced = new Map();
  const chromeRegions = new Map(), blocks = new Map(), local = new Map();
  const selected = e.insertionOffset >= 0 ? Math.floor(e.insertionOffset / 64) : target;
  let maxPresent = 0, maxAcquire = e.maxAcquireInterval ?? 0, maxWait = e.maxAcquireWait ?? 0;
  let firstHitReliable = true, lastRail = null, railLost = null;
  const sparse = [];
  for (const f of frames) {
    const prev = previous; previous = f;
    if (!e.launch || f.present < e.launch || f.present > e.finish || f.state === 'baseline') continue;
    const row = { seq: f.seq, image: f.image, present: f.present, state: f.state };
    if (f.rejected) {
      row.rejected = f.rejected;
      rejections.set(f.rejected, 1 + (rejections.get(f.rejected) ?? 0));
    }
    sampled.push(row);
    const interval = f.present - Math.max(f.previous || e.launch, e.launch);
    maxPresent = Math.max(maxPresent, interval);
    if (f.begin) maxWait = Math.max(maxWait, f.acquired - f.begin);
    // Native maxAcquireInterval includes timeouts and pointer-only calls.
    // The interval between changed images is not an AcquireNextFrame stall.
    if (e.maxAcquireInterval == null && prev?.acquired) maxAcquire = Math.max(maxAcquire, f.acquired - prev.acquired);
    if (e.displayHz > 0 && interval * e.displayHz > 1.5 * e.hz) sparse.push({ seq: f.seq, ms: ms(f.present, f.present - interval) });
    if (!prev || f.seq !== prev.seq + 1 || f.previous !== prev.present || f.present <= f.previous ||
        f.present > f.acquired || f.accumulated !== 1) {
      lack('capture_gap', f, { accumulated: f.accumulated });
      if (!landmarks.hint) firstHitReliable = false;
    }
    if (f.masked || ['unattributed', 'outside_output', 'occluded', 'protected'].includes(f.state)) {
      if (!landmarks.hint) firstHitReliable = false;
      lack(f.masked ? 'protected' : f.state, f, { detail: f.rejected || undefined }); continue;
    }
    if (!owned) continue;
    if (f.state === 'waiting' && !active) continue;
    // An absence is a timestamped HWND event only. Require an independent
    // matching check and never classify it twice as a desktop pixel failure.
    if (f.state === 'absent') {
      if (!windows?.some(t => t.state === 'absent' && t.at <= f.inspected && t.through >= f.acquired))
        lack('absence_without_window_tick', f);
      continue;
    }
    if (f.state === 'desktop' || f.state === 'unpainted') {
      if (active) {
        lost ??= { state: active, seq: f.seq, rect: prior.rect };
        fail(active === 'hint' ? 'no_successor' : 'window_lost', f);
      } else if (f.state === 'unpainted') { firstHitReliable = false; lack('unattributed_initial_paint', f); }
      continue;
    }
    if (!['hint', 'main'].includes(f.state) || !f.image) {
      if (!landmarks.hint) firstHitReliable = false;
      lack('unclassified_frame', f); continue;
    }
    if (!verifiedSample(e, f)) {
      if (!landmarks.hint) firstHitReliable = false;
      lack('pixel_owner_unverified', f); continue;
    }
    const rich = native && f.state === 'main';
    const key = rich ? `${f.image}/${f.richRect.join(',')}` : f.image;
    if (lastImage !== key) {
      lastMeasurement = measure(load(f.image), f, rich ? f.richRect : e.editor, e.rail, rich); lastImage = key;
    }
    const m = lastMeasurement, d = m.detail;
    Object.assign(row, d);
    if (d.night !== (theme === 'night')) fail('wrong_theme', f);
    if (lost) {
      if (f.state === lost.state && f.rect.every((v, i) => v === lost.rect[i])) fail('window_same_place_return', f, { from: lost.seq });
      lost = null;
    }
    if (f.state === 'hint') {
      if (active === 'main') fail('hint_after_main', f);
      if (!d.brand) {
        fail('blank_hint', f);
        if (active === 'hint') lost = { state: 'hint', seq: f.seq, rect: f.rect };
      } else point('hint', f);
      active = 'hint'; prior = f; continue;
    }
    point('main', f); prior = f; active = 'main';
    const focusFrom = observe ? e.writable : e.send;
    if (!f.foreground && focusFrom && f.present >= focusFrom) lack('foreground_lost', f);
    // A real, target-bearing Rich Edit can precede the Web toolbar. Never
    // excuse a loss once chrome has painted, a shell without the page, or a
    // toolbar that still hasn't arrived when the editor becomes writable.
    const bodyBeforeToolbar = rich && !landmarks.chrome && d.rows[0]?.line === target && (!e.writable || f.present < e.writable);
    if (!bodyBeforeToolbar && (d.chrome < 30 * m.s ** 2 || (chromePeak > 350 * m.s ** 2 && d.chrome < chromePeak * .12))) fail('chrome_lost', f);
    if (d.chrome >= 30 * m.s ** 2) point('chrome', f);
    chromePeak = Math.max(d.chrome, chromePeak);
    for (const region of ['sidebar', 'header', 'toolbar']) {
      const peak = chromeRegions.get(region);
      if (peak && d[region] < peak.count * .12) {
        peak.absent ??= f.seq;
        fail(`${region}_lost`, f, { previous: peak.count, observed: d[region] });
      } else if (d[region] >= 30 * m.s ** 2) {
        if (peak?.absent && peak.rect.every((v, i) => v === f.rect[i]))
          fail(`${region}_same_place_return`, f, { from: peak.absent });
        chromeRegions.set(region, { count: Math.max(d[region], peak?.count ?? 0), rect: f.rect });
      }
    }
    if (d.rail?.visible) {
      if (railLost && lastRail?.first === d.rail.first && lastRail?.last === d.rail.last)
        fail('rail_same_place_return', f, { from: railLost });
      if (d.rows.length || lastRail) { lastRail = d.rail; point('rail', f); }
      railLost = null;
    } else if (lastRail) {
      if (!d.rail) lack('rail_outside_crop', f);
      else { railLost ??= f.seq; fail('rail_lost', f); }
    }
    if (seed && e.navigation && f.present >= e.navigation) {
      finalRows = d.rows; // Deliberate navigation is not startup motion.
      continue;
    }
    localInk(local, m, f, fail, 'toolbar_item', m.sidebarRight, 0, m.w, 52 * m.s);
    localInk(local, m, f, fail, 'title', 0, 0, m.sidebarRight, 52 * m.s);
    localInk(local, m, f, fail, 'outline_item', 0, 52 * m.s, m.sidebarRight, m.h);
    const typing = e.send && f.present >= e.send && (!e.undo || f.present < e.undo);
    if (!d.rows.length) {
      if (anchor) {
        bodyLoss ??= f.seq; fail('body_lost', f);
      } else if (d.waiting) point('loading', f);
      else if (d.words || d.outside > 80 * m.s ** 2) lack('unrecognized_body', f);
      else fail('empty_main_shell', f);
      continue;
    }
    const first = d.rows[0].line;
    const required = reference?.[0].line ?? target;
    // Inserting the test glyph at the caret can invalidate exactly one
    // prefix. An enqueued undo has not necessarily reached DWM yet.
    const glyph = insertionBox(e, [...registered.values()], m.s);
    const editingPrefix = e.send && f.present >= e.send && !landmarks.undo && first === required + 1 &&
      glyph && delta(before, m, glyph)?.changed;
    if (first !== required && !editingPrefix) {
      fail('wrong_page', f, { expected: required, observed: first }); continue;
    }
    const motion = displacement(anchor ?? reference ?? d.rows, d.rows);
    row.motion = motion;
    if (!motion || motion.matches < 2) { lack('registration_failed', f); continue; }
    if (motion.dx || motion.dy) {
      fail('body_shift', f, motion);
      maxDx = Math.max(maxDx, Math.abs(motion.dx)); maxDy = Math.max(maxDy, Math.abs(motion.dy));
    } else if (bodyLoss) fail('body_same_place_return', f, { from: bodyLoss });
    bodyLoss = null;
    anchor ??= d.rows; finalRows = d.rows;
    const byLine = new Map(d.rows.map(r => [r.line, r]));
    row.firstLine = byLine.get(required) ?? null;
    row.insertionLine = byLine.get(selected) ?? null;
    for (const current of d.rows) {
      const origin = registered.get(current.line);
      if (!origin) {
        if (!motion.dx && !motion.dy) registered.set(current.line, current);
        continue;
      }
      const dx = current.x - origin.x, dy = current.y - origin.y;
      if (dx || dy) {
        maxDx = Math.max(maxDx, Math.abs(dx)); maxDy = Math.max(maxDy, Math.abs(dy));
        const change = { line: current.line, dx, dy, first: current.line === required, insertion: current.line === selected };
        (row.lineMotion ??= []).push(change);
        fail('line_shift', f, change);
        if (change.first) fail('first_line_shift', f, change);
        if (change.insertion) fail('insertion_line_shift', f, change);
        if (!displaced.has(current.line)) displaced.set(current.line, f.seq);
      } else if (displaced.has(current.line)) {
        fail('line_shift_return', f, { line: current.line, from: displaced.get(current.line) });
        displaced.delete(current.line);
      }
    }
    if (!motion.dx && !motion.dy) {
      for (const r of registered.values()) {
        const count = lineInk(m, r);
        const intentionalEdit = verifyKeys && e.send && f.present >= e.send && !landmarks.undo &&
          r.line === selected && glyph && delta(before, m, glyph)?.changed;
        if (!intentionalEdit) {
          const origin = r.x - m.left - 7 * r.pitch, y = r.y - m.top;
          localInk(local, m, f, fail, 'glyph', origin, y, Math.min(m.bodyRight, origin + 64 * r.pitch), y + 14 * m.s, r.line, byLine.has(r.line));
          let missingSpan = false;
          for (const part of segments(m, r)) {
            const key = r.line * 64 + part.col;
            const saved = blocks.get(key);
            if (!saved && byLine.has(r.line) && part.count >= 15 * m.s ** 2 && part.width >= 4 * m.s)
              blocks.set(key, part);
            if (!saved) continue;
            if (part.count < saved.count * .12 || part.width <= Math.ceil(1.5 * m.s)) {
              missingSpan = true;
              saved.absent ??= f.seq;
              fail('line_segment_lost', f, { line: r.line, column: part.col, prior: saved.count, observed: part.count });
            } else if (saved.absent && saved.signature === part.signature) {
              fail('line_segment_same_place_return', f, { line: r.line, column: part.col, from: saved.absent });
              delete saved.absent;
            }
          }
          if (!byLine.has(r.line) && !missingSpan) lack('line_not_decodable', f, { line: r.line });
        }
        if (!inkByLine.has(r.line) && byLine.has(r.line)) inkByLine.set(r.line, count);
        if (count < inkByLine.get(r.line) * .12) {
          if (!absent.has(r.line)) absent.set(r.line, f.seq);
          fail('line_lost', f, { line: r.line });
        } else if (absent.has(r.line) && byLine.get(r.line)?.x === r.x && byLine.get(r.line)?.y === r.y) {
          fail('line_same_place_return', f, { from: absent.get(r.line), line: r.line }); absent.delete(r.line);
        }
      }
    }
    point('text', f);
    if (!e.send || f.present < e.send) before = m;
    else if (glyph) {
      row.glyphBox = glyph;
      row.delta = delta(before, m, glyph);
      if (typing && row.delta?.changed) { point('echo', f); echo = m; }
      if (!typing && echo && row.delta?.restored && delta(echo, m, glyph)?.changed) point('undo', f);
    } else lack('insertion_not_registered', f);
  }
  for (const k of ['hint', 'main', 'text', ...verifyKeys ? ['echo', 'undo'] : []]) if (!landmarks[k]) lack('no_pixel_' + k);
  if (landmarks.hint && landmarks.main && landmarks.main.present <= landmarks.hint.present) fail('handoff_order');
  if (verifyKeys && (!e.writable || !e.send || !e.sent || !e.echo || !e.undo || !e.undoSent || !e.restored ||
    !(e.writable <= e.send && e.send <= e.sent && e.sent <= e.echo && e.echo <= e.undo && e.undo <= e.undoSent && e.undoSent <= e.restored))) lack('input_evidence_incomplete');
  if (verifyKeys && landmarks.text && landmarks.text.present >= e.send) lack('no_pre_input_page');
  if (observe && landmarks.text && e.stableStart < landmarks.text.present) lack('stable_interval_before_page');
  if (!lastRail) lack('no_pixel_rail');
  if (comparison && (!landmarks.chrome || !chromeRegions.has('toolbar'))) lack('no_pixel_toolbar');
  if (!e.stableStart || e.stableStart < (observe ? e.writable : seed ? e.navigation : e.restored) || !(e.stableFlushes >= 6) ||
      !(e.stableEnd - e.stableStart >= Math.floor(e.hz * 650 / 1000)) || e.last < e.stableEnd || e.finish < e.stableEnd)
    lack('stability_coverage_incomplete');
  if (seed && (!e.navigation || !finalRows?.length || finalRows[0].line === 0)) lack('no_pixel_history_seed');
  const time = name => landmarks[name]?.present;
  for (const point of Object.values(landmarks)) {
    point.lowerMs = point.previous ? ms(Math.max(e.launch, point.previous)) : null;
    point.upperMs = ms(point.present);
  }
  const hint = landmarks.hint;
  let hit50 = null;
  if (hint && firstHitReliable && owned && hint.previous && hint.present > hint.previous && e.hz && e.first < e.launch) {
    if ((hint.present - e.launch) * 1000 <= e.hz * 50) hit50 = true;
    else if ((hint.previous - e.launch) * 1000 > e.hz * 50) hit50 = false;
  }
  const duration = ticks => Number.isFinite(ticks) && ticks > 0 && e.hz ? Math.round(ticks * 1e6 / e.hz) / 1000 : null;
  const metrics = { hintMs: ms(time('hint')), mainMs: ms(time('main')), textMs: ms(time('text')),
    hintToTextMs: time('hint') ? ms(time('text'), time('hint')) : null,
    writableMs: ms(e.writable), sendMs: ms(e.send), sentMs: ms(e.sent), uiaEchoMs: e.echoExact ? ms(e.echo) : null,
    pixelEchoMs: ms(time('echo')), undoSendMs: ms(e.undo), uiaUndoMs: e.undoExact ? ms(e.restored) : null,
    pixelUndoMs: ms(time('undo')), closeMs: ms(e.close), exitedMs: ms(e.exited),
    inputMs: ms(e.send), echoMs: ms(time('echo')), keyToEchoMs: ms(time('echo'), e.send),
    undoMs: ms(time('undo'), e.undo), uiEchoMs: e.echoExact ? ms(e.echo, e.send) : null, uiUndoMs: e.undoExact ? ms(e.restored, e.undo) : null,
    maxPresentGapMs: duration(maxPresent), maxAcquireIntervalMs: duration(maxAcquire), maxAcquireWaitMs: duration(maxWait),
    stableStartMs: ms(e.stableStart), stableEndMs: ms(e.stableEnd), stableWindowMs: ms(e.stableEnd, e.stableStart),
    stableCheckedMs: ms(e.stableChecked), captureWindowMs: ms(e.finish), maxDx, maxDy, hit50 };
  if (comparison) {
    const first = [time('hint'), time('main')].filter(Number.isFinite).sort((a, b) => a - b)[0];
    Object.assign(metrics, { firstWindowMs: ms(first), firstWindowToTextMs: first ? ms(time('text'), first) : null,
      tauriHwndMs: ms(e.tauriAt), mainShownHwndMs: ms(e.firstMainWindow), captionMs: ms(e.titleAt),
      wryContainerMs: ms(e.containerAt), webview2ChildMs: ms(e.controllerWindowAt),
      richEditMs: ms(e.richAt), richReadOnlyMs: ms(e.readOnlyAt), naturalFocusMs: ms(e.focusedAt),
      richTextReadbackMs: native && owned ? ms(e.controlTextAt) : null,
      uiaTextReadbackMs: !native && owned ? ms(e.controlTextAt) : null,
      textToWritableMs: time('text') ? ms(e.writable, time('text')) : null });
  }
  const coverage = { physicalRefresh: 'uncertain', source: 'DXGI changed images', sparse, windowChecks,
    postHandoffMs: ms(e.stableEnd, e.stableStart), flushes: e.stableFlushes, inspectMaxMs: duration(e.maxInspect),
    reused: frames.filter(f => f.metadataReuse).length, registeredLines: registered.size,
    captureGaps: missing.filter(m => m.reason === 'capture_gap').length, rejectedFrames: Object.fromEntries(rejections),
    tailWithoutPresentMs: sampled.length ? ms(e.finish, sampled.at(-1).present) : null };
  const keyboard = verifyKeys ? { attempted: Boolean(e.send), echoVerified: Boolean(e.echoExact && landmarks.echo),
    undoVerified: Boolean(e.undoExact && landmarks.undo) } : { attempted: false, status: 'not-run', reason: observe ? mode : 'history-navigation' };
  return { mode, keyboard, failures, missing, sampled, landmarks, metrics, coverage, finalRows, valid: !failures.length && !missing.length };
}
