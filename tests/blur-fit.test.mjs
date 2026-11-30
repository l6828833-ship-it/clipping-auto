/**
 * The blurred backdrop: a section marked `fit: "blur"` shows the whole frame
 * on a blurred copy of itself instead of a crop.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

process.env.DOTENV_CONFIG_PATH = "/dev/null";
process.env.OAUTH_SERVER_URL = "https://oauth.test";
const scratch = await mkdtemp(path.join(os.tmpdir(), "blur-fit-"));
process.env.CLIP_MAKER_DATA_DIR = path.join(scratch, "data");
test.after(() => rm(scratch, { recursive: true, force: true }));

const { buildCropFilter, normaliseSegments, renderClipFromHostedNow } = await import("../dist/index.js");
const centre = { zoom: 1, offsetX: 0, offsetY: 0 };

test("a 16:9 picture sits at 42% of the height on a blurred copy of itself", () => {
  const graph = buildCropFilter({ ...centre, fit: "blur" }, 1920, 1080);
  /* One input, one output: it can stand wherever a crop chain stands. */
  assert.match(graph, /^split=2\[bfs\]\[bfp\];/);
  assert.match(graph, /\[bfs\]scale=270:480:force_original_aspect_ratio=increase[^;]*,crop=270:480,gblur=sigma=\d+,scale=1080:1920/);
  /* 806 px tall: its width (1432) no longer fits, so the sides are cut. */
  assert.match(graph, /\[bfp\]scale=1432:806:flags=lanczos,crop=1080:806\[bff\]/);
  assert.match(graph, /\[bfb\]\[bff\]overlay=0:557,setsar=1$/);
});

test("a squarer picture keeps its full width", () => {
  const graph = buildCropFilter({ ...centre, fit: "blur" }, 1080, 1080);
  assert.match(graph, /\[bfp\]scale=1080:1080:flags=lanczos\[bff\]/);
  assert.match(graph, /overlay=0:420,setsar=1$/);
});

test("each stretch of a clip gets labels of its own", () => {
  const first = buildCropFilter({ ...centre, fit: "blur" }, 1920, 1080, 0);
  const second = buildCropFilter({ ...centre, fit: "blur" }, 1920, 1080, 7);
  assert.match(first, /\[bf0s\]/);
  assert.match(second, /\[bf7s\]/);
  assert.doesNotMatch(second, /\[bf0/);
});

test("a vertical source, and a section not marked, are cropped as before", () => {
  const plain = buildCropFilter(centre, 1920, 1080);
  assert.doesNotMatch(plain, /gblur|split/);
  assert.match(plain, /^crop=/);
  /* Already as narrow as the frame: there is nothing to put a backdrop behind. */
  assert.equal(buildCropFilter({ ...centre, fit: "blur" }, 1080, 1920), buildCropFilter(centre, 1080, 1920));
  /* Source size unknown: the safe crop, never a broken graph. */
  assert.doesNotMatch(buildCropFilter({ ...centre, fit: "blur" }), /gblur/);
});

test("the mark survives being laid out on the clip, and the gaps around it stay crops", () => {
  const segments = normaliseSegments([{ start: 2, end: 5, ...centre, fit: "blur" }], 8, centre);
  assert.deepEqual(segments.map((s) => [s.start, s.end, s.fit]), [[0, 2, undefined], [2, 5, "blur"], [5, 8, undefined]]);
  /* Anything else in that field is dropped. */
  assert.equal(normaliseSegments([{ start: 0, end: 8, ...centre, fit: "stretch" }], 8, centre)[0].fit, undefined);
});

/* A real render, where there is an ffmpeg to do it with. */
const ffmpeg = process.env.CLIP_MAKER_FFMPEG;
test("a clip with crop and backdrop stretches renders at full size", { skip: !(ffmpeg && existsSync(ffmpeg)) && "set CLIP_MAKER_FFMPEG to run" }, async () => {
  const run = promisify(execFile);
  const source = path.join(scratch, "source.mp4");
  await run(ffmpeg, ["-nostdin", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=30", "-f", "lavfi", "-i", "sine=frequency=330",
    "-t", "6", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-y", source]);
  const render = (clipId, extra) => renderClipFromHostedNow({ clipId, hostedPath: source, startTime: 0, endTime: 6, crop: centre, ...extra });
  const probe = async (file) => {
    const { stderr } = await run(ffmpeg, ["-hide_banner", "-i", file], {}).catch((error) => error);
    return { size: /, (\d+x\d+)/.exec(stderr)?.[1], seconds: (([, h, m, s]) => h * 3600 + m * 60 + Number(s))(/Duration: (\d+):(\d+):([\d.]+)/.exec(stderr)) };
  };
  /* One stretch for the whole clip: a plain -vf chain. */
  const whole = await render(1, { segments: [{ start: 0, end: 6, ...centre, fit: "blur" }] });
  /* Crop, backdrop, crop, backdrop, with a jump cut inside the first backdrop. */
  const mixed = await render(2, {
    cuts: [{ start: 2, end: 3 }],
    segments: [{ start: 0, end: 1.5, ...centre, offsetX: 0.4 }, { start: 1.5, end: 3.5, ...centre, fit: "blur" },
      { start: 3.5, end: 4.5, ...centre }, { start: 4.5, end: 6, ...centre, fit: "blur" }],
  });
  const dir = path.join(process.env.CLIP_MAKER_DATA_DIR, "clips");
  assert.deepEqual(await probe(path.join(dir, whole.fileName)), { size: "1080x1920", seconds: 6 });
  const cut = await probe(path.join(dir, mixed.fileName));
  assert.equal(cut.size, "1080x1920");
  assert.ok(Math.abs(cut.seconds - 5) < 0.1, `one second cut out: ${cut.seconds}`);
  assert.notEqual(whole.fileName, (await render(3, { segments: [] })).fileName.replace("clip-3-", "clip-1-"), "the backdrop is part of the cache key");
});
