import { randomUUID, timingSafeEqual } from "node:crypto";
import { createWriteStream } from "node:fs";
import { rename, rm } from "node:fs/promises";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import express from "express";

const prefix = "/api/internal/youtube-worker";
const maxBytes = 28 * 1024 * 1024;
const jobs = new Map();
let lastPoll = 0;
const IDLE_JOB_MS = 900_000;
/* Two hours, as for a transcription: an hour-long part transcribed on the
 * worker in Auto language takes over an hour. A caller with a longer video
 * passes a longer allowance (`budgetMs`). */
const MAX_JOB_MS = 2 * 3_600_000;

function workerToken() {
  return process.env.CLIP_MAKER_YOUTUBE_WORKER_TOKEN?.trim() || "";
}

/* Stream sites whose links the worker may be sent, besides YouTube video
 * IDs. Only these: the worker runs on someone's own computer and network,
 * and must not be pointed at whatever address a user types. The worker
 * checks the same list (scripts/youtube-worker.mjs). */
const LINK_HOSTS = new Set([
  "kick.com", "www.kick.com", "twitch.tv", "www.twitch.tv", "m.twitch.tv", "clips.twitch.tv",
  /* The recording of a Kick stream, which a channel link is turned into (server/kick.mjs). */
  "stream.kick.com",
]);

/** The link as the worker may fetch it, or null when it is not allowed. */
export function workerLink(url) {
  try {
    const link = new URL(url);
    if (link.protocol !== "https:" || !LINK_HOSTS.has(link.hostname.toLowerCase()) || link.username || link.password || link.port) return null;
    return link.toString();
  } catch {
    return null;
  }
}

/* Whether the polling worker understands link jobs (it says so on /claim);
 * older workers only take YouTube IDs. */
let workerTakesLinksAt = 0;
export function workerTakesLinks() {
  return Date.now() - workerTakesLinksAt <= 60_000;
}
/* The same for looking up a Kick channel's streams ("kick" on /claim). */
let workerListsKickAt = 0;

/**
 * A Kick channel's list of streams, read by the worker. For a server whose
 * own request Kick turns away, which a hosting provider's address can be
 * where the worker's home connection is not. Null when no worker that can do
 * this is polling. The worker takes one job at a time, so behind a long
 * transcription this gives up after 20 seconds.
 */
export function kickListFromWorker(channel, { signal } = {}) {
  signal?.throwIfAborted();
  if (!/^[a-z0-9_-]{2,40}$/.test(channel) || !workerToken() || !polledRecently() || Date.now() - workerListsKickAt > 60_000) return Promise.resolve(null);
  if (jobs.size >= 8) return Promise.resolve(null);
  const id = randomUUID();
  return new Promise((resolve, reject) => {
    const finish = (error, list) => {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", cancel);
      jobs.delete(id);
      if (error) reject(error);
      else resolve(Array.isArray(list) ? list : null);
    };
    const cancel = () => finish(signal.reason);
    const timeout = setTimeout(() => finish(new Error("The download worker was busy.")), 20_000);
    jobs.set(id, { kind: "kick-list", channel, finish, touch: () => {}, state: "waiting" });
    signal?.addEventListener("abort", cancel, { once: true });
    for (const waiter of waiters) if (waiter()) break;
  });
}

/* Workers that ask for it are held open on /claim until a job arrives (up to
 * LONG_POLL_MS), instead of polling every few seconds: the job still starts at
 * once, and the host's request log gets one line per 20 seconds, not eight. */
const LONG_POLL_MS = 20_000;
const waiters = new Set();
const polledRecently = () => waiters.size > 0 || Date.now() - lastPoll <= 20_000;

/** True while the download worker is polling this server. */
export function youtubeWorkerAlive() {
  return Boolean(workerToken()) && polledRecently();
}

/**
 * `transcribe: true` asks the worker to run Whisper on its own machine and
 * send timed words instead of audio (it still sends audio if Whisper fails
 * there). An audio job with a `range` gets only that part of the audio, with
 * word times counted from the start of the range. `onAlive` is called on the
 * worker's periodic sign of life, `onTranscribing(progress)` while it
 * transcribes.
 */
export async function downloadWithYouTubeWorker(videoId, destination, { kind = "audio", range, analysisOnly, language, transcribe = false, onTranscribing, onAlive, signal, sourceUrl, budgetMs } = {}) {
  signal?.throwIfAborted();
  /* `sourceUrl`: a Kick or Twitch link instead of a YouTube ID, for a part's audio only. */
  const link = !videoId && sourceUrl ? workerLink(sourceUrl) : null;
  if (link && !(kind === "audio" && range && workerTakesLinks())) return null;
  if (!(link || /^[A-Za-z0-9_-]{11}$/.test(videoId ?? "")) || !workerToken() || (!polledRecently() && !jobs.size)) return null;
  if ([...jobs.values()].filter((job) => job.kind !== "kick-list").length >= 4) throw new Error("The YouTube download worker is busy. Try again shortly.");

  const id = randomUUID();
  return new Promise((resolve, reject) => {
    /* The worker has 15 minutes between signs of life, and an hour in all.
     * A fixed 15-minute limit failed every long video: transcribing an hour
     * of speech with the large Whisper model takes longer than that, and the
     * worker reports progress the whole time. */
    const started = Date.now();
    const allowed = Math.max(MAX_JOB_MS, Number.isFinite(budgetMs) ? budgetMs : 0);
    let timeout;
    const finish = (error, metadata) => {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", cancel);
      jobs.delete(id);
      if (error) reject(error);
      else resolve(metadata);
    };
    const cancel = () => finish(signal.reason);
    const touch = () => {
      clearTimeout(timeout);
      const left = started + allowed - Date.now();
      timeout = setTimeout(() => finish(new Error("The YouTube download worker timed out.")), Math.max(1_000, Math.min(IDLE_JOB_MS, left)));
    };
    touch();
    jobs.set(id, { videoId: link ? null : videoId, link, destination, kind, range, analysisOnly, language, transcribe: transcribe === true, onTranscribing, onAlive, finish, touch, state: "waiting" });
    signal?.addEventListener("abort", cancel, { once: true });
    /* Hand it straight to a worker that is waiting on /claim. */
    for (const waiter of waiters) if (waiter()) break;
  });
}

/** Claims the oldest waiting job; returns what the worker needs, or null. */
function claimNextJob({ links: takesLinks, kick: listsKick }) {
  for (const [id, job] of jobs) {
    if (job.state !== "waiting" || (job.link && !takesLinks) || (job.kind === "kick-list" && !listsKick)) continue;
    job.state = "claimed";
    if (job.kind === "kick-list") return { id, kind: job.kind, channel: job.channel };
    /* The 15 minutes count from the claim, not from when the job was
     * queued. The worker takes one job at a time, so a job that waited
     * behind others used to expire while it was still being downloaded,
     * and its upload then got a 404. */
    job.touch();
    /* The worker transcribes only when the caller asked for it (a selected
     * range of a YouTube video, see transcribeSource). Otherwise it only
     * supplies the blocked download and Whisper runs in the web container. */
    return {
      id, videoId: job.videoId, ...(job.link ? { url: job.link } : {}),
      kind: job.kind, range: job.range, analysisOnly: job.analysisOnly, language: job.language, transcribe: job.transcribe,
    };
  }
  return null;
}

/**
 * Answers a worker that reports on a job this server does not have. Jobs live
 * in this process's memory, so this means the server restarted after the job
 * was handed out, or the host ran a second instance and sent the request
 * there. The log line says so, because a bare 404 hid both.
 */
const reportedUnknown = new Set();
function unknownJob(req, res) {
  const id = String(req.params.id).slice(0, 36);
  /* Once per job: progress reports would otherwise repeat the line. */
  if (!reportedUnknown.has(id)) {
    if (reportedUnknown.size >= 200) reportedUnknown.clear();
    reportedUnknown.add(id);
    console.warn(`[YouTubeWorker] The worker reported on job ${id}, which this instance does not have `
      + "(the server restarted, or a second instance answered; run exactly one instance).");
  }
  return res.sendStatus(404);
}

export function registerYouTubeWorker(app) {
  app.use(prefix, (req, res, next) => {
    const token = workerToken();
    const expected = Buffer.from(`Bearer ${token}`);
    const received = Buffer.from(req.get("authorization") ?? "");
    if (!token) return res.sendStatus(404);
    if (received.length !== expected.length || !timingSafeEqual(received, expected)) return res.sendStatus(401);
    res.set("Cache-Control", "no-store");
    next();
  });

  app.post(`${prefix}/claim`, (req, res) => {
    lastPoll = Date.now();
    const features = req.get("x-clip-maker-features") ?? "";
    const can = { links: /\blinks\b/.test(features), kick: /\bkick\b/.test(features) };
    if (can.links) workerTakesLinksAt = Date.now();
    if (can.kick) workerListsKickAt = Date.now();
    const job = claimNextJob(can);
    if (job) return res.json(job);
    /* Older workers give up on a request after 10 seconds, so only hold the
     * ones that say how long they will wait. */
    const wait = Math.min(LONG_POLL_MS, Math.max(0, Number(req.get("x-clip-maker-wait")) * 1000 || 0));
    if (wait < 1000) return res.sendStatus(204);
    let timer;
    const done = () => { clearTimeout(timer); waiters.delete(waiter); lastPoll = Date.now(); };
    const waiter = () => {
      if (res.writableEnded || res.destroyed) { done(); return false; }
      const next = claimNextJob(can);
      if (!next) return false;
      done();
      res.json(next);
      return true;
    };
    timer = setTimeout(() => { done(); if (!res.writableEnded && !res.destroyed) res.sendStatus(204); }, wait);
    res.on("close", done);
    waiters.add(waiter);
  });

  app.post(`${prefix}/:id/failed`, (req, res) => {
    const job = jobs.get(req.params.id);
    if (job?.state !== "claimed") return unknownJob(req, res);
    job.finish(new Error("The YouTube download worker couldn’t fetch this video."));
    return res.sendStatus(204);
  });

  app.post(`${prefix}/:id/transcribing`, (req, res) => {
    const job = jobs.get(req.params.id);
    if (job?.state !== "claimed") return unknownJob(req, res);
    if (job.kind !== "audio") return res.sendStatus(404);
    job.touch();
    const progress = Number(req.query.progress);
    job.onTranscribing?.(Number.isFinite(progress) ? Math.min(1, Math.max(0, progress)) : undefined);
    return res.sendStatus(204);
  });

  /* Sent every 30 seconds while the worker has a job. A long download used
   * to look stuck: the transcription gave up after 10 minutes without news
   * while the worker was still fetching the video. */
  app.post(`${prefix}/:id/alive`, (req, res) => {
    const job = jobs.get(req.params.id);
    if (job?.state !== "claimed") return unknownJob(req, res);
    job.touch();
    job.onAlive?.();
    return res.sendStatus(204);
  });

  /* A Kick channel's streams (kickListFromWorker). */
  app.post(`${prefix}/:id/list`, express.json({ limit: "1mb" }), (req, res) => {
    const job = jobs.get(req.params.id);
    if (job?.state !== "claimed") return unknownJob(req, res);
    if (job.kind !== "kick-list" || !Array.isArray(req.body?.list)) return res.sendStatus(400);
    job.finish(null, req.body.list);
    return res.sendStatus(204);
  });

  /* Timed words: about half a megabyte per hour of speech. */
  app.post(`${prefix}/:id/transcript`, express.json({ limit: "16mb" }), (req, res) => {
    const job = jobs.get(req.params.id);
    if (job?.state !== "claimed") return unknownJob(req, res);
    if (job.kind !== "audio") return res.sendStatus(404);
    const { metadata, transcript } = req.body ?? {};
    if (!metadata || typeof transcript?.text !== "string" || !Array.isArray(transcript.words)
      || transcript.words.some(word => typeof word?.word !== "string" || !Number.isFinite(word.start)
        || !Number.isFinite(word.end) || word.start < 0 || word.end <= word.start)) return res.sendStatus(400);
    job.finish(null, { ...metadata, transcript });
    return res.sendStatus(204);
  });

  app.put(`${prefix}/:id/media`, async (req, res) => {
    const job = jobs.get(req.params.id);
    if (job?.state !== "claimed") return unknownJob(req, res);
    if (job.kind === "kick-list") return res.sendStatus(404);
    const expectedBytes = Number(req.get("content-length"));
    const mime = job.kind === "audio" ? "audio/mpeg" : "video/mp4";
    if (!req.is(mime) || !Number.isSafeInteger(expectedBytes) || expectedBytes < 1 || expectedBytes > maxBytes) {
      return res.sendStatus(400);
    }
    job.state = "receiving";
    /* A slow upload gets its own 15 minutes. */
    job.touch();
    const partial = `${job.destination}.partial`;
    let bytes = 0;
    try {
      const metadata = JSON.parse(Buffer.from(req.get("x-clip-maker-video") ?? "", "base64url"));
      await pipeline(req, new Transform({
        transform(chunk, _encoding, callback) {
          bytes += chunk.length;
          callback(bytes > expectedBytes ? new Error("Worker upload exceeded its declared size.") : null, chunk);
        },
      }), createWriteStream(partial, { flags: "wx" }));
      if (bytes !== expectedBytes || jobs.get(req.params.id) !== job) throw new Error("Worker upload expired or was incomplete.");
      await rename(partial, job.destination);
      job.finish(null, metadata);
      return res.sendStatus(204);
    } catch {
      if (jobs.get(req.params.id) === job) job.finish(new Error("The YouTube download worker couldn’t upload the media."));
      if (!res.destroyed) return res.sendStatus(400);
    } finally {
      await rm(partial, { force: true }).catch(() => {});
    }
  });
}
