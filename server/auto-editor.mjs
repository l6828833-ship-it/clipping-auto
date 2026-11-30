/**
 * auto-editor as the app's ears.
 *
 * Everything the app knew about a video's sound came from its transcript,
 * and a transcript only holds words. auto-editor (github.com/WyattBlue/
 * auto-editor) measures how loud the sound track is, thirty times a second,
 * in a fraction of a second per minute of video. From that curve this module
 * works out where something is heard and where it is really quiet:
 *
 *   - the clip picker learns where people laughed or clapped between the
 *     words (server/highlights.mjs, `soundEvents`), and
 *   - jump cuts only remove a pause when the sound agrees it is one
 *     (server/cuts.mjs, `detectCuts`).
 *
 * Only `auto-editor levels` is used. The app renders its own cuts, so
 * auto-editor never touches the picture. The binary is optional: without it
 * every function here answers null and the callers carry on from words alone.
 *
 * CLIP_MAKER_AUTO_EDITOR  path of the binary; "0" turns this off. Default:
 *                         .venv-whisperx/bin/auto-editor in the project,
 *                         then next to WHISPER_PYTHON, then PATH.
 */
import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

/** Loudness readings per second asked of `auto-editor levels`. */
export const TIMEBASE = 30;

let located;

/** The auto-editor binary to run, or null when there is none. Looked up once. */
export function findAutoEditor() {
  located ??= (async () => {
    const chosen = process.env.CLIP_MAKER_AUTO_EDITOR?.trim();
    if (chosen === "0") return null;
    const python = process.env.WHISPER_PYTHON?.trim().replace(/^'(.*)'$/, "$1");
    const candidates = chosen ? [chosen] : [
      path.join(process.cwd(), ".venv-whisperx", "bin", "auto-editor"),
      ...(python && path.isAbsolute(python) ? [path.join(path.dirname(python), "auto-editor")] : []),
      "auto-editor",
    ];
    for (const candidate of candidates) {
      try {
        const { stdout } = await run(candidate, ["--version"], { timeout: 10_000, maxBuffer: 64 * 1024 });
        if (/\d+\.\d+/.test(stdout)) return candidate;
      } catch { /* Not here; try the next place. */ }
    }
    return null;
  })();
  return located;
}

/** Forget where auto-editor was found (tests change the setting). */
export function resetAutoEditor() {
  located = undefined;
  runs.clear();
}

/**
 * The numbers `auto-editor levels` prints: a line "@start", then one reading
 * per line, each the loudest sample of its 1/30 s as a share of full scale.
 */
export function parseLevels(stdout) {
  const lines = String(stdout ?? "").split(/\r?\n/);
  const from = lines.findIndex((line) => line.trim() === "@start");
  if (from < 0) return [];
  const levels = [];
  for (let i = from + 1; i < lines.length; i++) {
    const text = lines[i].trim();
    if (!text) continue;
    const value = Number(text);
    if (!Number.isFinite(value)) break;
    levels.push(Math.max(0, value));
  }
  return levels;
}

/**
 * Where "quiet" and "loud" lie for this recording.
 *
 * auto-editor's own default calls anything above 4% of full scale sound.
 * That fits a clean studio voice and fails most real video: with a music bed
 * or room noise nothing ever drops below it, and on a quiet phone recording
 * the voice barely rises above it. So the thresholds are placed between the
 * recording's own floor (its quietest tenth) and its voice (its loudest
 * twentieth):
 *
 *   quietAt  below this is silence: a pause that can be cut
 *   loudAt   above this is as loud as speech: a laugh, applause, a shout
 *
 * Returns null when the sound track has no such contrast (silence, or one
 * steady level throughout), because then loudness says nothing.
 */
export function soundProfile(levels) {
  if (!levels?.length) return null;
  const sorted = [...levels].sort((a, b) => a - b);
  const at = (q) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))];
  const floor = at(0.1), voice = at(0.95);
  if (!(voice >= 0.01) || voice < floor * 2) return null;
  const quietAt = Math.min(voice * 0.4, Math.max(voice * 0.12, floor * 2));
  return { floor, voice, quietAt, loudAt: Math.max(quietAt, voice * 0.5) };
}

/**
 * The stretches of `levels` at or above `threshold`, in seconds from the
 * reading `from`. Dips shorter than `minGap` are bridged (speech drops for an
 * instant between syllables) and blips shorter than `minLength` are dropped,
 * the same smoothing auto-editor applies to its own cuts.
 */
export function rangesAbove(levels, threshold, { from = 0, to = levels.length, timebase = TIMEBASE, minGap = 0.2, minLength = 0.1 } = {}) {
  const first = Math.max(0, Math.floor(from)), last = Math.min(levels.length, Math.ceil(to));
  const ranges = [];
  let open = -1;
  for (let i = first; i <= last; i++) {
    const on = i < last && levels[i] >= threshold;
    if (on && open < 0) open = i;
    if (!on && open >= 0) {
      const start = (open - first) / timebase, end = (i - first) / timebase;
      const previous = ranges[ranges.length - 1];
      if (previous && start - previous.end < minGap) previous.end = end;
      else ranges.push({ start, end });
      open = -1;
    }
  }
  const round = (n) => Math.round(n * 1000) / 1000;
  return ranges.filter((r) => r.end - r.start >= minLength).map((r) => ({ start: round(r.start), end: round(r.end) }));
}

/* The curve of a file is the same every time it is asked for, and it is
 * asked for by the clip picker and then by each clip that is tightened. */
const runs = new Map();

/** The loudness curve of a media file, or null when it cannot be measured. */
export async function soundLevels(file, { timeout = 60_000, signal } = {}) {
  const binary = await findAutoEditor();
  if (!binary) return null;
  const info = await stat(file).catch(() => null);
  if (!info?.isFile()) return null;
  const key = `${file}:${info.size}:${info.mtimeMs}`;
  let job = runs.get(key);
  if (!job) {
    job = run(binary, ["levels", file, "--edit", "audio", "--timebase", String(TIMEBASE)],
      { timeout: Math.max(1000, timeout), maxBuffer: 64 * 1024 * 1024, signal, killSignal: "SIGKILL" })
      .then(({ stdout }) => {
        const levels = parseLevels(stdout);
        return levels.length ? levels : null;
      });
    if (runs.size >= 12) runs.delete(runs.keys().next().value);
    runs.set(key, job);
    /* A failure (no audio stream, a timeout) is not remembered. */
    job.catch(() => runs.delete(key));
  }
  return job.catch((error) => {
    console.warn(`[Sound] auto-editor could not read ${path.basename(file)}: ${String(error?.stderr || error?.message || error).slice(0, 200)}`);
    return null;
  });
}

/**
 * What can be heard in `duration` seconds of `file` from `offset`:
 *
 *   { loud: [{ start, end }], audible: [{ start, end }], profile }
 *
 * with times counted from `offset`. `audible` is everything above silence;
 * `loud` is the part of it as loud as the speech. The thresholds come from
 * the whole file, so one clip of non-stop talking is judged against the
 * recording it was cut from. Null when auto-editor is missing or the sound
 * track has nothing to tell.
 */
export async function soundActivity({ file, offset = 0, duration, timeout, signal }) {
  const levels = await soundLevels(file, { timeout, signal });
  const profile = soundProfile(levels);
  if (!profile) return null;
  const from = Math.max(0, Math.round(offset * TIMEBASE));
  const to = duration > 0 ? Math.min(levels.length, Math.round((offset + duration) * TIMEBASE)) : levels.length;
  if (to - from < TIMEBASE) return null;
  return {
    loud: rangesAbove(levels, profile.loudAt, { from, to }),
    audible: rangesAbove(levels, profile.quietAt, { from, to }),
    profile,
  };
}
