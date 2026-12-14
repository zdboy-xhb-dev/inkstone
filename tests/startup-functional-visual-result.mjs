function interval(valid, lower, upper, measured) {
  if (valid !== true || !Number.isFinite(lower) || !Number.isFinite(upper) || lower < 0 ||
      lower > upper || upper !== measured) return null;
  return { lower, upper, pass50: upper <= 50 ? true : lower > 50 ? false : null };
}

// The startup hint and the editor are different measurements. UIA is checked
// after settling, so it only provides an upper bound for the fixture and focus.
export function classifyProbe(metrics, { status, timedOut, code, events, typing, expectEarly, capture, evidence }) {
  const early = interval(metrics.earlyFirstFeedbackValid, metrics.earlyFirstFeedbackLowerMs,
    metrics.earlyFirstFeedbackUpperMs, metrics.earlyFirstFeedbackMs);
  const first = interval(metrics.firstFeedbackValid, metrics.firstFeedbackLowerMs,
    metrics.firstFeedbackUpperMs, metrics.firstFeedbackMs);
  // Keep observed stage intervals available even when an occlusion, a missing
  // handoff or a later failure invalidates the run as a whole.
  const earlyGap = metrics.earlyClosed || metrics.earlyOccluded || metrics.earlyDisappeared ||
    events.some(({ event, stage, blocked }) => ['early-gone', 'early-hidden', 'early-baseline-unavailable',
      'early-content-lost', 'early-occluded', 'handoff-unverified'].includes(event) || (event === 'sample' && stage === 'early' && blocked));
  const handoff = !earlyGap && (!expectEarly || (!!early && metrics.handoffObserved === true &&
    Number.isFinite(metrics.handoffGapMs) && metrics.handoffGapMs >= 0));
  const mainGap = metrics.mainOccluded || events.some(({ event, stage, blocked }) =>
    ['occluded', 'interrupted', 'main-hidden-after-show', 'main-content-lost', 'foreground-lost'].includes(event) ||
    (event === 'sample' && stage === 'main' && blocked));
  const stable = !!first && metrics.mainPictureValid === true && Number.isFinite(metrics.mainPictureMs) &&
    !mainGap && !metrics.foregroundLost && !metrics.mainDisappeared && !metrics.interrupted;
  const body = stable && metrics.targetBodyValid === true && Number.isFinite(metrics.targetBodyObservedMs);
  const writable = body && metrics.naturalWritableValid === true && Number.isFinite(metrics.naturalWritableObservedMs);
  const closed = metrics.normalClose === true && metrics.exitCode === 0 &&
    !events.some(({ event }) => ['force-kill', 'close-error', 'exited', 'error'].includes(event));
  const usable = status === 'ok' && code === 0 && !timedOut && metrics.processPathVerified === true &&
    handoff && closed && writable && (!typing || (metrics.typingValid === true && metrics.undoRestored === true)) &&
    (capture || evidence.length === 0);
  const observations = [early, first].filter(Boolean);
  const upper = observations.length ? Math.min(...observations.map(item => item.upper)) : null;
  const lower = observations.length ? Math.min(...observations.map(item => item.lower)) : null;
  // Without a sample of an expected earlier surface a late detection cannot
  // prove a miss. Preserve the observed interval for inspection in either case.
  const pass50 = upper === null ? null : upper <= 50 ? true : lower > 50 && (!expectEarly || early) ? false : null;
  return { early, first, handoff, stable, body, writable, closed, usable, lower, upper, pass50 };
}
