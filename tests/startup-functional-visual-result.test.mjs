import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyProbe } from './startup-functional-visual-result.mjs';

const complete = {
  processPathVerified: true, normalClose: true, exitCode: 0, handoffObserved: true, handoffGapMs: 3,
  earlyFirstFeedbackValid: true, earlyFirstFeedbackLowerMs: 20, earlyFirstFeedbackUpperMs: 32, earlyFirstFeedbackMs: 32,
  firstFeedbackValid: true, firstFeedbackLowerMs: 200, firstFeedbackUpperMs: 220, firstFeedbackMs: 220,
  mainPictureValid: true, mainPictureMs: 230, targetBodyValid: true, targetBodyObservedMs: 630,
  naturalWritableValid: true, naturalWritableObservedMs: 632,
};
const check = (patch, options) => classifyProbe({ ...complete, ...patch }, {
  status: 'ok', timedOut: false, code: 0, events: [], evidence: [], typing: false, expectEarly: true,
  capture: false, ...options,
});

test('observation is separate from a complete run', () => {
  assert.equal(check().usable, true);
  for (const patch of [{ firstFeedbackValid: false }, { mainPictureValid: false }, { naturalWritableValid: false },
    { normalClose: false }, { exitCode: 1 }, { targetBodyValid: false }, { foregroundLost: true },
    { earlyDisappeared: true }, { mainDisappeared: true }, { interrupted: true }, { processPathVerified: false }]) {
    assert.equal(check(patch).usable, false);
    assert.ok(check(patch).early);
  }
  for (const options of [{ status: 'early-only' }, { status: 'no-main-picture' }, { timedOut: true }, { code: 1 },
    { events: [{ event: 'force-kill' }] }, { typing: true }, { evidence: [{}] }]) {
    assert.equal(check({}, options).usable, false);
  }
});

test('a lost or obscured handoff cannot be completed by later good main pixels', () => {
  for (const patch of [{ earlyClosed: true }, { earlyOccluded: true }, { earlyFirstFeedbackValid: false },
    { handoffGapMs: null }, { handoffGapMs: -1 }, { handoffObserved: false }, { mainOccluded: true }]) {
    assert.equal(check(patch).usable, false);
  }
  for (const event of ['early-gone', 'early-hidden', 'early-occluded', 'occluded', 'main-hidden-after-show', 'handoff-unverified']) {
    assert.equal(check({}, { events: [{ event }] }).usable, false);
  }
  for (const stage of ['early', 'main']) {
    const observed = check({}, { events: [{ event: 'sample', stage, blocked: 'overlay' }] });
    assert.equal(observed.usable, false);
    assert.equal(observed.early.upper, 32);
    assert.equal(observed.first.upper, 220);
  }
  assert.equal(check({}, { events: [{ event: 'early-pending' }] }).usable, true);
});

test('50 ms measured at the two ends of the sampling interval', () => {
  const checkInterval = (lower, upper) => check({ earlyFirstFeedbackLowerMs: lower,
    earlyFirstFeedbackMs: upper, earlyFirstFeedbackUpperMs: upper }).pass50;
  assert.equal(checkInterval(48, 50), true);
  assert.equal(checkInterval(48, 51), null);
  assert.equal(checkInterval(50, 51), null);
  assert.equal(checkInterval(51, 54), false);
  assert.equal(checkInterval(60, 59), null);
  assert.equal(check({ earlyFirstFeedbackValid: false }).pass50, null);
  assert.equal(check({ earlyFirstFeedbackValid: false }, { expectEarly: false }).pass50, false);
});
