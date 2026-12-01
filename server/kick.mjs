/**
 * Finding the stream behind a Kick channel link.
 *
 * kick.com/name is not a video. Kick lists a channel's streams, newest first,
 * at a public address, and each entry names the recording of that stream: a
 * playlist that is written while the stream is still on air. So a channel
 * link becomes "the stream in progress, as far as it has got", or the
 * channel's last stream when nothing is on air.
 *
 * The list is asked for as any page would ask. A hosting provider's address
 * may be turned away by Kick where a home connection is not; then the
 * download worker, which runs on such a connection, asks instead
 * (`fromWorker`).
 */
import { kickRecording } from "../shared/kick.mjs";

/** Kick names a stream's language in English ("Arabic"); the app wants "ar". */
const LANGUAGE_CODES = (() => {
  const names = new Intl.DisplayNames(["en"], { type: "language" });
  const codes = ["ar", "bg", "bn", "ca", "cs", "da", "de", "el", "en", "es", "fa", "fi", "fr", "he", "hi", "hr", "hu", "id",
    "it", "ja", "ko", "ms", "nl", "no", "pl", "pt", "ro", "ru", "sk", "sr", "sv", "th", "tl", "tr", "uk", "ur", "vi", "zh"];
  return new Map(codes.map((code) => [String(names.of(code)).toLowerCase(), code]));
})();

export function kickLanguage(name) {
  return LANGUAGE_CODES.get(String(name ?? "").trim().toLowerCase()) ?? "auto";
}

/** "2026-11-30 22:29:05", which Kick means as UTC, in milliseconds. */
function kickTime(value) {
  const text = String(value ?? "").trim();
  if (!/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}/.test(text)) return null;
  const at = Date.parse(`${text.slice(0, 19).replace(" ", "T")}Z`);
  return Number.isFinite(at) ? at : null;
}

export class KickError extends Error {}

/**
 * The stream to clip, out of Kick's list of a channel's streams:
 *
 *   { url, live, title, channel, startedAt, seconds, language }
 *
 * `url` is the recording. `seconds` is how much of it there is: for a stream
 * still on air, the time since it began (the recording follows about a minute
 * behind). The stream on air wins; without one, the newest that has a
 * recording. Null when the list holds nothing to open.
 */
export function pickKickStream(list, channel, now = Date.now()) {
  const streams = (Array.isArray(list) ? list : []).flatMap((entry) => {
    const recording = kickRecording(entry?.source);
    if (!recording) return [];
    const startedAt = kickTime(entry.start_time) ?? kickTime(entry.created_at) ?? recording.startedAt;
    const live = entry.is_live === true;
    const length = Number(entry.duration) / 1000;
    return [{
      url: recording.url,
      live,
      title: String(entry.session_title ?? "").trim().slice(0, 300),
      channel,
      startedAt,
      seconds: live ? (startedAt ? Math.max(0, Math.round((now - startedAt) / 1000)) : 0)
        : Number.isFinite(length) && length > 0 ? Math.round(length) : 0,
      language: kickLanguage(entry.language),
    }];
  });
  return streams.find((stream) => stream.live) ?? streams[0] ?? null;
}

/**
 * Looks up `channel`'s stream. `fromWorker(channel)` is tried when Kick turns
 * this server away; it resolves to the same list, or to null.
 */
export async function findKickStream(channel, { fetch = globalThis.fetch, fromWorker, signal, now = Date.now() } = {}) {
  if (!/^[a-z0-9_-]{2,40}$/.test(channel)) throw new KickError("That is not a Kick channel link.");
  const timeout = AbortSignal.timeout(15_000);
  let list;
  let status = 0;
  try {
    const response = await fetch(`https://kick.com/api/v2/channels/${channel}/videos`, {
      headers: { Accept: "application/json" }, redirect: "error", signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    status = response.status;
    if (response.ok) list = await response.json();
  } catch (error) {
    signal?.throwIfAborted();
    console.warn(`[Kick] The list of streams for ${channel} could not be read: ${String(error?.message ?? error).slice(0, 160)}`);
  }
  if (status === 404) throw new KickError(`Kick has no channel called “${channel}”. Check the link.`);
  if (!Array.isArray(list) && fromWorker) {
    list = await fromWorker(channel).catch((error) => {
      signal?.throwIfAborted();
      console.warn(`[Kick] The download worker could not read the list either: ${String(error?.message ?? error).slice(0, 160)}`);
      return null;
    });
  }
  if (!Array.isArray(list)) {
    throw new KickError(status === 403 || status === 429
      ? "Kick turned this server away when it asked for the channel’s streams. Open the channel’s Videos tab on Kick and paste the link of the stream itself."
      : "Kick didn’t answer about this channel. Try again in a moment.");
  }
  const stream = pickKickStream(list, channel, now);
  if (!stream) {
    throw new KickError(`“${channel}” has no stream that can be opened: nothing is being recorded now and Kick keeps no past stream for it.`);
  }
  return stream;
}
