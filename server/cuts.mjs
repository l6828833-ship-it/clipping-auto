/**
 * Jump cuts: ranges inside a clip that are removed from the export.
 *
 * Cuts are stored as clip-relative seconds, `[{ start, end }]`. Detection
 * works from word timings: dead air between words and stand-alone filler
 * sounds are removed, leaving a short natural pause. Everything else placed on
 * the clip's timeline (captions, framing, text overlays) is shifted to match.
 */

/** Hesitation sounds, compared after stripping punctuation and case. */
const FILLERS = new Set([
  "um", "uh", "uhm", "umm", "er", "erm", "hmm", "mm", "mhm", "ah",
  "euh", "heu", "hum", "bah",
  "اه", "آه", "ااه", "امم", "اممم", "ممم", "اا", "ايه",
]);

const bare = (word) => String(word ?? "").toLowerCase().replace(/[^\p{L}]/gu, "");

/** Sorted, merged, clamped cuts. Tiny cuts are dropped: they only add a click. */
export function normaliseCuts(cuts, duration) {
  const list = (Array.isArray(cuts) ? cuts : [])
    .map((c) => ({ start: Math.max(0, Number(c?.start)), end: Math.min(duration, Number(c?.end)) }))
    .filter((c) => Number.isFinite(c.start) && Number.isFinite(c.end) && c.end - c.start >= 0.12)
    .sort((a, b) => a.start - b.start);
  const merged = [];
  for (const cut of list) {
    const last = merged[merged.length - 1];
    if (last && cut.start <= last.end + 0.05) last.end = Math.max(last.end, cut.end);
    else merged.push({ start: Math.round(cut.start * 1000) / 1000, end: Math.round(cut.end * 1000) / 1000 });
  }
  /* Never cut a clip down to nothing. */
  const removed = merged.reduce((sum, c) => sum + c.end - c.start, 0);
  return duration - removed >= Math.min(3, duration) ? merged : [];
}

export function cutSeconds(cuts) {
  return cuts.reduce((sum, c) => sum + c.end - c.start, 0);
}

/** The parts of `range` that none of `blocks` covers. */
export function subtractRanges(range, blocks) {
  let parts = [{ start: range.start, end: range.end }];
  for (const b of blocks) {
    parts = parts.flatMap((p) => (b.end <= p.start || b.start >= p.end ? [p] : [
      ...(b.start > p.start ? [{ start: p.start, end: b.start }] : []),
      ...(b.end < p.end ? [{ start: b.end, end: p.end }] : []),
    ]));
  }
  return parts;
}

const usableWord = (duration) => (w) => Number.isFinite(w.start) && Number.isFinite(w.end) && w.end > w.start && w.end > 0 && w.start < duration;
const total = (ranges) => ranges.reduce((sum, r) => sum + Math.max(0, r.end - r.start), 0);

/**
 * What the sound track says may not be cut: the stretches auto-editor heard
 * something in (`loud`, clip-relative, see server/auto-editor.mjs), less the
 * filler sounds, which are heard but are meant to go.
 *
 * Word timings alone call every gap between two words dead air. A laugh, a
 * gasp, applause or a slammed table sits in exactly such a gap, and is the
 * payoff of the clip. Returns null when the sound cannot tell the two apart:
 * under music or steady noise everything is loud, and the word timings are
 * then the better guide.
 */
export function heardRanges(loud, words, duration) {
  if (!Array.isArray(loud) || !(duration > 0)) return null;
  const ranges = loud
    .map((r) => ({ start: Math.max(0, Number(r?.start)), end: Math.min(duration, Number(r?.end)) }))
    .filter((r) => Number.isFinite(r.start) && Number.isFinite(r.end) && r.end > r.start);
  if (total(ranges) > duration * 0.92) return null;
  const fillers = (words ?? []).filter(usableWord(duration)).filter((w) => FILLERS.has(bare(w.word)))
    .map((w) => ({ start: w.start - 0.05, end: w.end + 0.05 }));
  return ranges.flatMap((r) => subtractRanges(r, fillers)).filter((r) => r.end - r.start >= 0.15);
}

/**
 * Finds pauses and fillers to remove.
 *
 * `words` are `{ word, start, end }` in clip-relative seconds. A pause longer
 * than `minPause` is trimmed so `keepPause` of it remains, split unevenly:
 * more after the previous word (speech tails off) than before the next one.
 *
 * With `loud` (the stretches as loud as speech, from server/auto-editor.mjs)
 * a pause is only cut where nothing that loud happens in it, so a laugh or a
 * gasp between two sentences survives. Without words, `audible` (everything
 * above silence) takes their place: the quiet stretches are the pauses.
 */
export function detectCuts(words, duration, { minPause = 0.6, keepPause = 0.3, edgePause = 0.9, loud = null, audible = null } = {}) {
  const heard = heardRanges(loud, words, duration);
  const spoken = (words ?? [])
    .filter(usableWord(duration))
    .filter((w) => !FILLERS.has(bare(w.word)) && bare(w.word))
    .sort((a, b) => a.start - b.start);
  const after = keepPause * 0.6, before = keepPause * 0.4;
  if (spoken.length < 2) {
    /* No transcript to go by: cut the long silences the sound track shows. */
    const present = heardRanges(audible ?? loud, [], duration);
    if (!present?.length) return [];
    const quiet = subtractRanges({ start: 0, end: duration }, present)
      .filter((q) => q.end - q.start >= Math.max(minPause, 0.8))
      .map((q) => ({ start: q.start === 0 ? 0 : q.start + after, end: q.end >= duration ? duration : q.end - before }));
    return normaliseCuts(quiet, duration);
  }
  const cuts = [];
  /* Silence before the first word and after the last. A little is kept so
   * the clip does not start on a clipped consonant. */
  if (spoken[0].start > edgePause) cuts.push({ start: 0, end: spoken[0].start - 0.2 });
  for (let i = 0; i + 1 < spoken.length; i++) {
    const gapStart = Math.max(0, spoken[i].end);
    const gapEnd = Math.min(duration, spoken[i + 1].start);
    if (gapEnd - gapStart >= minPause) cuts.push({ start: gapStart + after, end: gapEnd - before });
  }
  const last = spoken[spoken.length - 1];
  if (duration - last.end > edgePause) cuts.push({ start: last.end + 0.45, end: duration });
  if (!heard) return normaliseCuts(cuts, duration);
  /* Keep a breath of quiet on each side of what was heard, so a laugh is
   * not cut off at its first and last frame. */
  const guard = heard.map((r) => ({ start: r.start - 0.08, end: r.end + 0.12 }));
  const quietOnly = cuts.flatMap((cut) => subtractRanges(cut, guard)).filter((c) => c.end - c.start >= 0.25);
  return normaliseCuts(quietOnly, duration);
}

/**
 * How many audible moments the sound track saved from the word-based cuts:
 * the number of would-be cuts that were shortened or dropped because
 * something was heard in them.
 */
export function protectedMoments(words, duration, loud, options = {}) {
  const plain = detectCuts(words, duration, { ...options, loud: null });
  const heard = heardRanges(loud, words, duration);
  if (!heard) return 0;
  return plain.filter((cut) => heard.some((r) => Math.min(r.end, cut.end) - Math.max(r.start, cut.start) >= 0.15)).length;
}

/** Maps a time on the original clip to the time after the cuts are removed. */
export function timeAfterCuts(t, cuts) {
  let removed = 0;
  for (const cut of cuts) {
    if (t <= cut.start) break;
    removed += Math.min(t, cut.end) - cut.start;
  }
  return t - removed;
}

/** Shifts timed items onto the cut timeline, dropping any that fall inside a cut. */
export function shiftTimed(items, cuts) {
  if (!cuts.length || !Array.isArray(items)) return items;
  return items
    .map((item) => ({ ...item, start: timeAfterCuts(item.start, cuts), end: timeAfterCuts(item.end, cuts) }))
    .filter((item) => item.end - item.start > 0.02);
}

/** ffmpeg select expression that keeps everything outside the cuts. */
export function keepExpression(cuts, duration) {
  const keep = [];
  let cursor = 0;
  for (const cut of cuts) {
    if (cut.start > cursor) keep.push([cursor, cut.start]);
    cursor = cut.end;
  }
  if (duration > cursor) keep.push([cursor, duration]);
  /* gte/lt rather than between(): between is inclusive at both ends, which
   * would keep one frame from each cut boundary twice over. */
  return keep.map(([a, b]) => `gte(t\\,${a.toFixed(3)})*lt(t\\,${b.toFixed(3)})`).join("+");
}
