/**
 * A full video of any length. "Full video" used to stop at one hour; a
 * three-hour transcript has to get through the real highlight handler, and
 * clips have to come from its last hour as readily as from its first.
 */
import assert from "node:assert/strict";
import test from "node:test";

process.env.DOTENV_CONFIG_PATH = "/dev/null";
process.env.OAUTH_SERVER_URL = "https://oauth.test";
process.env.OPENAI_BASE_URL = "https://analysis.test/v1";
process.env.OPENAI_API_KEY = "fixture";
process.env.OPENAI_MODEL = "fixture-model";

const { appRouter } = await import("../dist/index.js");
const analysis = await import("../shared/analysis-range.mjs");
const caller = appRouter.createCaller({ user: { id: 1 } });

const HOURS = 3;
/* Three words a second for three hours, a sentence every twelve words. */
const words = Array.from({ length: HOURS * 3600 * 3 }, (_, i) => ({
  word: `w${i}${i % 12 === 11 ? "." : ""}`, start: i / 3, end: i / 3 + 0.3,
}));

const reply = (content) => Response.json({ model: "fixture-model", choices: [{ message: { content: JSON.stringify(content) } }] });

test("the one-hour rule for a full video is gone, a part is still an hour at most", () => {
  assert.equal(analysis.MAX_FULL_VIDEO_SECONDS, undefined);
  assert.equal(analysis.MAX_ANALYSIS_RANGE_SECONDS, 3600);
});

test("a three-hour video is searched part by part to its end", async (t) => {
  const parts = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const { messages } = JSON.parse(init.body);
    const system = String(messages[0].content), user = String(messages.at(-1).content);
    if (/senior editor choosing which short clips/.test(system)) {
      const ids = [...user.matchAll(/^#(\d+) /gm)].map((m) => Number(m[1]));
      return reply({ picks: ids.map((id) => ({ id, title: `Clip ${id}`, engagementScore: 90 - id, reason: "It lands." })) });
    }
    const part = /one part of a longer video, from (\d+)s to (\d+)s/.exec(user);
    if (!part) return reply({ reelTitle: "Fixture", highlights: [] });
    const from = Number(part[1]);
    parts.push(from);
    return reply({ highlights: [{ id: 1, title: `From ${from}`, startTime: from + 60, endTime: from + 92, engagementScore: 85, kind: "story" }] });
  });
  const result = await caller.gemini.detectHighlights({
    /* What the page sends along: far past the old 300,000-character limit. */
    transcript: words.map((w) => w.word).join(" ") + " x".repeat(100_000),
    transcriptWords: words, videoDuration: HOURS * 3600, apiKey: "server", autoStyle: false,
  });
  assert.ok(parts.length >= 6, `searched in ${parts.length} parts`);
  assert.ok(Math.max(...parts) > 2 * 3600, "the last hour was searched");
  assert.ok(result.highlights.length >= 6, `${result.highlights.length} clips`);
  assert.ok(result.highlights.some((h) => h.startTime > 2 * 3600), "a clip from the last hour");
  assert.ok(result.highlights.some((h) => h.startTime < 3600), "a clip from the first hour");
  for (const h of result.highlights) assert.ok(h.endTime <= HOURS * 3600 && h.endTime - h.startTime >= 18);
});
