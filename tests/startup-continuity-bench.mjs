// node tests/startup-continuity-bench.mjs --self-test
// node tests/startup-continuity-bench.mjs --observe-only --baseline old.exe --candidate new.exe --output NEW_DIR --pairs 20
// --exclusive-desktop instead explicitly declares an isolated desktop for typing.
// Exit 1 = observed failure, 2 = incomplete evidence. This is an EXE Shell
// launch, not Explorer double-click, a file association, or a cold OS cache.
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import os from 'node:os';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { deflateSync, crc32 } from 'node:zlib';
import { analyze, bitmap, fixture, middle, marker, validPageBounds, lines, verifiedSample, verifiedPath } from './startup-continuity-pixels.mjs';
import { draw, selfTest } from './startup-continuity-self-test.mjs';

const tests = path.dirname(fileURLToPath(import.meta.url));
const source = path.resolve(tests, '../src-tauri/tests/startup-continuity-round.cpp');
const sha = data => createHash('sha256').update(data).digest('hex');
const read = file => fs.readFileSync(file);
const json = file => JSON.parse(read(file).toString('utf8'));
const put = (file, obj) => fs.writeFileSync(file, JSON.stringify(obj, null, 2) + '\n', { flag: 'wx' });
const MiB = 1024 * 1024;
function ensure(ok, why) { if (!ok) throw new Error(why); }
function directory(parent, name) {
  const dir = path.join(parent, name); fs.mkdirSync(dir); return fs.realpathSync.native(dir);
}
function existing(file) {
  const resolved = fs.realpathSync.native(file);
  ensure(/^[a-z]:\\/i.test(resolved) && fs.lstatSync(resolved).isFile() && /\.exe$/i.test(resolved), 'Expected a local EXE');
  return { path: resolved, sha256: sha(read(resolved)) };
}
function tool(program, args, options) {
  const r = spawnSync(program, args, { windowsHide: true, maxBuffer: 8 * MiB, encoding: 'utf8', timeout: 120000, ...options });
  if (r.error) throw r.error;
  ensure(r.status === 0, `${path.basename(program)} exit ${r.status}: ${(r.stderr || r.stdout).slice(-3000)}`);
  return r.stdout;
}
let toolchain;
function discoverCompiler() {
  // Use the same VS discovery as scripts/build-startup-diagnostic.mjs. Run
  // cl directly. Neither an EXE path nor an output path enters cmd syntax.
  const finder = path.join(process.env['ProgramFiles(x86)'], 'Microsoft Visual Studio/Installer/vswhere.exe');
  const vs = tool(finder, ['-latest', '-products', '*', '-requires', 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64', '-property', 'installationPath', '-utf8']).trim();
  ensure(vs && !/["%\r\n]/.test(vs), 'Visual Studio x64 Build Tools unavailable');
  const vc = path.join(vs, 'VC/Auxiliary/Build/vcvars64.bat');
  const vars = tool(path.join(process.env.SystemRoot, 'System32/cmd.exe'), ['/d', '/u', '/s', '/c', `"call "${vc}" >nul && set"`],
    { windowsVerbatimArguments: true, encoding: 'utf16le' });
  const env = Object.fromEntries(vars.split(/\r?\n/).filter(x => x.indexOf('=') > 0).map(x => {
    const index = x.indexOf('='); return [x.slice(0, index).toUpperCase(), x.slice(index + 1)];
  }));
  ensure(env.VSCMD_ARG_TGT_ARCH === 'x64' && env.WINDOWSSDKDIR && env.VCTOOLSINSTALLDIR, 'MSVC x64 and Windows SDK required');
  for (const key of ['CL', '_CL_', 'LINK', '_LINK_']) delete env[key];
  return { compiler: path.join(env.VCTOOLSINSTALLDIR, 'bin/Hostx64/x64/cl.exe'), env };
}
function build(dir, mode, transportCheck = false) {
  ensure(['observe-only', 'exclusive-desktop'].includes(mode), 'Recorder requires an explicit mode');
  ensure(!transportCheck || mode === 'observe-only', 'Transport test is observer-only');
  const { compiler, env } = toolchain ??= discoverCompiler();
  const args = ['/nologo', '/std:c++17', '/utf-8', '/EHsc', '/W4', '/O2', '/DUNICODE', '/D_UNICODE',
    mode === 'observe-only' ? '/DCONTINUITY_OBSERVE_ONLY' : '/DCONTINUITY_EXCLUSIVE_DESKTOP',
    ...(transportCheck ? ['/DCONTINUITY_PIPE_TEST'] : []),
    '/Fecontinuity.exe', '/Focontinuity.obj', source, '/link', '/INCREMENTAL:NO'];
  // Persist the exact build invocation and both streams even when the
  // compiler/linker fails. Do not dump the vcvars environment.
  put(path.join(dir, 'command.json'), { compiler, args, cwd: dir });
  const compiled = spawnSync(compiler, args, { env, cwd: dir, windowsHide: true, encoding: 'utf8', timeout: 120000, maxBuffer: 8 * MiB });
  const log = compiled.stdout || '', stderr = compiled.stderr || '';
  put(path.join(dir, 'build.json'), { status: compiled.status, error: compiled.error?.message, stdout: log, stderr });
  if (compiled.error) throw compiled.error;
  ensure(compiled.status === 0, `Recorder build failed (${compiled.status}): ${(stderr || log).slice(-3000)}`);
  const binary = existing(path.join(dir, 'continuity.exe'));
  const imports = tool(path.join(path.dirname(compiler), 'dumpbin.exe'), ['/nologo', '/imports', binary.path], { env, cwd: dir });
  const prohibited = imports.match(/\b(?:SendInput|keybd_event|mouse_event|GetAsyncKeyState|SetForegroundWindow|SetFocus|AttachThreadInput|SetActiveWindow|SetCursorPos|OpenClipboard)\b/gi) ?? [];
  if (transportCheck) {
    ensure(/\bWriteFile\b/.test(imports) && !/\b(?:ShellExecuteExW|D3D11CreateDevice|WindowFromPoint)\b/.test(imports),
      'Synthetic transport helper must not launch, capture or inspect a desktop');
  } else ensure(/\bShellExecuteExW\b/.test(imports), 'Cannot verify recorder imports');
  if (mode === 'observe-only') ensure(!prohibited.length, `Unexpected observer input APIs: ${prohibited.join(', ')}`);
  else ensure(prohibited.includes('SendInput'), 'Input runner built without keyboard verification');
  return { ...binary, mode, inputImports: prohibited, compiler, args, log, sources: Object.fromEntries([source, path.join(path.dirname(source), 'startup-desktop-capture.cpp'),
    fileURLToPath(import.meta.url), path.join(tests, 'startup-continuity-pixels.mjs'), path.join(tests, 'startup-continuity-self-test.mjs')]
    .map(f => [path.basename(f), sha(read(f))])) };
}
function png({ width, height, pixels }) {
  const u32 = n => { const a = Buffer.alloc(4); a.writeUInt32BE(n); return a; };
  const chunk = (type, data) => {
    const content = Buffer.concat([Buffer.from(type), data]);
    return Buffer.concat([u32(data.length), content, u32(crc32(content))]);
  };
  const header = Buffer.concat([u32(width), u32(height), Buffer.from([8, 2, 0, 0, 0])]);
  const rows = Buffer.alloc((3 * width + 1) * height);
  for (let y = 0, src = 0, dst = 0; y < height; y++) {
    dst++;
    for (let x = 0; x < width; x++, src += 4) {
      rows[dst++] = pixels[src + 2]; rows[dst++] = pixels[src + 1]; rows[dst++] = pixels[src];
    }
  }
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows, { level: 3 })), chunk('IEND', Buffer.alloc(0))]);
}
function examples(dir, result, frames, load, budget) {
  const ids = new Map();
  const pick = seq => {
    const f = frames[seq - 1];
    if (f?.seq === seq && f.image && !ids.has(f.image)) ids.set(f.image, seq);
  };
  const points = Object.values(result.landmarks);
  const boundaries = [...points, ...result.failures, ...result.missing].filter(p => p.seq);
  for (const p of boundaries) for (const offset of [0, -1, 1]) pick(p.seq + offset);
  pick(result.sampledLast);
  const required = new Set(ids.keys());
  // Include a wider contiguous strip around each change and, if it fits,
  // every distinct test image. Frames sharing a crop retain their own QPC.
  for (const p of boundaries) for (const offset of [-2, 2, -3, 3]) pick(p.seq + offset);
  for (const f of frames) pick(f.seq);
  const saved = [];
  let bytes = 0;
  for (const [image, seq] of ids) {
    const data = png(load(image));
    if (bytes + data.length > 12 * MiB || budget.bytes + data.length > 384 * MiB) break;
    const file = `seq-${String(seq).padStart(5, '0')}-image-${image}.png`;
    fs.writeFileSync(path.join(dir, file), data, { flag: 'wx' });
    saved.push({ seq, image, file, sha256: sha(data) });
    required.delete(image);
    bytes += data.length; budget.bytes += data.length;
  }
  return { saved, omitted: ids.size - saved.length, omittedCritical: [...required], bytes };
}
const freshEnvironment = (profile, workspace, route = 'default') => ({
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(INKSTONE_|WEBVIEW2_|TAURI_|VITE_INKSTONE_)/i.test(name))),
  INKSTONE_USER_DATA: profile, INKSTONE_WORKSPACE: workspace,
  ...(route === 'native' ? { INKSTONE_STARTUP_MODE: 'native' } : {}),
});
function setup(dir, group, data, filename, mode) {
  const scratch = directory(dir, 'isolated');
  const profile = directory(scratch, 'profile'), workspace = directory(scratch, 'workspace');
  const file = path.join(workspace, filename);
  const prefs = { version: 1, preferences: { theme: group.theme, uiLanguage: 'zh-CN', rememberRecent: true,
    restoreLastFile: true, showOutline: true, autoSave: false }, recent: [], lastDocumentPath: null };
  fs.writeFileSync(file, data, { flag: 'wx' });
  const pipe = `\\\\.\\pipe\\Inkstone-Tauri-v1-${sha(profile.toLowerCase())}`;
  const info = { scratch, profile, workspace, file, pipe, prefs, sha256: sha(data), length: data.length };
  if (mode === 'observe-only' && group.history) {
    // A legacy logical view is allowed only for full-document recovery
    // (storage/views.rs). Never manufacture a proof, byte offset or cache.
    const line = group.history === 'middle' ? middle + 1 : lines - 64;
    const anchor = line * 64;
    prefs.lastDocumentPath = file; prefs.recent = [file];
    const state = { anchor, mode: 'source', scrollTop: 0, pageInset: 0, revision: info.sha256,
      excerpt: data.subarray(anchor, anchor + 80).toString('ascii') };
    const fingerprint = { length: data.length, modifiedMs: Number(fs.statSync(file, { bigint: true }).mtimeNs / 1000000n) };
    const initial = { version: 1, path: file, fingerprint, state, epoch: 0 };
    const record = path.join(directory(profile, 'view-states'), `${sha(file)}.json`);
    put(record, initial);
    info.history = { source: 'synthetic legacy view for preparation only', line, anchor, initialSha256: sha(read(record)) };
  }
  put(path.join(profile, 'preferences.json'), prefs);
  put(path.join(dir, 'fixture.json'), info);
  return info;
}
function historyFor(info, data, end, rows) {
  const prefs = json(path.join(info.profile, 'preferences.json'));
  ensure(prefs.lastDocumentPath === info.file && prefs.preferences?.restoreLastFile === true, 'history_last_document_mismatch');
  const views = path.join(info.profile, 'view-states');
  const files = fs.readdirSync(views, { withFileTypes: true }).filter(f => f.isFile() && f.name.endsWith('.json'));
  ensure(files.length === 1, 'history_view_not_unique');
  const record = path.join(views, files[0].name);
  const view = json(record), a = view.state?.anchor;
  if (info.history) {
    ensure(files[0].name === `${sha(info.file)}.json` && sha(read(record)) !== info.history.initialSha256,
      'normal_close_did_not_publish_view');
    ensure(view.state.revision === info.sha256 && Math.abs(a - info.history.anchor) <= 64, 'saved_history_target_changed');
  }
  ensure(view.path === info.file && view.state?.mode === 'source' && view.fingerprint?.length === data.length &&
    view.fingerprint.modifiedMs === Number(fs.statSync(info.file, { bigint: true }).mtimeNs / 1000000n), 'history_identity_mismatch');
  ensure(Number.isSafeInteger(a) && a < data.length && (end === 'middle' ? Math.abs(a - middle * 64) < 60000 : a > data.length - 60000), 'history_anchor_outside_target');
  ensure(view.state.excerpt && data.subarray(a, a + view.state.excerpt.length).toString('ascii') === view.state.excerpt, 'history_excerpt_mismatch');
  if (rows?.length) {
    // A partly clipped top line or the one outline heading has no full code.
    const line = Math.floor(a / 64);
    const nearHeading = line <= middle && middle - line < 3;
    ensure(rows[0].line >= line && rows[0].line <= (nearHeading ? middle + 1 : line + 1), 'history_pixels_disagree_with_anchor');
  }
  return view;
}
function recorderArgs(mode, exe, info, role, tmp, expected) {
  ensure(mode === 'observe-only' || mode === 'exclusive-desktop', 'Explicit recorder mode required');
  ensure(['open', 'reopen'].includes(role) || mode === 'observe-only' && ['compare-web', 'compare-native'].includes(role)
    || mode === 'exclusive-desktop' && ['seed-middle', 'seed-tail'].includes(role),
    'Observation does not permit navigation');
  const args = [`--${mode}`, exe, info.file, info.pipe, role, tmp, expected];
  ensure(args.every(value => typeof value === 'string' && value.length), 'Incomplete recorder arguments');
  return args;
}
// The first line is the entire JSON journal. Observation payloads are binary
// and must never be included in logs, diagnostics, examples or temp files.
function decodeJournal(stdout, mode) {
  const end = stdout.indexOf(10);
  ensure(end > 0 && end < 65536, 'Missing recorder journal');
  let events;
  try { events = JSON.parse(stdout.toString('utf8', 0, end)); }
  catch { throw new Error('Malformed recorder journal'); }
  ensure(events.mode === mode, 'Recorder mode mismatch');
  const payload = stdout.subarray(end + 1);
  ensure(mode === 'observe-only' || !payload.length, 'Unexpected image payload');
  return { events, payload };
}
function memorySamples(payload, frames, events, route = 'default') {
  const images = new Map();
  const verified = events.mode === 'observe-only' && verifiedPath(events, route);
  ensure(!payload.length || verified, 'Unverified recorder payload');
  ensure(payload.length <= 65 * MiB, 'Observation payload exceeded pixel budget');
  let pos = 0;
  for (const f of frames) {
    if (!f.image) continue;
    ensure(verified && verifiedSample(events, f), 'Image lacks verified provenance');
    const [x, y, right, bottom] = f.rect;
    if (!images.has(f.image)) {
      ensure(pos + 12 <= payload.length && payload.readUInt32LE(pos) === f.image && f.image === images.size + 1,
        'Missing or out-of-order observation sample');
      const width = payload.readUInt32LE(pos + 4), height = payload.readUInt32LE(pos + 8);
      pos += 12;
      const end = pos + width * height;
      ensure(width && height && end <= payload.length, 'Truncated observation sample');
      images.set(f.image, { width, height, green: payload.subarray(pos, end) });
      pos = end;
    }
    const image = images.get(f.image);
    ensure(image.width === right - x && image.height === bottom - y, 'Observation sample geometry mismatch');
  }
  ensure(pos === payload.length, 'Unexpected trailing observation pixels');
  return n => images.get(n);
}
function consumeJournal(child, dir, tmp, options, syntheticOnly = false) {
  const { mode } = options;
  const observing = mode === 'observe-only';
  try {
    if (child.error) throw child.error;
    ensure(child.stdout?.length, `Recorder failed without journal (exit ${child.status})`);
    const { events, payload } = decodeJournal(child.stdout, mode);
    ensure(Boolean(events.synthetic) === syntheticOnly && child.status === events.code, 'Recorder mode or exit disagrees with journal');
    put(path.join(dir, 'events.json'), events);
    const readJournal = name => {
      const file = path.join(dir, name);
      fs.renameSync(path.join(tmp, name), file);
      return read(file).toString('utf8').split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
    };
    const frames = readJournal('frames.jsonl');
    const windows = fs.existsSync(path.join(tmp, 'windows.jsonl')) ? readJournal('windows.jsonl')
      : syntheticOnly && events.windowRuns === undefined ? undefined : [];
    ensure((events.route ?? 'default') === (options.route ?? 'default'), 'Recorder startup route mismatch');
    const load = observing ? memorySamples(payload, frames, events, options.route) : n => {
      ensure(Number.isSafeInteger(n) && n > 0, 'Invalid image identifier');
      return bitmap(read(path.join(tmp, `frame-${String(n).padStart(10, '0')}.bmp`)));
    };
    const result = analyze({ ...options, events, frames, windows, load });
    result.coverage.overlayChecks = events.overlayChecks;
    fs.writeFileSync(path.join(dir, 'samples.jsonl'), result.sampled.map(row => JSON.stringify(row) + '\n').join(''), { flag: 'wx' });
    result.sampledLast = result.sampled.at(-1)?.seq;
    delete result.sampled;
    return { events, frames, result, load: observing ? undefined : load };
  } finally {
    // Also clear partial/malformed responses on transport and validation errors.
    if (observing) { child.stdout?.fill(0); child.stderr?.fill(0); }
  }
}
function round(context, group, side, info, dir, role, reference) {
  const exe = context.executables[side];
  ensure(existing(exe.path).sha256 === exe.sha256, 'Executable changed during run');
  ensure(existing(context.helper.path).sha256 === context.helper.sha256, 'Recorder changed during run');
  ensure(fs.realpathSync.native(info.file) === info.file && sha(read(info.file)) === info.sha256, 'Fixture changed before launch');
  const observing = context.mode === 'observe-only';
  const tmp = directory(dir, observing ? 'journal' : 'pixels');
  const seed = role.startsWith('seed-');
  const target = reference?.[0]?.line ?? info.history?.line ?? 0;
  const expected = marker(target);
  ensure(context.helper.mode === context.mode, 'Recorder build mode mismatch');
  const route = context.routes?.[side] ?? 'default';
  if (context.routes) {
    ensure(observing && group.kind === 'bom' && role === 'open' && !target && ['web', 'native'].includes(route),
      'Invalid observation comparison');
    role = `compare-${route}`;
  }
  const args = recorderArgs(context.mode, exe.path, info, role, tmp, expected);
  const env = freshEnvironment(info.profile, info.workspace, route);
  put(path.join(dir, 'launch.json'), { side, mode: context.mode, exe, role, route, startupMode: env.INKSTONE_STARTUP_MODE ?? null,
    expected, target, profile: info.profile, file: info.file,
    fixtureSha256: info.sha256, args: role === 'reopen' ? [] : [info.file], shell: 'ShellExecuteExW(exe)', physicalDoubleClick: false });
  const child = spawnSync(context.helper.path, args, { cwd: dir, env,
    windowsHide: true, timeout: observing ? 45000 : 35000, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: observing ? 66 * MiB : MiB });
  put(path.join(dir, 'recorder.json'), { executable: context.helper.path, args, status: child.status,
    signal: child.signal, error: child.error?.message, stderr: observing ? undefined : child.stderr?.toString('utf8'),
    closeWatch: observing && fs.existsSync(path.join(tmp, 'close-watch.json')) ? json(path.join(tmp, 'close-watch.json')) : undefined });
  if (child.status === 1) context.observedFailures.push({ dir: path.relative(context.output, dir), source: 'recorder' });
  const { events, frames, result, load } = consumeJournal(child, dir, tmp,
    { theme: group.theme, reference, target, seed, mode: context.mode, route });
  result.route = route;
  if (context.mode === 'observe-only' && result.failures.some(f => f.reason === 'observer_activity')) context.stop = 'observer_activity';
  const normalizedLength = info.length - (group.kind === 'bom' ? 3 : 0);
  if (group.kind !== 'md' && (!events.pageChecked || !validPageBounds(normalizedLength, events.pageOffset, events.pageLength)))
    result.missing.push({ reason: 'txt_page_not_verified' });
  if (events.pid && (!events.exited || events.forced) || events.launch && !events.identified) context.stop = 'process_cleanup_or_attribution_incomplete';
  if (existing(exe.path).sha256 !== exe.sha256) { context.stop = 'binary_changed'; result.missing.push({ reason: context.stop }); }
  if (!fs.existsSync(info.file) || sha(read(info.file)) !== info.sha256) {
    context.stop = 'fixture_data_changed'; result.failures.push({ reason: context.stop });
  }
  if (result.failures.length) context.observedFailures.push({ dir: path.relative(context.output, dir),
    source: 'analysis', reasons: [...new Set(result.failures.map(f => f.reason))] });
  if (['input_rejected_or_partial', 'focus_lost_after_input', 'foreground_changed', 'foreground_or_focus_gate'].includes(events.reason))
    context.stop = events.reason;
  if (observing) {
    result.examples = { saved: [], bytes: 0, reason: 'observe-only, memory analysis, no image files' };
  } else if (context.mode === 'exclusive-desktop' && events.identified && events.profile && events.title && events.fixture && events.pageChecked &&
      !result.missing.some(m => ['ownership_unverified', 'pixel_owner_unverified'].includes(m.reason)) &&
      !['binary_changed', 'fixture_data_changed'].includes(context.stop)) {
    result.examples = examples(dir, result, frames, load, context.budget);
    if (result.examples.omittedCritical.length || (!result.examples.saved.length && frames.some(f => f.image))) {
      result.missing.push({ reason: 'evidence_budget' }); context.stop = 'evidence_budget';
    }
  }
  const main = frames.find(f => f.seq === result.landmarks.main?.seq);
  result.conditions = { mode: context.mode, theme: group.theme, fileSha256: info.sha256, displayHz: events.displayHz,
    screen: events.screen, dpi: main?.dpi, clientCrop: main?.rect, target, historyAnchor: info.savedAnchor,
    minStableMs: 650, minStableFlushes: 6 };
  result.pid = events.pid; result.creation = events.creation; result.normal = events.normal;
  result.valid = !result.failures.length && !result.missing.length;
  put(path.join(dir, 'analysis.json'), result);
  // Both modes retain the QPC journal and per-frame features. Only the
  // exclusive recorder can produce private scratch BMPs and PNG examples.
  fs.rmSync(tmp, { recursive: true, maxRetries: 2 });
  return result;
}
function compact(result) {
  const { finalRows, examples, ...small } = result;
  return small;
}
function runSide(context, group, side, label, filename) {
  const id = `${label}-${side}`, dir = directory(context.output, id);
  const data = context.data[group.kind];
  const info = setup(dir, group, data, filename, context.mode);
  const item = { id, mode: context.mode, group: group.name, side, valid: false, failures: [], missing: [] };
  context.rounds.push(item);
  let reference;
  if (group.history) {
    const preparation = info.history ? 'reopen' : `seed-${group.history}`;
    const seed = round(context, group, side, info, directory(dir, 'seed'), preparation);
    item.seed = compact(seed);
    if (seed.valid && seed.normal && !context.stop) {
      try {
        const view = historyFor(info, data, group.history, seed.finalRows);
        put(path.join(dir, 'saved-view.json'), view); reference = seed.finalRows;
        info.savedAnchor = view.state.anchor;
        item.history = { preparation: info.history?.source ?? 'exclusive UIA navigation', normalClose: seed.normal,
          savedAnchor: view.state.anchor, firstRow: reference[0], lastRow: reference.at(-1) };
      } catch (err) { item.failures.push({ reason: err.message }); }
    }
    if (!seed.valid) {
      item.failures.push(...seed.failures.map(e => ({ ...e, phase: 'seed' })));
      item.missing.push(...seed.missing.map(e => ({ ...e, phase: 'seed' })));
    }
  }
  if (!context.stop && (!group.history || reference?.length)) {
    const measured = round(context, group, side, info, directory(dir, 'measured'), group.history ? 'reopen' : 'open', reference);
    const { failures, missing, ...rest } = compact(measured);
    Object.assign(item, rest); item.failures.push(...failures); item.missing.push(...missing);
  } else item.missing.push({ reason: 'measurement_not_started' });
  item.valid = !item.failures.length && !item.missing.length;
  if (!context.stop && fs.realpathSync.native(info.scratch) === info.scratch && path.dirname(info.scratch) === dir) {
    try {
      fs.rmSync(info.scratch, { recursive: true, maxRetries: 6, retryDelay: 150 });
    } catch (error) {
      // WebView2 may still hold the disposable profile after a clean exit.
      // Keep the failed cleanup visible without skipping the other side.
      if (context.mode !== 'observe-only' || !item.normal || !['EPERM', 'EBUSY', 'ENOTEMPTY'].includes(error.code)) throw error;
      item.cleanup = { retained: info.scratch, reason: error.code };
      console.warn(`${id} retained isolated profile (${error.code})`);
    }
  }
  put(path.join(dir, 'result.json'), item);
  console.log(`${id} ${item.valid ? 'valid' : item.failures.length ? 'failed' : 'incomplete'} ${JSON.stringify(item.metrics ?? {})} ${[...new Set([...item.failures, ...item.missing].map(x => x.reason))].join(',')}`);
  return item;
}
const fields = ['hintMs', 'mainMs', 'textMs', 'hintToTextMs', 'writableMs', 'sendMs', 'sentMs', 'uiaEchoMs',
  'pixelEchoMs', 'undoSendMs', 'uiaUndoMs', 'pixelUndoMs', 'closeMs', 'exitedMs', 'inputMs', 'echoMs', 'keyToEchoMs',
  'undoMs', 'uiEchoMs', 'uiUndoMs', 'maxPresentGapMs', 'maxAcquireIntervalMs', 'maxAcquireWaitMs', 'maxDx', 'maxDy',
  'stableStartMs', 'stableEndMs', 'stableWindowMs', 'stableCheckedMs', 'captureWindowMs'];
function fieldsFor(mode, routes) {
  const measured = mode === 'observe-only' ? fields.filter(k => !/(send|sent|input|echo|undo)/i.test(k)) : fields;
  return routes ? [...measured, 'firstWindowMs', 'firstWindowToTextMs', 'tauriHwndMs', 'mainShownHwndMs', 'captionMs',
    'wryContainerMs', 'webview2ChildMs', 'richEditMs', 'richReadOnlyMs', 'naturalFocusMs', 'richTextReadbackMs',
    'uiaTextReadbackMs', 'textToWritableMs'] : measured;
}
function threshold(metrics) {
  const hits = metrics.filter(m => m.hit50 === true).length;
  const misses = metrics.filter(m => m.hit50 === false).length;
  return { hits, misses, uncertain: metrics.length - hits - misses, denominator: hits + misses };
}
function difference(candidate, baseline) {
  return Number.isFinite(candidate) && Number.isFinite(baseline) ? Math.round((candidate - baseline) * 1000) / 1000 : null;
}
function distribution(values) {
  const a = values.filter(Number.isFinite).sort((a, b) => a - b);
  const q = p => a.length ? a[Math.ceil(a.length * p) - 1] : null;
  return { n: a.length, p50: q(.5), p95: q(.95) };
}
function reasonsByRound(items, property) {
  const counts = new Map();
  for (const r of items) for (const name of new Set(r[property].map(f => f.reason)))
    counts.set(name, (counts.get(name) ?? 0) + 1);
  return Object.fromEntries(counts);
}
function aggregate(context, group) {
  const included = fieldsFor(context.mode, context.routes);
  const stats = metrics => Object.fromEntries(included.map(k => [k, distribution(metrics.map(m => m[k]))]));
  const attempts = context.pairs.filter(p => p.group === group.name);
  const valid = attempts.filter(p => p.valid);
  const items = context.rounds.filter(r => r.group === group.name && !r.id.startsWith('pilot'));
  const results = { ...group, attempted: attempts.length, valid: valid.length, missingPairs: group.goal - valid.length,
    attemptedOrder: { AB: attempts.filter(p => p.order === 'AB').length, BA: attempts.filter(p => p.order === 'BA').length },
    order: { AB: valid.filter(p => p.order === 'AB').length, BA: valid.filter(p => p.order === 'BA').length },
    invalid: attempts.filter(p => !p.valid).map(p => ({ pair: p.id, reasons: p.reasons })) };
  for (const side of ['baseline', 'candidate']) {
    const measured = valid.map(p => p[side].metrics);
    const all = items.filter(r => r.side === side);
    const recorded = all.filter(r => r.metrics);
    const totalCounts = field => {
      const totals = new Map();
      for (const r of recorded) for (const [why, count] of Object.entries(r.coverage?.[field] ?? {}))
        totals.set(why, count + (totals.get(why) ?? 0));
      return recorded.length ? Object.fromEntries(totals) : null;
    };
    const observations = context.routes ? recorded.filter(r => r.route === context.routes[side] && !r.failures.length &&
      r.missing.every(m => ['capture_gap', 'occluded', 'unattributed', 'outside_output', 'protected', 'no_pixel_hint',
        'no_pixel_main', 'no_pixel_text', 'no_pixel_rail', 'no_pixel_toolbar'].includes(m.reason))) : recorded;
    const observedFields = ['hintMs', 'mainMs', 'textMs', 'writableMs', 'stableCheckedMs'];
    if (context.routes) observedFields.push('firstWindowMs', 'firstWindowToTextMs', 'tauriHwndMs', 'wryContainerMs',
      'webview2ChildMs', 'richEditMs', 'richTextReadbackMs', 'uiaTextReadbackMs');
    results[side] = { route: context.routes?.[side], attempts: all.length, measured: recorded.length, validRounds: all.filter(r => r.valid).length,
      rejectedFramesByReason: totalCounts('rejectedFrames'),
      windowChecks: totalCounts('windowChecks'), // independent of DXGI presents
      overlayCheckEncounters: totalCounts('overlayChecks'), // multiple checks per frame, also while waiting
      preparation: { attempted: all.filter(r => r.seed).length, valid: all.filter(r => r.seed?.valid).length },
      observedEvents: Object.fromEntries(observedFields.map(k => [k, observations.filter(r => Number.isFinite(r.metrics[k])).length])),
      ...(context.routes && { incompleteObservations: Object.fromEntries(observedFields.map(k => [k,
        distribution(observations.filter(r => !r.valid).map(r => r.metrics[k]))])) }),
      windowMs: distribution(recorded.map(r => r.metrics.captureWindowMs)),
      observedGaps: recorded.length ? recorded.reduce((sum, r) => sum + (r.coverage?.captureGaps ?? 0), 0) : null,
      failuresByRound: reasonsByRound(all, 'failures'), missingByRound: reasonsByRound(all, 'missing'),
      stability: { observedFailures: all.filter(r => r.failures.length).length, incomplete: all.filter(r => r.missing.length).length },
      paired: stats(measured), allValid: stats(all.filter(r => r.valid).map(r => r.metrics)),
      within50ms: threshold(measured), allValidWithin50ms: threshold(all.filter(r => r.valid).map(r => r.metrics)),
      physicalRefresh: 'uncertain', gapRounds: all.filter(r => r.coverage?.captureGaps).length };
  }
  results.candidateMinusBaseline = stats(valid.map(p => p.difference));
  results.percentileDifference = Object.fromEntries(included.map(k => [k, Object.fromEntries(['p50', 'p95'].map(q =>
    [q, difference(results.candidate.paired[k][q], results.baseline.paired[k][q])]))]));
  return results;
}
function snapshot(context, done = false) {
  const groups = context.groups.map(g => aggregate(context, g));
  const failed = context.observedFailures.length > 0 || context.rounds.some(r => r.failures.length);
  const complete = done && !context.stop && groups.every(g => g.missingPairs === 0);
  const status = failed ? 'failed' : complete ? 'verified' : 'incomplete';
  const result = { status, exitCode: failed ? 1 : complete ? 0 : 2, complete, stopped: context.stop, started: context.started,
    updated: new Date().toISOString(), entry: 'ShellExecuteExW(exe), new PID, QPC immediately before call',
    physicalDoubleClick: false, explorerDoubleClick: 'not tested', cold: 'new application profile and workspace, OS and file caches not flushed',
    scope: 'DXGI primary output, changed desktop images only. No claim about physical refreshes between presents.',
    mode: context.mode, physicalRefresh: 'uncertain',
    activation: 'Normal EXE Shell launch (SW_SHOWNORMAL). Application activation is observed. Recorder does not request focus.',
    imageRetention: context.mode === 'observe-only' ? 'none, in-memory analysis only' : 'bounded verified PNG examples',
    input: context.mode === 'observe-only' ? { status: 'not-run', reason: 'observe-only', keyboard: false, navigation: false }
      : { mode: 'exclusive-desktop', keyboard: true, navigation: true, method: 'single SendInput batch per guarded action' },
    stability: { after: context.mode === 'observe-only' ? 'natural writable editor and hint dismissal' : 'undo and hint dismissal',
      minMs: 650, minFlushes: 6 },
    comparison: 'Same fixture, target, theme, crop, refresh, DPI and observation mode. Only complete pairs enter paired statistics.',
    threshold: 'hit if upper <= 50 ms, miss if lower > 50 ms, otherwise uncertain. Denominator excludes uncertain.',
    observedFailures: context.observedFailures,
    percentile: 'nearest rank; paired differences are candidate minus baseline, in ms or physical pixels',
    AB: 'baseline then candidate', BA: 'candidate then baseline', executables: context.executables, recorder: context.helper,
    pngBytes: context.budget.bytes, groups, pairs: context.pairs, rounds: context.rounds };
  if (context.routes) {
    Object.assign(result, {
      comparison: 'Same executable path and SHA-256. A = default Web. B = opt-in native. Fresh profile and workspace per launch.',
      routes: context.routes, AB: 'web then native', BA: 'native then web',
      environment: { web: { INKSTONE_STARTUP_MODE: null }, native: { INKSTONE_STARTUP_MODE: 'native' }, nullMeans: 'unset' },
      fixture: context.fixture, limits: { pilotPairs: 2, goal: 20, maxAttempts: 32, consecutiveIncomplete: 3 },
      timing: { start: 'QPC before ShellExecuteExW', desktop: 'DXGI LastPresentTime for firstWindowMs, hintMs, mainMs and textMs',
        textMs: 'first registered target line plus two adjacent encoded lines, inside the witnessed Rich Edit for native',
        tauriHwndMs: 'observed Tauri Window including hidden or cloaked parent',
        wryContainerMs: 'observed WRY_WEBVIEW child of Tauri parent',
        webview2ChildMs: 'observed Chromium HWND under Wry with process ancestry, proxy only; COM creation time unavailable',
        control: 'QPC after Rich Edit WM_GETTEXT or Web UIA readback, page checked against decoded fixture',
        writableMs: 'first observed naturally focused writable editor with verified fixture page; native unlock requires full model in product',
        fullDocument: 'writability proxy only; no internal bind timestamp, typing or save verification',
        incompleteObservations: 'diagnostic only, first seen may be late due to capture gaps or occlusion. Excluded from paired and allValid timings.',
        exactControllerCreationMs: null, fullDocumentBindMs: null },
      percentile: 'nearest rank; paired differences are native minus Web, in ms or physical pixels',
    });
  }
  const temp = path.join(context.output, 'summary.next');
  put(temp, result); fs.renameSync(temp, path.join(context.output, 'summary.json'));
  return result.exitCode;
}
function pair(context, group, i) {
  const order = i % 2 === 0 ? 'AB' : 'BA';
  const sides = order === 'AB' ? ['baseline', 'candidate'] : ['candidate', 'baseline'];
  const id = `${group.name}-${String(i + 1).padStart(2, '0')}-${order}`;
  const file = `continuity-${context.token}-${String(i).padStart(2, '0')}.${group.kind === 'md' ? 'md' : 'txt'}`;
  const p = { id, group: group.name, order, valid: false, reasons: [],
    ...(context.routes && { batch: i < 2 ? 'pilot' : 'extension', routes: sides.map(side => context.routes[side]) }) };
  context.pairs.push(p);
  for (const side of sides) {
    const item = runSide(context, group, side, id, file);
    p[side] = { id: item.id, route: item.route, metrics: item.metrics, conditions: item.conditions };
    p.reasons.push(...new Set([...item.failures, ...item.missing].map(x => `${side}/${x.reason}`)));
    if (context.stop) break;
  }
  if (!p.baseline || !p.candidate) p.reasons.push('pair_incomplete');
  else if (JSON.stringify(p.baseline.conditions) !== JSON.stringify(p.candidate.conditions)) p.reasons.push('conditions_differ');
  p.valid = !p.reasons.length;
  if (p.valid) p.difference = Object.fromEntries(fieldsFor(context.mode, context.routes).map(k => [k, difference(p.candidate.metrics[k], p.baseline.metrics[k])]));
  snapshot(context);
  return p;
}
function run(context) {
  const large = context.groups[0];
  // Candidate-only preflight does not enter either distribution. A verified
  // product failure remains a failure even when more samples are requested.
  for (let i = 1; i <= 2 && !context.stop; ++i) {
    const pilot = runSide(context, large, 'candidate', `pilot-${i}`, `continuity-${context.token}-00.txt`);
    snapshot(context);
    if (pilot.valid || (pilot.failures.length && pilot.landmarks?.text && pilot.normal)) break;
    if (i === 2) context.stop = 'two_unusable_candidate_pilots';
  }
  let consecutiveMissing = 0;
  for (const group of context.groups) {
    let valid = 0, attempts = 0;
    while (!context.stop && valid < group.goal && attempts < group.limit) {
      const p = pair(context, group, attempts++);
      if (p.valid) { valid++; consecutiveMissing = 0; }
      else {
        const bad = context.rounds.filter(r => r.id.startsWith(p.id));
        if (bad.some(r => r.missing.length) || p.reasons.includes('conditions_differ')) consecutiveMissing++;
        else consecutiveMissing = 0;
      }
      if (!context.stop && consecutiveMissing >= 3) context.stop = 'three_consecutive_pairs_with_missing_evidence';
      // Pilot and up to three small-batch attempts precede the longer run.
      if (group === large && attempts === 3 && !valid) break;
      if (group !== large && !p.valid && context.rounds.some(r => r.id.startsWith(p.id) && r.failures.length)) break;
    }
    if (context.stop) break;
  }
}
function optionsFor(args) {
  const modes = ['observe-only', 'exclusive-desktop'];
  const valued = ['baseline', 'candidate', 'output', 'pairs'];
  const options = Object.fromEntries([...modes, ...valued].map(name => [name, { type: modes.includes(name) ? 'boolean' : 'string' }]));
  const { values, tokens } = parseArgs({ args, options, tokens: true });
  const flags = tokens.filter(t => t.kind === 'option').map(t => t.name);
  ensure(new Set(flags).size === flags.length && modes.filter(k => values[k]).length === 1,
    'Choose exactly one mode: --observe-only or --exclusive-desktop (requires an isolated desktop)');
  ensure(valued.every(k => values[k]?.trim()) && /^\d+$/.test(values.pairs) && Number(values.pairs) > 0 && Number(values.pairs) <= 40,
    'Required --baseline OLD.exe --candidate NEW.exe --output NEW_DIRECTORY --pairs 20');
  return { ...values, mode: modes.find(k => values[k]) };
}
function benchmark(options) {
  ensure(process.platform === 'win32' && process.arch === 'x64', 'Desktop collection requires Windows x64');
  const n = Number(options.pairs);
  const requested = path.resolve(options.output);
  ensure(/^[a-z]:\\/i.test(requested) && !fs.existsSync(requested), 'Output must be a new local directory');
  fs.mkdirSync(path.dirname(requested), { recursive: true });
  const output = directory(path.dirname(requested), path.basename(requested));
  const context = { output, mode: options.mode, token: randomBytes(5).toString('hex'), started: new Date().toISOString(),
    rounds: [], pairs: [], observedFailures: [], budget: { bytes: 0 }, stop: null, groups: [
      { name: 'cold-10mib', kind: 'large', theme: 'paper', goal: n, limit: n + Math.min(12, Math.ceil(n * .6)) },
      { name: 'small-txt', kind: 'small', theme: 'paper' }, { name: 'small-md', kind: 'md', theme: 'paper' },
      { name: 'night-10mib', kind: 'large', theme: 'night' },
      { name: 'middle-10mib', kind: 'large', theme: 'paper', history: 'middle' },
      { name: 'tail-10mib', kind: 'large', theme: 'paper', history: 'tail' },
    ].map(g => ({ goal: 1, limit: 2, ...g })) };
  try {
    context.executables = { baseline: existing(options.baseline), candidate: existing(options.candidate) };
    ensure(context.executables.baseline.sha256 !== context.executables.candidate.sha256, 'Baseline and candidate have identical hashes');
    snapshot(context);
    context.helper = build(directory(output, 'recorder'), context.mode);
    context.data = Object.fromEntries(['large', 'small', 'md'].map(k => [k, fixture(k)]));
    const disk = fs.statfsSync(output);
    ensure(disk.bavail * disk.bsize >= 1024 * MiB, 'Insufficient space for isolated profiles and bounded frame evidence');
    run(context);
  } catch (err) {
    context.stop = err.message; console.error(err.stack);
  }
  return snapshot(context, true);
}
// Both pilots are normal same-EXE AB/BA pairs and use the same acceptance
// criteria as the extension. Never replace a failed run with a clean retry.
function runComparison(context, attempt = pair) {
  const [group] = context.groups;
  let valid = 0, incomplete = 0;
  for (let i = 0; i < group.limit && !context.stop && valid < group.goal; ++i) {
    const p = attempt(context, group, i);
    if (p.valid) { valid++; incomplete = 0; } else ++incomplete;
    if (context.stop || i === 0) continue;
    if (context.observedFailures.length) context.stop = 'observed_failure';
    else if (i === 1 && !valid) context.stop = 'two_unusable_pilot_pairs';
    else if (incomplete >= 3) context.stop = 'three_consecutive_incomplete_pairs';
  }
  if (!context.stop && valid < group.goal) context.stop = 'pair_limit_reached';
}
export function nativeComparison(args) {
  ensure(args.length === 2 && args.every(s => s.trim() && !s.startsWith('-')) && /\.exe$/i.test(args[0]),
    'Usage: node tests/startup-native-comparison.mjs <candidate.exe> <round directory>');
  ensure(process.platform === 'win32' && process.arch === 'x64', 'Desktop collection requires Windows x64');
  const root = path.resolve(args[1]);
  ensure(/^[a-z]:\\/i.test(root), 'Expected a local evidence directory');
  fs.mkdirSync(root, { recursive: true });
  const canonical = fs.realpathSync.native(root);
  ensure(/^[a-z]:\\/i.test(canonical) && fs.statSync(canonical).isDirectory(), 'Evidence path must be a local directory');
  // Strictly create a new child. Never overwrite an earlier run's summary.
  const output = directory(canonical, 'native-comparison');
  const context = { output, mode: 'observe-only', token: randomBytes(5).toString('hex'), started: new Date().toISOString(),
    routes: { baseline: 'web', candidate: 'native' }, rounds: [], pairs: [], observedFailures: [], budget: { bytes: 0 }, stop: null,
    groups: [{ name: 'cold-bom-10mib', kind: 'bom', theme: 'paper', goal: 20, limit: 32 }] };
  try {
    const binary = existing(args[0]);
    context.executables = { baseline: binary, candidate: binary };
    const bom = fixture('bom');
    context.data = { bom };
    context.fixture = { encoding: 'UTF-8 BOM', bytes: bom.length, sha256: sha(bom), target: marker(0) };
    snapshot(context);
    context.helper = build(directory(output, 'recorder'), context.mode);
    context.helper.sources['startup-native-comparison.mjs'] = sha(read(path.join(tests, 'startup-native-comparison.mjs')));
    const disk = fs.statfsSync(output);
    ensure(disk.bavail * disk.bsize >= 1024 * MiB, 'Insufficient space for isolated profiles');
    runComparison(context);
  } catch (err) {
    context.stop = err.message; console.error(err.stack);
  }
  return snapshot(context, true);
}
function checkModes() {
  const args = ['--baseline', 'old.exe', '--candidate', 'new.exe', '--output', 'new', '--pairs', '20'];
  const observe = '--observe-only', exclusive = '--exclusive-desktop';
  const checks = [];
  for (const bad of [args, [observe, exclusive, ...args], [observe, observe, ...args], [observe, ...args.slice(0, -2)],
    [exclusive, ...args.slice(2)], [observe, ...args.slice(0, -1), '0']]) assert.throws(() => optionsFor(bad));
  for (const flag of [observe, exclusive]) {
    const selected = optionsFor([flag, ...args]);
    const info = { file: 'f.txt', pipe: 'pipe' };
    assert.equal(recorderArgs(selected.mode, 'app.exe', info, 'reopen', 'tmp', marker(0))[0], flag);
    if (flag === observe) assert.throws(() => recorderArgs(selected.mode, 'app.exe', info, 'seed-tail', 'tmp', marker(0)));
  }
  checks.push('missing, contradictory or incomplete modes rejected, recorder receives explicit flag');
  const group = { name: 'test', goal: 20 };
  const context = { mode: 'observe-only', pairs: [], rounds: [] };
  const counts = aggregate(context, group);
  assert.equal(counts.missingPairs, 20); assert.equal(counts.candidate.observedGaps, null);
  assert.ok(!('echoMs' in counts.candidate.paired));
  assert.equal(counts.candidate.paired.textMs.n, 0);
  const inputCounts = aggregate({ ...context, mode: 'exclusive-desktop' }, group);
  assert.equal(inputCounts.candidate.paired.echoMs.n, 0);
  assert.equal(inputCounts.candidate.paired.undoMs.n, 0);
  checks.push('empty observer batch cannot report timings, keyboard results, known gaps or complete pairs');
  const measured = [50, 80].map((textMs, i) => ({ group: 'test', valid: true, order: i ? 'BA' : 'AB',
    baseline: { metrics: { textMs } }, candidate: { metrics: { textMs: textMs - 4 } }, difference: { textMs: -4 } }));
  const partial = { id: 'partial', group: 'test', side: 'candidate', valid: false, metrics: { textMs: 1, captureWindowMs: 950 },
    coverage: { captureGaps: 2, rejectedFrames: { overlay: 3 } }, failures: [], missing: [{ reason: 'occluded' }] };
  const report = aggregate({ ...context, pairs: [...measured, { ...partial, reasons: ['candidate/occluded'] }], rounds: [partial] }, group);
  assert.deepEqual(report.order, { AB: 1, BA: 1 }); assert.equal(report.attempted, 3);
  assert.deepEqual(report.candidate.paired.textMs, { n: 2, p50: 46, p95: 76 });
  assert.equal(report.candidateMinusBaseline.textMs.p95, -4);
  assert.equal(report.candidate.observedGaps, 2); assert.equal(report.candidate.rejectedFramesByReason.overlay, 3);
  assert.equal(report.candidate.windowMs.p95, 950); assert.equal(report.candidate.missingByRound.occluded, 1);
  checks.push('synthetic AB/BA statistics exclude partial pairs and separate windows, gaps, rejected frames and reasons');
  for (const [pattern, expectedAttempts, stop] of [
    ['11', 20, null], ['00', 2, 'two_unusable_pilot_pairs'], ['10' + '00', 4, 'three_consecutive_incomplete_pairs'],
    ['10', 32, 'pair_limit_reached'], ['f1', 2, 'observed_failure'],
  ]) {
    const ctx = { groups: [{ goal: 20, limit: 32 }], observedFailures: [], stop: null };
    let count = 0;
    runComparison(ctx, (_, group, i) => {
      count++; const flag = pattern[i % pattern.length];
      if (flag === 'f') ctx.observedFailures.push('synthetic failure');
      return { valid: flag === '1' };
    });
    assert.equal(count, expectedAttempts); assert.equal(ctx.stop, stop);
  }
  checks.push('comparison pilot, 20 valid target, bounded unusable or partial pairs, observed failures preserved');
  if (process.platform === 'win32' && process.arch === 'x64') {
    // Link both helpers and inspect the actual PE imports. Never execute them.
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'startup-continuity-check-'));
    try {
      for (const mode of ['observe-only', 'exclusive-desktop']) {
        const helper = build(directory(scratch, mode), mode);
        checks.push(`${mode} linked, input imports ${JSON.stringify(helper.inputImports)}`);
      }
      const transport = build(directory(scratch, 'transport'), 'observe-only', true);
      const journalDir = directory(scratch, 'journal');
      const mode = optionsFor([observe, ...args]).mode;
      const cli = recorderArgs(mode, 'synthetic.exe', { file: 'continuity-check.txt', pipe: 'synthetic' }, 'open', journalDir, marker(0));
      const execSynthetic = (argv, out = 'pipe', input, env = freshEnvironment(scratch, journalDir)) =>
        spawnSync(transport.path, argv, { cwd: journalDir, windowsHide: true, env,
          stdio: [input ? 'pipe' : 'ignore', out, 'pipe'], input, timeout: 5000, maxBuffer: 8 * MiB });
      for (const bad of [[], cli.slice(0, -1), [exclusive, ...cli.slice(1)], cli.with(4, 'seed-tail')]) {
        const denied = execSynthetic(bad);
        assert.equal(denied.status, 2); assert.equal(denied.stdout.length, 0);
      }
      assert.equal(execSynthetic(cli, 'ignore').status, 2);
      assert.deepEqual(fs.readdirSync(journalDir), []);
      checks.push('C++ rejects missing args, mode mismatch, navigation and non-pipe stdout before emitting data');
      const child = execSynthetic(cli);
      assert.equal(child.status, 0, child.error?.message ?? 'synthetic pipe writer failed');
      assert.deepEqual(fs.readdirSync(journalDir), ['frames.jsonl']);
      const { events, payload } = decodeJournal(child.stdout, 'observe-only');
      assert.equal(events.synthetic, true);
      assert.deepEqual(events.overlayChecks, { minimized: 1, cloaked: 1, emptyBounds: 2, emptyRegion: 1, regionMiss: 1,
        zeroAlpha: 1, overlaps: 2, unknown: 9 });
      checks.push('C++ bounds, region hole, one-pixel overlap, minimized, cloaked, zero alpha and uncertain opacity');
      const frames = read(path.join(journalDir, 'frames.jsonl')).toString('utf8').trim().split(/\r?\n/).map(s => JSON.parse(s));
      const sample = memorySamples(payload, frames, events);
      assert.deepEqual([...sample(1).green], [0, 10, 255, 13]);
      assert.deepEqual([...sample(2).green], [36, 252, 126, 157]);
      assert.equal(frames.length, 3); assert.equal(frames[2].image, 2); assert.ok(frames[2].metadataReuse);
      assert.throws(() => memorySamples(payload.subarray(0, -1), frames, events), /Truncated/);
      assert.throws(() => memorySamples(payload, frames, { ...events, profile: 0 }), /Unverified/);
      assert.throws(() => memorySamples(payload, frames.slice(0, 1), events), /trailing/);
      assert.throws(() => memorySamples(payload, [{ ...frames[0], preAt: 0 }], events), /provenance/);
      assert.throws(() => decodeJournal(child.stdout, 'exclusive-desktop'), /mode mismatch/);
      payload.fill(0);
      checks.push('synthetic C++ to Node binary pipe, reuse, no image files, truncated and unowned samples rejected');
      for (const middleState of ['caret', 'glyphOff']) {
        const dir = directory(scratch, `pipe-${middleState}`), tmp = directory(dir, 'journal');
        const states = ['hint', 'body', middleState, 'body'];
        const input = Buffer.concat(states.map(name => draw(name, false, 0).pixels));
        const response = execSynthetic(cli.with(4, 'reopen').with(5, tmp), 'pipe', input);
        assert.equal(response.status, 0, response.error?.message ?? 'synthetic pipe round trip failed');
        assert.deepEqual(fs.readdirSync(tmp), ['frames.jsonl']);
        const options = { theme: 'paper', target: 0, seed: false, mode };
        const notLive = { ...response, stdout: Buffer.from(response.stdout) };
        assert.throws(() => consumeJournal(notLive, dir, tmp, options), /disagrees/);
        assert.ok(notLive.stdout.every(n => !n));
        const { result, load } = consumeJournal(response, dir, tmp, options, true);
        assert.equal(load, undefined); assert.ok(response.stdout.every(n => !n));
        assert.deepEqual(fs.readdirSync(tmp), []);
        assert.deepEqual(fs.readdirSync(dir).sort(), ['events.json', 'frames.jsonl', 'journal', 'samples.jsonl']);
        const samples = read(path.join(dir, 'samples.jsonl')).toString('utf8').trim().split('\n').map(line => JSON.parse(line));
        assert.deepEqual(samples.map(row => row.seq), [2, 3, 4, 5]);
        assert.deepEqual(samples.map(row => row.present), [110, 120, 130, 140]);
        assert.equal(samples[1].sha256, samples[3].sha256); assert.notEqual(samples[1].sha256, samples[2].sha256);
        assert.equal(samples[1].rows.length, 12); assert.equal(result.metrics.textMs, 20);
        assert.deepEqual(result.missing, []);
        assert.equal(result.valid, middleState === 'caret');
        if (middleState === 'glyphOff') {
          assert.ok(result.failures.some(f => f.reason === 'glyph_lost' && f.seq === 4));
          assert.ok(result.failures.some(f => f.reason === 'glyph_same_place_return' && f.seq === 5));
        }
      }
      assert.deepEqual(fs.readdirSync(journalDir), ['frames.jsonl']);
      checks.push('CLI to C++ multi-chunk pipe to analyzer, metadata-only journal, caret and one-frame glyph loss/return');
      const syntheticSummary = { ...context, routes: { baseline: 'web', candidate: 'native' }, groups: [group],
        output: directory(scratch, 'synthetic-summary'), observedFailures: [], budget: { bytes: 0 }, stop: 'synthetic',
        pairs: [...measured, { ...partial, reasons: ['candidate/occluded'] }],
        rounds: [{ ...partial, route: 'native' }, { ...partial, route: 'native', missing: [{ reason: 'ownership_unverified' }] }] };
      assert.equal(snapshot(syntheticSummary, true), 2);
      const diagnosis = json(path.join(syntheticSummary.output, 'summary.json'));
      const nativeResults = diagnosis.groups[0].candidate;
      assert.equal(diagnosis.status, 'incomplete'); assert.equal(diagnosis.input.status, 'not-run');
      assert.equal(nativeResults.incompleteObservations.textMs.n, 1); assert.equal(nativeResults.allValid.textMs.n, 0);
      assert.equal(nativeResults.paired.textMs.p50, 46); assert.equal(nativeResults.observedEvents.firstWindowMs, 0);
      assert.equal(diagnosis.groups[0].candidateMinusBaseline.textMs.p95, -4);
      syntheticSummary.observedFailures.push('synthetic');
      assert.equal(snapshot(syntheticSummary, true), 1);
      checks.push('native comparison summary separates incomplete observations, unknown owners, valid pairs and failure exit codes');
      const bom = fixture('bom');
      assert.equal(bom.length, 10 * MiB); assert.equal(bom.subarray(0, 3).toString('hex'), 'efbbbf');
      const prepared = {};
      for (const route of ['web', 'native']) {
        const dir = directory(scratch, `compare-${route}`), tmp = directory(dir, 'journal');
        const info = prepared[route] = setup(dir, { theme: 'paper' }, bom, 'continuity-test.txt', mode);
        const args = recorderArgs(mode, 'synthetic.exe', info, `compare-${route}`, tmp, marker(0));
        assert.throws(() => recorderArgs('exclusive-desktop', 'synthetic.exe', info, `compare-${route}`, tmp, marker(0)));
        const env = freshEnvironment(info.profile, info.workspace, route);
        assert.equal(env.INKSTONE_STARTUP_MODE, route === 'native' ? 'native' : undefined);
        const other = freshEnvironment(info.profile, info.workspace, route === 'web' ? 'native' : 'web');
        assert.equal(execSynthetic(args, 'pipe', undefined, other).status, 2);
        const states = ['hint', route === 'native' ? 'nativeEarly' : 'loading', 'body', 'caret'];
        const response = execSynthetic(args, 'pipe', Buffer.concat(states.map(name => draw(name, false, 0).pixels)), env);
        assert.equal(response.status, 0, `synthetic ${route} page checker`);
        const { result, events } = consumeJournal(response, dir, tmp, { theme: 'paper', mode, route }, true);
        assert.ok(result.valid, JSON.stringify([result.failures, result.missing]));
        assert.deepEqual(result.coverage.windowChecks, { runs: 2, checks: 9, absences: 0, returns: 0, rejected: 0 });
        assert.equal(result.metrics.textMs, route === 'native' ? 20 : 30);
        assert.equal(result.metrics.firstWindowMs, 10); assert.equal(result.metrics.writableMs, 45);
        assert.equal(result.metrics.webview2ChildMs, 29); assert.equal(result.metrics.tauriHwndMs, 5);
        assert.equal(result.metrics.firstWindowToTextMs, result.metrics.textMs - 10);
        assert.equal(result.metrics.richTextReadbackMs, route === 'native' ? 18 : null);
        assert.equal(result.metrics.uiaTextReadbackMs, route === 'web' ? 47 : null);
        assert.equal(events.title, route === 'native' ? 0 : 1);
        assert.ok(!verifiedPath(events, route === 'native' ? 'web' : 'native'));
        assert.ok(response.stdout.every(n => n === 0));
        assert.ok(!fs.readdirSync(dir, { recursive: true }).some(p => /\.(?:bmp|png|raw|rgba|bin|jpe?g)$/i.test(p)));
      }
      assert.equal(prepared.web.sha256, prepared.native.sha256); assert.notEqual(prepared.web.pipe, prepared.native.pipe);
      assert.deepEqual(prepared.web.prefs, prepared.native.prefs);
      checks.push('C++ gate rejects absent, covered, foreign, moved and retired HWND before copy or reuse; metadata-only window timeline',
        'same 10 MiB UTF-8 BOM fixture, separate profiles, explicit child routes and mismatched environments rejected',
        'synthetic C++ checks CRLF page, corrupt suffix and marker, title-free Rich Edit, separate HWND, readback, pixel and writable clocks');
      const data = fixture('large');
      for (const history of ['middle', 'tail']) {
        const info = setup(directory(scratch, history), { history, theme: 'paper' }, data, 'continuity-check.txt', 'observe-only');
        assert.equal(info.history.anchor, 64 * info.history.line);
        assert.throws(() => historyFor(info, data, history, []), /normal_close_did_not_publish_view/);
      }
      checks.push('synthetic preparation alone cannot count as a saved history view');
    } finally { fs.rmSync(scratch, { recursive: true, maxRetries: 3 }); }
  }
  return checks;
}
if (process.argv[1] && path.relative(process.argv[1], fileURLToPath(import.meta.url)) === '') {
  const synthetic = process.argv.length === 3 && process.argv[2] === '--self-test';
  try {
    if (synthetic) selfTest(checkModes());
    else process.exitCode = benchmark(optionsFor(process.argv.slice(2)));
  } catch (err) { console.error(err.stack); process.exitCode = synthetic ? 1 : 2; }
}
