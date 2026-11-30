/**
 * Speaker labels from WhisperX, through the real highlight handler: they
 * must reach the model's prompt and survive into the clips it returns.
 */
import assert from "node:assert/strict";
import test from "node:test";

process.env.DOTENV_CONFIG_PATH = "/dev/null";
process.env.OAUTH_SERVER_URL = "https://oauth.test";
process.env.OPENAI_BASE_URL = "https://analysis.test/v1";
process.env.OPENAI_API_KEY = "fixture";
process.env.OPENAI_MODEL = "fixture-model";

const { appRouter } = await import("../dist/index.js");
const caller = appRouter.createCaller({ user: { id: 1 } });

/** Two voices trading four-word lines for 24 seconds. */
const conversation = Array.from({ length: 12 }, (_, line) => Array.from({ length: 4 }, (_, i) => ({
  word: `l${line}w${i}${i === 3 ? "." : ""}`, start: line * 2 + i * 0.4, end: line * 2 + i * 0.4 + 0.35,
  speaker: line % 2 ? "S2" : "S1",
}))).flat();

const reply = (highlights) => Response.json({
  model: "fixture-model",
  choices: [{ message: { content: JSON.stringify({ reelTitle: "Fixture", highlights }) } }],
});

test("a diarized transcript reaches the model as a conversation", async (t) => {
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    requests.push(JSON.parse(init.body));
    return reply([{ id: 1, title: "The exchange", startTime: 0, endTime: 21.6, engagementScore: 90, kind: "debate", evidence: "speech" }]);
  });
  const result = await caller.gemini.detectHighlights({
    transcript: "", transcriptWords: conversation, videoDuration: 24, apiKey: "server", autoStyle: false,
  });
  const [system, user] = requests[0].messages.map((m) => m.content);
  assert.match(system, /SPEAKERS\. Each line starts with the voice that says it/);
  assert.match(user, /^\[0\.0-1\.[56]\] S1: l0w0 l0w1 l0w2 l0w3\.$/m);
  assert.match(user, /^\[2\.0-3\.[56]\] S2: l1w0/m);
  assert.doesNotMatch(system, /SOUND\. A line written/);
  assert.deepEqual(result.signals, { speakers: 2, soundReactions: 0 });
  assert.equal(result.highlights.length, 1);
});

test("one voice, or none, gets the prompt it always had", async (t) => {
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    requests.push(JSON.parse(init.body));
    return reply([{ id: 1, title: "A story", startTime: 0, endTime: 21.6, engagementScore: 90, evidence: "speech" }]);
  });
  const plain = conversation.map(({ speaker, ...word }) => word);
  const result = await caller.gemini.detectHighlights({
    transcript: "", transcriptWords: plain, videoDuration: 24, apiKey: "server", autoStyle: false,
  });
  const [system, user] = requests[0].messages.map((m) => m.content);
  assert.doesNotMatch(system, /SPEAKERS\./);
  assert.doesNotMatch(user, /S1:/);
  assert.equal(result.signals.speakers, 0);
});
