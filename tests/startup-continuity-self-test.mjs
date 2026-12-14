import assert from 'node:assert/strict';
import { analyze, bitmap, fixture, lines, middle, marker, runs, validPageBounds } from './startup-continuity-pixels.mjs';

// Render actual BGRA samples rather than presenting preclassified states to
// the analyzer. Only the window identity, geometry and DXGI metadata are given.
export function draw(name, night, initial, insertionLine = 0) {
  const hint = name.startsWith('hint');
  const width = hint ? 430 : 820, height = hint ? 240 : 470;
  const image = Buffer.alloc(54 + width * height * 4);
  image.write('BM'); image.writeUInt32LE(54, 10); image.writeInt32LE(width, 18);
  image.writeInt32LE(-height, 22); image.writeUInt16LE(32, 28);
  image.fill(night ? 36 : 252, 54);
  const rect = (x, y, w, h) => {
    for (let j = y; j < y + h; j++) image.fill(night ? 229 : 43, 54 + (j * width + x) * 4, 54 + (j * width + x + w) * 4);
  };
  if (hint) {
    if (name !== 'hintBlank') {
      rect(135, 58, 159, 18); rect(173, 133, 90, 12);
      rect(name === 'hintMoving' ? 212 : 201, 105, 10, 4);
    }
  } else if (name !== 'solid') {
    if (name !== 'chromeOff' && name !== 'nativeEarly') {
      if (name !== 'titleOff') rect(12, 10, 94, 9);
      if (name === 'toolbarPartial') rect(427, 17, 50, 10);
      else if (name === 'sharedLine' || name === 'lineOnly') {
        rect(227, 17, 250, 2);
        if (name === 'sharedLine') rect(320, 19, 20, 9);
      } else if (name === 'boxed' || name === 'borderOnly') {
        rect(227, 17, 250, 10);
        rect(508, 10, 28, 2); rect(508, 36, 28, 2);
        rect(508, 12, 2, 24); rect(534, 12, 2, 24);
        if (name === 'boxed') rect(515, 17, 14, 14);
      } else if (name === 'buttons' || name === 'buttonOff') {
        for (let i = 0; i < 5; ++i) if (i !== 2 || name !== 'buttonOff') rect(227 + 50 * i, 17, 40, 10);
      } else if (name !== 'toolbarOff') rect(227, 17, 250, 10);
      if (name !== 'sidebarOff') for (let i = 0; i < 6; ++i) {
        if (name !== 'itemOff' || i !== 3) rect(14, 75 + 28 * i, 86 - 4 * i, 9);
      }
    }
    if (name === 'loading' || name === 'spin') {
      rect(437, 267, 73, 9); rect(420, name === 'spin' ? 265 : 272, 9, 3);
    } else if (name !== 'empty') {
      const x = name === 'moveX' ? 153 : 152;
      const start = name === 'wrong' ? 12000 : name === 'first' ? 0 : initial;
      if (name !== 'railOff' && name !== 'nativeEarly') rect(806, 85, 10, 30);
      for (let i = 0; i < 12; i++) {
        if (name === 'lineOff' && i === 6) continue;
        let pos = x;
        if ((name === 'firstX' && i === 0) || (name === 'lineX' && i === 6)) ++pos;
        const y = name === 'moveY' || (name === 'firstY' && i === 0) || (name === 'lineY' && i === 6) ? 96 : 95;
        const parts = [...runs(i + start), 8, 6];
        for (const [index, length] of parts.entries()) {
          if (i === 6 && ((name === 'suffixOff' && index >= parts.length - 1) || (name === 'halfOff' && index >= 3))) break;
          if (i === 6 && name === 'unreadable' && index === 0) rect(pos + 33, y + i * 25, 19, 8);
          for (let k = 0; k < length; k++) {
            if (i === 6 && ['glyphOff', 'editGlyph'].includes(name) && index === parts.length - 1 && k === 2) { pos += 8; continue; }
            rect(pos, y + i * 25, 2, 10); rect(pos + 4, y + i * 25, 2, 10);
            rect(pos, y + i * 25, 6, 2); pos += 8;
          }
          pos += 24;
        }
      }
      if (name === 'caret' || name === 'caretOnly') rect(149, 89, 1, 22);
      if (name === 'echo' || name === 'editGlyph') rect(184, 95 + insertionLine * 25, 7, 10);
      if (name === 'inLineCaret') rect(186, 95 + 6 * 25, 2, 18);
      if (name === 'caretOnly') rect(660, 267, 9, 4); // unrelated animation
    }
  }
  return bitmap(image);
}
function simulate(states, { theme = 'paper', gap, noOwner, target = 0, noEcho, insertionLine = 0,
  firstPresent = 110, postUndo = [], noStable = false, observe = false, override = {}, foreign = -1, editGlyph = false,
  badWitness = null, greenOnly = false, route = 'default', windows } = {}) {
  const frames = [{ seq: 1, state: 'baseline', present: 90, acquired: 91 }];
  const images = new Map();
  const mode = observe ? 'observe-only' : 'exclusive-desktop';
  const names = [...states, observe ? 'caret' : noEcho ? 'caretOnly' : editGlyph ? 'editGlyph' : 'echo', 'body', ...postUndo];
  for (const [i, name] of names.entries()) {
    const seq = i + 2, present = firstPresent + i * 10;
    const hint = name.startsWith('hint');
    const special = ['desktop', 'occluded', 'protected', 'unattributed', 'unpainted'].includes(name);
    const night = (theme === 'night') !== (name === 'badTheme');
    if (!special) {
      const image = draw(name, night, target, insertionLine);
      if (greenOnly) {
        image.green = Buffer.alloc(image.width * image.height);
        for (let n = 0; n < image.green.length; n++) image.green[n] = image.pixels[4 * n + 1];
        delete image.pixels;
      }
      images.set(seq, image);
    }
    frames.push({ seq, present, begin: present - 3, acquired: present + 1, previous: frames.at(-1).present, foreground: 1,
      preAt: present - 4, inspected: present + 2, bracketed: !special,
      ownerPid: foreign === i ? 78 : 77, ownerCreated: '200', hwnd: hint ? '0x1' : '0x2',
      state: special ? name : hint ? 'hint' : 'main', dpi: 96, image: special ? 0 : seq,
      rect: hint ? [195, 115, 625, 355] : [0, 0, 820, 470], paper: night ? 0 : 900, night: night ? 900 : 0,
      ...route === 'native' && !hint ? { richHwnd: '0x3', richRect: [140, 82, 794, 445] } : {},
      accumulated: gap === i ? 2 : 1, ...i === 4 ? badWitness : {} });
  }
  const send = frames[states.length + 1].present - 4, undo = frames[states.length + 2].present - 4;
  const events = { hz: 1000, launch: 100, first: 91, last: undo + 660, finish: undo + 662, displayHz: 100, code: 0,
    identified: 1, fixture: 1, profile: !noOwner, title: 1, normal: true, editor: [140, 82, 794, 445],
    rail: [804, 82, 820, 445], stableStart: undo + 6, stableEnd: noStable ? undo + 20 : undo + 656, stableFlushes: 65,
    mode, pid: 77, mainHwnd: '0x2', bound: 102, earliest: '190', creation: '200', latest: '205',
    pageChecked: true, stableChecked: undo + 657, foreground: 1, writable: send - 1,
    route, ...route === 'native' ? { title: 0, tauriHwnd: '0x2', tauriAt: 104, containerAt: 125, controllerWindowAt: 133,
      containerHwnd: '0x4', controllerChild: '0x5', controllerPid: 78, controllerCreated: '210',
      richHwnd: '0x3', richAt: 116, controlTextAt: 119, focusedAt: 119, nativeUnlocked: 1, richVerified: 1,
      pageLength: 65533, pageOffset: 0 } : {},
    ...observe ? {} : { echoExact: 1, undoExact: 1, insertionOffset: (target + insertionLine) * 64,
      send, sent: send + 1, echo: send + 5, undo, undoSent: undo + 1, restored: undo + 5 }, ...override };
  if (windows) events.windowRuns = windows.length;
  return analyze({ events, frames, windows, load: n => images.get(n), theme, target, mode, route });
}
export function selfTest(checks = []) {
  const native = { observe: true, route: 'native', greenOnly: true };
  const early = ['hint', 'nativeEarly', 'nativeEarly', 'body', 'body'];
  const initial = simulate(early, native);
  assert.ok(initial.valid, JSON.stringify([initial.failures, initial.missing]));
  assert.equal(initial.metrics.textMs, 20); assert.equal(initial.metrics.captionMs, null);
  assert.equal(initial.metrics.webview2ChildMs, 33); assert.equal(initial.metrics.richTextReadbackMs, 19);
  checks.push('verified native page before Web toolbar and caption, without waiting for controller');
  for (const [state, reason] of [['chromeOff', 'chrome_lost'], ['solid', 'body_lost'], ['wrong', 'wrong_page'],
    ['glyphOff', 'glyph_lost'], ['moveX', 'body_shift'], ['sidebarOff', 'sidebar_lost']]) {
    const bad = simulate([...early, state, 'body'], native);
    assert.ok(!bad.valid && bad.failures.some(f => f.reason === reason), state);
  }
  checks.push('native toolbar, sidebar, glyph and body loss, page mismatch and displacement remain failures');
  for (const change of [{ override: { title: 1, richVerified: 0 } }, { override: { nativeUnlocked: 0 } },
    { override: { pageLength: 65532 } }, { override: { controllerWindowAt: 0 } },
    { override: { controllerChild: '0x3' } }, { override: { controllerCreated: '199' } }, { override: { controllerPid: 0 } },
    { override: { route: 'web', richVerified: 0, title: 1, code: 1, reason: 'native_fell_back_to_web' } },
    { badWitness: { richHwnd: '0x7' } }, { badWitness: { richRect: [830, 0, 1000, 100] } }, { gap: 1 }]) {
    const bad = simulate(early, { ...native, ...change });
    assert.equal(bad.valid, false, JSON.stringify(change));
    if (change.override?.route === 'web') assert.ok(!bad.landmarks.text && bad.failures.some(f => f.reason === 'native_fell_back_to_web'));
  }
  checks.push('native fallback, unverifiable controller, wrong Rich Edit, partial page, read-only and missing frames rejected');
  const delayed = simulate(['hint', 'loading', 'spin', 'body'], native);
  assert.equal(delayed.metrics.textMs, 40);
  const shell = simulate(['hint', 'empty', 'body'], native);
  assert.ok(shell.failures.some(f => f.reason === 'empty_main_shell') && shell.metrics.textMs === 30);
  checks.push('neither loading animation nor shell counts as native text');
  const tick = (state, at, through, reason = '') => ({ state, at, through, checks: 2, reason,
    ownerPid: 77, ownerCreated: '200', hwnd: state === 'hint' ? '0x1' : state === 'main' ? '0x2' : '0x0',
    rect: state === 'hint' ? [195, 115, 625, 355] : state === 'main' ? [0, 0, 820, 470] : [0, 0, 0, 0] });
  const hint = tick('hint', 106, 112), main = tick('main', 116, 122), back = tick('main', 129, 850);
  const tickOnly = windows => simulate(['hint', 'body', 'body'], { observe: true, windows });
  const handoff = tickOnly([hint, tick('main', 116, 850)]);
  assert.ok(handoff.valid, JSON.stringify([handoff.missing, handoff.failures]));
  assert.equal(handoff.coverage.windowChecks.runs, 2);
  const lost = tickOnly([hint, main, tick('absent', 123, 128), back]);
  assert.equal(lost.sampled.length, handoff.sampled.length); assert.equal(lost.metrics.textMs, handoff.metrics.textMs);
  for (const why of ['window_lost', 'window_same_place_return'])
    assert.ok(lost.failures.some(x => x.reason === why && x.source === 'window' && x.seq === null));
  const lostHint = tickOnly([hint, tick('absent', 113, 114), tick('hint', 115, 115), tick('main', 116, 850)]);
  assert.ok(lostHint.failures.some(f => f.reason === 'no_successor'));
  assert.equal(lostHint.coverage.windowChecks.returns, 1);
  for (const gap of [tick('occluded', 123, 128, 'overlay'), tick('unattributed', 123, 128, 'previous_window_unverified'),
    { ...tick('absent', 123, 128), ownerCreated: '201' }, { ...tick('absent', 123, 128), ownerPid: 78 }]) {
    const bad = tickOnly([hint, main, gap, back]);
    assert.equal(bad.valid, false); assert.equal(bad.failures.length, 0); assert.ok(bad.missing.length);
  }
  assert.ok(tickOnly([]).missing.some(m => m.reason === 'window_journal_incomplete'));
  checks.push('idle QPC ticks detect hint and main loss/return without fabricated presents, valid handoff, unknown PID or obscuration inconclusive');
  for (const theme of ['paper', 'night']) {
    for (const [full, partial, counts] of [
      ['body', 'toolbarPartial', [2500, 500, 2500]], ['buttons', 'buttonOff', [2000, 1600, 2000]],
      ['sharedLine', 'lineOnly', [680, 500, 680]], ['boxed', 'borderOnly', [2904, 2708, 2904]],
    ]) {
      const result = simulate(['hint', full, partial, full], { theme, observe: true, greenOnly: true });
      assert.deepEqual(result.sampled.slice(1, 4).map(f => f.toolbar), counts);
      assert.ok(result.failures.some(f => f.reason === 'toolbar_item_lost' && f.seq === 4));
      assert.ok(result.failures.some(f => f.reason === 'toolbar_item_same_place_return' && f.seq === 5 && f.from === 4));
      assert.ok(!result.failures.some(f => f.reason === 'toolbar_lost'));
    }
    checks.push(`${theme} toolbar 2500/500/2500 and one separate button loss and return`);
    checks.push(`${theme} icon lost and returned with shared line or button border retained`);
  }
  const good = ['hint', 'hintMoving', 'loading', 'spin', 'body', 'caret', 'body'];
  for (const theme of ['paper', 'night']) {
    const actual = simulate(good, { theme });
    assert.equal(actual.valid, true, JSON.stringify([actual.failures, actual.missing]));
    assert.equal(actual.metrics.hintMs, 10); assert.equal(actual.metrics.hintToTextMs, 40);
    assert.equal(actual.metrics.textMs, 50); assert.equal(actual.metrics.keyToEchoMs, 4);
    assert.equal(actual.metrics.undoMs, 4); assert.equal(actual.metrics.hit50, true);
    assert.deepEqual(actual.finalRows.map(r => r.line), Array.from({ length: 12 }, (_, i) => i));
    checks.push(`${theme}: handoff, loading, animation, caret, echo and undo`);
  }
  for (const theme of ['paper', 'night']) {
    for (const target of [0, middle + 1, lines - 64]) {
      const observed = simulate(good, { observe: true, theme, target });
      assert.equal(observed.valid, true, JSON.stringify([observed.failures, observed.missing]));
      assert.deepEqual(observed.keyboard, { attempted: false, status: 'not-run', reason: 'observe-only' });
      assert.equal(observed.metrics.echoMs, null); assert.equal(observed.metrics.undoMs, null);
      assert.equal(observed.metrics.stableWindowMs, 650); assert.equal(observed.finalRows[0].line, target);
    }
    checks.push(`${theme} observer cold and history, idle caret, no key or navigation`);
  }
  for (const theme of ['paper', 'night']) {
    for (const [state, kind] of [['itemOff', 'outline_item'], ['titleOff', 'title'], ['glyphOff', 'glyph']]) {
      const result = simulate(['hint', 'body', state, 'body'], { observe: true, theme });
      const lost = result.failures.find(f => f.reason === `${kind}_lost`);
      const returned = result.failures.find(f => f.reason === `${kind}_same_place_return`);
      assert.equal(result.valid, false, state); assert.deepEqual(result.missing, []);
      assert.equal(lost?.registered, 3); assert.equal(lost?.seq, 4);
      assert.equal(returned?.seq, 5); assert.equal(returned.from, 4);
      assert.deepEqual(returned.rect, lost.rect);
      if (state === 'glyphOff') assert.equal(lost.line, 6);
      checks.push(`${theme} single ${kind} lost for one frame and restored in place`);
    }
  }
  for (const theme of ['paper', 'night']) {
    const observer = simulate(good, { observe: true, theme, greenOnly: true });
    assert.equal(observer.valid, true, JSON.stringify([observer.failures, observer.missing]));
    assert.equal(observer.sampled.at(-1).fingerprintFormat, 'green8');
    const blink = simulate(['hint', 'body', 'glyphOff', 'body'], { observe: true, theme, greenOnly: true });
    assert.ok(blink.failures.some(f => f.reason === 'glyph_same_place_return' && f.line === 6));
  }
  checks.push('memory-only green channel preserves handoff, rail, decoded rows and single glyph loss');
  for (const badWitness of [{ preAt: 151 }, { preAt: 110 }, { inspected: 149 }, { bracketed: false },
    { rejected: 'overlay_bounds_unavailable' }, { rejected: 'overlay' }, { hwnd: '0x3' }, { ownerCreated: '201' }]) {
    const result = simulate(good, { observe: true, badWitness });
    assert.equal(result.valid, false);
    assert.ok(result.missing.some(m => m.reason === 'pixel_owner_unverified' && m.seq === 6));
    assert.equal(result.sampled.find(r => r.seq === 6).sha256, undefined);
  }
  checks.push('reject bounds errors, disappearing overlay, stale or missing pre/post witness, HWND and creation mismatch');
  const midCaret = simulate(['hint', 'body', 'inLineCaret', 'body'], { observe: true });
  assert.equal(midCaret.valid, true, JSON.stringify([midCaret.failures, midCaret.missing]));
  const edit = simulate(good, { insertionLine: 6, editGlyph: true });
  assert.ok(edit.valid && edit.keyboard.echoVerified && edit.keyboard.undoVerified);
  const otherLine = simulate(good, { insertionLine: 0, editGlyph: true });
  assert.ok(otherLine.failures.some(f => f.reason === 'glyph_lost' && f.line === 6));
  checks.push('inline caret and verified edit allowed, edit on another line cannot hide lost glyph');
  for (const override of [{ send: 1 }, { navigation: 1 }, { forced: 1 }]) {
    assert.ok(simulate(good, { observe: true, override }).failures.some(f => f.reason === 'observer_activity'));
  }
  assert.throws(() => simulate(good, { observe: true, override: { mode: undefined } }), /recorder mode/);
  assert.throws(() => simulate(good, { observe: true, override: { mode: 'exclusive-desktop' } }), /recorder mode/);
  checks.push('observer rejects keyboard, navigation, forced termination and mode mismatch');
  for (const target of [middle + 1, lines - 12]) {
    const actual = simulate(['hint', 'history', 'body'], { target });
    assert.equal(actual.valid, true, JSON.stringify([actual.failures, actual.missing]));
    assert.equal(actual.finalRows[0].line, target); checks.push(`correct history page ${target}`);
  }
  for (const [name, states, reasons, options] of [
    ['one hint frame missing', ['hint', 'desktop', 'hint', 'body'], ['no_successor', 'window_same_place_return']],
    ['one blank hint', ['hint', 'hintBlank', 'hint', 'body'], ['blank_hint', 'window_same_place_return']],
    ['desktop at handoff', ['hint', 'desktop', 'body'], ['no_successor']],
    ['exposed desktop', ['hint', 'body', 'desktop', 'body'], ['window_lost', 'window_same_place_return']],
    ['background at same HWND', ['hint', 'body', 'unpainted', 'body'], ['window_lost', 'window_same_place_return']],
    ['solid main', ['hint', 'body', 'solid', 'body'], ['chrome_lost', 'body_lost', 'body_same_place_return']],
    ['one frame of missing UI', ['hint', 'body', 'chromeOff', 'body'], ['chrome_lost']],
    ['one frame of missing text', ['hint', 'body', 'empty', 'body'], ['body_lost', 'body_same_place_return']],
    ['spinner over vanished text', ['hint', 'body', 'spin', 'body'], ['body_lost', 'body_same_place_return']],
    ['empty shell', ['hint', 'empty', 'body'], ['empty_main_shell']],
    ['wrong page, same layout', ['hint', 'wrong', 'body'], ['wrong_page']],
    ['history briefly shows first page', ['hint', 'first', 'history'], ['wrong_page'], { target: middle + 1 }],
    ['one missing line', ['hint', 'body', 'lineOff', 'body'], ['line_lost', 'line_same_place_return']],
    ['sidebar alone, toolbar remains', ['hint', 'body', 'sidebarOff', 'body'], ['sidebar_lost', 'sidebar_same_place_return'], { observe: true }],
    ['toolbar alone, sidebar remains', ['hint', 'body', 'toolbarOff', 'body'], ['toolbar_lost', 'toolbar_same_place_return'], { observe: true }],
    ['late sidebar loss after readiness', ['hint', 'sidebarOff', 'body'], ['sidebar_lost', 'sidebar_same_place_return'], { observe: true, postUndo: ['sidebarOff', 'body'] }],
    ['line suffix alone, code still visible', ['hint', 'body', 'suffixOff', 'body'], ['line_segment_lost', 'line_segment_same_place_return'], { observe: true }],
    ['half-line loss with unreadable code', ['hint', 'body', 'halfOff', 'body'], ['line_segment_lost', 'line_segment_same_place_return'], { observe: true, theme: 'night' }],
    ['whole line loss in observer', ['hint', 'body', 'lineOff', 'body'], ['line_lost', 'line_same_place_return'], { observe: true }],
    ['observer wrong page', ['hint', 'wrong', 'body'], ['wrong_page'], { observe: true }],
    ['late line disappears and returns', ['hint', 'lineOff', 'body', 'lineOff', 'body'], ['line_lost', 'line_same_place_return']],
    ['first line shifts horizontally and returns', ['hint', 'body', 'firstX', 'body'], ['first_line_shift', 'line_shift_return']],
    ['first line shifts vertically and returns', ['hint', 'body', 'firstY', 'body'], ['first_line_shift', 'line_shift_return']],
    ['insertion line moves independently', ['hint', 'body', 'lineY', 'body'], ['insertion_line_shift', 'line_shift_return'], { insertionLine: 6 }],
    ['insertion line horizontal movement', ['hint', 'body', 'lineX', 'body'], ['insertion_line_shift', 'line_shift_return'], { insertionLine: 6 }],
    ['late line shifts and returns', ['hint', 'lineOff', 'body', 'lineX', 'body'], ['line_shift', 'line_shift_return']],
    ['right rail disappears', ['hint', 'body', 'railOff', 'body'], ['rail_lost', 'rail_same_place_return']],
    ['post-undo loss', ['hint', 'body'], ['body_lost', 'body_same_place_return'], { postUndo: ['empty', 'body'] }],
    ['one physical pixel X', ['hint', 'body', 'moveX', 'body'], ['body_shift']],
    ['one physical pixel Y', ['hint', 'body', 'moveY', 'body'], ['body_shift']],
    ['theme reversal', ['hint', 'badTheme', 'body'], ['wrong_theme']],
  ]) {
    const result = simulate(states, options);
    assert.equal(result.valid, false, name);
    for (const reason of reasons) assert.ok(result.failures.some(f => f.reason === reason), `${name}: ${reason}`);
    if (options?.insertionLine) {
      assert.equal(result.missing.length, 0, JSON.stringify(result.missing));
      assert.equal(result.sampled[2].insertionLine.line, options.insertionLine);
      assert.equal(result.sampled[2].firstLine.line, 0);
      assert.equal(result.failures.some(f => f.reason === 'first_line_shift'), false);
    }
    checks.push(name);
  }
  for (const [name, states, options] of [
    ['capture_gap', good, { gap: 2 }], ['occluded', ['hint', 'occluded', 'body']],
    ['unattributed', ['hint', 'unattributed', 'body']], ['ownership_unverified', good, { noOwner: true }],
    ['no_pixel_echo', good, { noEcho: true }],
    ['stability_coverage_incomplete', good, { noStable: true }],
    ['line_not_decodable', ['hint', 'body', 'unreadable', 'body'], { observe: true }],
    ['editor_readiness_not_stable', good, { observe: true, override: { writable: 0 } }],
    ['capture_gap', good, { observe: true, gap: 3 }],
    ['ownership_unverified', good, { observe: true, override: { pageChecked: false } }],
    ['ownership_unverified', good, { observe: true, override: { creation: '189' } }],
    ['pixel_owner_unverified', good, { observe: true, foreign: 4 }],
    ['no_pixel_echo', good, { noEcho: true, override: { send: 0 } }],
  ]) {
    const result = simulate(states, options);
    assert.equal(result.valid, false); assert.equal(result.failures.length, 0, name);
    assert.ok(result.missing.some(m => m.reason === name), name); checks.push(name);
  }
  const reliable = simulate(good);
  assert.equal(reliable.metrics.writableMs, reliable.metrics.sendMs - 1);
  assert.equal(reliable.metrics.uiaEchoMs, reliable.metrics.pixelEchoMs + 1);
  assert.equal(reliable.metrics.maxAcquireWaitMs, 4);
  assert.equal(reliable.metrics.maxPresentGapMs, 10);
  assert.equal(reliable.coverage.physicalRefresh, 'uncertain');
  assert.equal(simulate(good, { firstPresent: 150 }).metrics.hit50, true);
  assert.equal(simulate(['desktop', ...good], { firstPresent: 145 }).metrics.hit50, null);
  assert.equal(simulate(['desktop', ...good], { firstPresent: 151 }).metrics.hit50, false);
  assert.equal(simulate(good, { gap: 0 }).metrics.hit50, null);
  checks.push('50 ms intervals, coverage, writable, send, UIA and pixel echo');
  const file = fixture('large');
  const start = file.lastIndexOf(10, (lines - 24) * 64 - 8193) + 1;
  assert.equal(file.length - start, 9728);
  assert.equal(validPageBounds(file.length, start, 9728), true);
  for (const [offset, length] of [[start, 9727], [start, 9729], [-1, 60000], [file.length, 0], [0, 59999]])
    assert.equal(validPageBounds(file.length, offset, length), false);
  checks.push('9728-character tail, one short, one long, invalid offsets and incomplete full page');
  assert.equal(file.length, 10 * 1024 * 1024);
  assert.ok(file.subarray(middle * 64, middle * 64 + 64).includes('INKSTONE MIDDLE'));
  assert.ok(file.subarray(-64).includes(marker(lines - 1))); assert.equal(file.includes('Q'), false);
  assert.equal(fixture('small').length, 16384); assert.ok(fixture('md').includes('```'));
  checks.push('isolated TXT/MD fixtures and exact 10 MiB history markers');
  console.log(JSON.stringify({ mode: 'synthetic-only', checks, passed: checks.length }));
}
