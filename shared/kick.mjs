/**
 * Kick links, as the page and the server both read them.
 *
 * A link to one past stream or one clip (kick.com/name/videos/..., /clips/...)
 * is an ordinary video link: yt-dlp opens it. Two other kinds need the app:
 *
 *   - a channel's own page (kick.com/name). There is no video at that
 *     address, only whatever the channel is streaming now. The server looks
 *     up the stream's recording (server/kick.mjs) and the rest of the app
 *     works on that.
 *   - that recording: a playlist on Kick's video host. Kick writes it while
 *     the stream is still running, about a minute behind, so a stream can be
 *     clipped before it ends. It carries no title of its own.
 */

/* Pages of the site itself, which are not channels. */
const NOT_CHANNELS = new Set([
  "api", "auth", "browse", "categories", "category", "clips", "dashboard", "following", "login", "search", "settings",
  "signup", "subscriptions", "transactions", "video", "videos",
]);

function parse(url) {
  try {
    const link = new URL(String(url ?? "").trim());
    return link.protocol === "https:" && !link.username && !link.password && !link.port ? link : null;
  } catch {
    return null;
  }
}

/**
 * The channel's name when `url` is a Kick channel's page (or its list of
 * videos), null for everything else, a single video or clip included.
 */
export function kickChannel(url) {
  const link = parse(url);
  if (!link || !/^(?:www\.|m\.)?kick\.com$/i.test(link.hostname)) return null;
  const [name, tab, ...rest] = link.pathname.split("/").filter(Boolean);
  if (!name || rest.length || (tab && tab.toLowerCase() !== "videos")) return null;
  const channel = name.toLowerCase();
  return /^[a-z0-9_-]{2,40}$/.test(channel) && !NOT_CHANNELS.has(channel) ? channel : null;
}

/**
 * `{ url, startedAt }` when `url` is the recording of a Kick stream.
 * `startedAt` (milliseconds, or null) is read from the address, which holds
 * the minute the stream began: .../2026/11/30/22/29/<id>/media/hls/master.m3u8
 */
export function kickRecording(url) {
  const link = parse(url);
  if (!link || link.hostname.toLowerCase() !== "stream.kick.com" || !/\/media\/hls\/master\.m3u8$/.test(link.pathname)) return null;
  const at = /\/(\d{4})\/(\d{1,2})\/(\d{1,2})\/(\d{1,2})\/(\d{1,2})\/[^/]+\/media\/hls\/master\.m3u8$/.exec(link.pathname);
  const started = at ? Date.UTC(Number(at[1]), Number(at[2]) - 1, Number(at[3]), Number(at[4]), Number(at[5])) : NaN;
  link.search = "";
  link.hash = "";
  return { url: link.toString(), startedAt: Number.isFinite(started) ? started : null };
}

/** What a recording is called when nobody said: "Kick stream, 2026-11-30 22:29". */
export function kickRecordingName(startedAt) {
  if (!Number.isFinite(startedAt)) return "Kick stream";
  return `Kick stream, ${new Date(startedAt).toISOString().slice(0, 16).replace("T", " ")}`;
}
