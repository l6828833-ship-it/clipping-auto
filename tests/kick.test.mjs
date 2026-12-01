/**
 * A Kick channel link (kick.com/name) stands for the stream the channel has
 * on air. The server turns it into that stream's recording, which Kick writes
 * while the stream runs, and the rest of the app works on the recording.
 */
import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import express from "express";

process.env.DOTENV_CONFIG_PATH = "/dev/null";
process.env.OAUTH_SERVER_URL = "https://oauth.test";
process.env.CLIP_MAKER_YOUTUBE_WORKER_TOKEN = "fixture-token";

const { kickChannel, kickRecording, kickRecordingName } = await import("../shared/kick.mjs");
const { findKickStream, pickKickStream, kickLanguage, KickError } = await import("../server/kick.mjs");
const { kickListFromWorker, registerYouTubeWorker, workerLink } = await import("../server/youtube-worker.mjs");
const { appRouter } = await import("../dist/index.js");
const caller = appRouter.createCaller({ user: { id: 1 } });

const RECORDING = "https://stream.kick.com/3c81249a5ce0/ivs/v1/196233775518/3urq68axyDFS/2026/11/30/22/29/qr3jyagpaoqi/media/hls/master.m3u8";
const EARLIER = "https://stream.kick.com/3c81249a5ce0/ivs/v1/196233775518/3urq68axyDFS/2026/11/26/22/1/PK7zBHpSe7dE/media/hls/master.m3u8";
/* Kick's list as it answers while a channel is on air: newest first. */
const onAir = [
  { id: 2, is_live: true, session_title: " DIVA IS ON ", start_time: "2026-11-30 22:29:05", created_at: "2026-11-30 22:29:08", duration: 0, language: "Arabic", source: RECORDING },
  { id: 1, is_live: false, session_title: "Earlier", start_time: "2026-11-26 22:01:25", duration: 13177000, language: "Arabic", source: EARLIER },
];
const NOW = Date.UTC(2026, 10, 30, 23, 29, 5);

test("a channel's page is told from a video, a clip and the site's own pages", () => {
  assert.equal(kickChannel("https://kick.com/777diva"), "777diva");
  assert.equal(kickChannel(" https://www.kick.com/777Diva/ "), "777diva");
  assert.equal(kickChannel("https://kick.com/some_name/videos?sort=date"), "some_name");
  for (const other of [
    "https://kick.com/777diva/videos/01a22e93-7368-7e64-ba38-2cddf5a7cc9e",
    "https://kick.com/777diva/clips/clip_01ABC",
    "https://kick.com/777diva/about",
    "https://kick.com/categories", "https://kick.com/browse", "https://kick.com/",
    "http://kick.com/777diva", "https://kick.com.example.org/777diva", "https://user@kick.com/777diva",
    "https://www.youtube.com/watch?v=dQw4w9WgXcQ", "not a link", "",
  ]) assert.equal(kickChannel(other), null, other);
});

test("a recording is recognised and named after the minute its stream began", () => {
  const recording = kickRecording(`${RECORDING}?x=1#y`);
  assert.equal(recording.url, RECORDING);
  assert.equal(recording.startedAt, Date.UTC(2026, 10, 30, 22, 29));
  assert.equal(kickRecordingName(recording.startedAt), "Kick stream, 2026-11-30 22:29");
  assert.equal(kickRecordingName(null), "Kick stream");
  assert.equal(kickRecording("https://stream.kick.com/other/path/playlist.m3u8"), null);
  assert.equal(kickRecording(RECORDING.replace("stream.kick.com", "stream.kick.com.example.org")), null);
  assert.equal(kickRecording("https://kick.com/777diva"), null);
  /* The download worker may fetch it, like a Kick video link. */
  assert.equal(workerLink(RECORDING), RECORDING);
});

test("the stream on air is chosen, with how long it has run", () => {
  assert.deepEqual(pickKickStream(onAir, "777diva", NOW), {
    url: RECORDING, live: true, title: "DIVA IS ON", channel: "777diva",
    startedAt: Date.UTC(2026, 10, 30, 22, 29, 5), seconds: 3600, language: "ar",
  });
});

test("with nothing on air, the last stream that has a recording", () => {
  const offline = [{ ...onAir[0], is_live: false, source: null, duration: 5000 }, onAir[1]];
  const last = pickKickStream(offline, "777diva", NOW);
  assert.equal(last.live, false);
  assert.equal(last.url, EARLIER);
  assert.equal(last.seconds, 13177);
  assert.equal(pickKickStream([], "777diva"), null);
  assert.equal(pickKickStream({ message: "nope" }, "777diva"), null);
  /* A recording address that is not Kick's is never followed. */
  assert.equal(pickKickStream([{ is_live: true, source: "https://example.org/media/hls/master.m3u8" }], "777diva"), null);
  assert.equal(kickLanguage("English"), "en");
  assert.equal(kickLanguage("Klingon"), "auto");
});

test("the list is read from Kick, and through the worker when Kick turns the server away", async () => {
  const asked = [];
  const answers = (status, body) => async (url) => { asked.push(String(url)); return Response.json(body, { status }); };
  const found = await findKickStream("777diva", { fetch: answers(200, onAir), now: NOW });
  assert.equal(found.url, RECORDING);
  assert.deepEqual(asked, ["https://kick.com/api/v2/channels/777diva/videos"]);

  const viaWorker = await findKickStream("777diva", { fetch: answers(403, {}), fromWorker: async () => onAir, now: NOW });
  assert.equal(viaWorker.live, true);

  await assert.rejects(findKickStream("777diva", { fetch: answers(403, {}), fromWorker: async () => null }),
    (error) => error instanceof KickError && /turned this server away/.test(error.message));
  await assert.rejects(findKickStream("nobody", { fetch: answers(404, {}), fromWorker: async () => onAir }),
    (error) => error instanceof KickError && /no channel called/.test(error.message));
  await assert.rejects(findKickStream("777diva", { fetch: answers(200, []) }),
    (error) => error instanceof KickError && /no stream that can be opened/.test(error.message));
  await assert.rejects(findKickStream("../../etc", { fetch: answers(200, onAir) }), KickError);
});

test("the page gets the stream for a channel link, and nothing for other links", async (t) => {
  t.mock.method(globalThis, "fetch", async (url) => {
    assert.equal(String(url), "https://kick.com/api/v2/channels/fixturechannel/videos");
    return Response.json(onAir);
  });
  const stream = await caller.extract.kickStream({ url: "https://kick.com/FixtureChannel" });
  assert.equal(stream.url, RECORDING);
  assert.equal(stream.live, true);
  assert.equal(stream.channel, "fixturechannel");
  assert.equal(await caller.extract.kickStream({ url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" }), null);
  /* The recording plays in the browser as it is: no lookup, no yt-dlp. */
  assert.deepEqual(await caller.extract.previewStream({ url: RECORDING }), { url: RECORDING, duration: 0, hls: true });
});

test("a channel that cannot be found is refused in words, and a channel link is never transcribed as a video", async (t) => {
  t.mock.method(globalThis, "fetch", async () => Response.json({}, { status: 404 }));
  await assert.rejects(caller.extract.kickStream({ url: "https://kick.com/missingchannel" }),
    (error) => error.code === "BAD_REQUEST" && /no channel called “missingchannel”/.test(error.message));
  await assert.rejects(caller.extract.transcribe({ url: "https://kick.com/missingchannel", language: "auto" }),
    (error) => error.code === "BAD_REQUEST" && /Kick channel, not a video/.test(error.message));
});

test("a worker that says it can looks a channel up for the server", async (t) => {
  const app = express();
  registerYouTubeWorker(app);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}/api/internal/youtube-worker`;
  const worker = (path, { features, ...init } = {}) => fetch(`${base}/${path}`, {
    method: "POST", ...init,
    headers: { Authorization: "Bearer fixture-token", ...(features ? { "X-Clip-Maker-Features": features } : {}), ...init.headers },
  });

  /* Nobody who can do it has polled: the server does not wait. */
  assert.equal(await kickListFromWorker("777diva"), null);
  assert.equal((await worker("claim", { features: "links" })).status, 204);
  assert.equal(await kickListFromWorker("777diva"), null);

  assert.equal((await worker("claim", { features: "links kick" })).status, 204);
  const asked = kickListFromWorker("777diva");
  /* A worker that only takes links is not handed the lookup. */
  assert.equal((await worker("claim", { features: "links" })).status, 204);
  const job = await (await worker("claim", { features: "links kick" })).json();
  assert.deepEqual({ kind: job.kind, channel: job.channel }, { kind: "kick-list", channel: "777diva" });
  /* It is not a download: no media is accepted for it. */
  assert.equal((await worker(`${job.id}/media`, { method: "PUT", body: "x", headers: { "Content-Type": "video/mp4" } })).status, 404);
  const sent = await worker(`${job.id}/list`, { body: JSON.stringify({ list: onAir }), headers: { "Content-Type": "application/json" } });
  assert.equal(sent.status, 204);
  assert.deepEqual(await asked, onAir);

  /* A worker that fails says so, and the server stops waiting at once. */
  const refused = assert.rejects(kickListFromWorker("777diva"), /couldn’t fetch/);
  const next = await (await worker("claim", { features: "links kick" })).json();
  assert.equal((await worker(`${next.id}/failed`)).status, 204);
  await refused;
});
