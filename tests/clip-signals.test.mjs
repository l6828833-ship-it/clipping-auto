/**
 * Speaker labels (WhisperX) and sound-track evidence (auto-editor) as they
 * reach the clip picker and the jump cuts.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { parseLevels, rangesAbove, soundProfile } from "../server/auto-editor.mjs";
import { detectCuts, heardRanges, protectedMoments, subtractRanges } from "../server/cuts.mjs";
import {
  buildHighlightPrompts, buildJudgePrompt, formatTimedTranscript, snapHighlights, soundEvents, SOUND_LINE, NOISE_LINE,
} from "../server/highlights.mjs";
import { transcriptLines } from "../shared/lines.mjs";

/** `count` words spoken back to back from `start`, 0.4 s each. */
const say = (start, count, extra = {}) => Array.from({ length: count }, (_, i) => ({
  word: `w${Math.round(start * 10)}_${i}${i === count - 1 ? "." : ""}`, start: start + i * 0.4, end: start + i * 0.4 + 0.35, ...extra,
}));

test("a line never mixes two speakers, and an unlabelled word stays with the voice before it", () => {
  const words = [
    { word: "so", start: 0, end: 0.2, speaker: "S1" },
    { word: "what", start: 0.25, end: 0.5, speaker: "S1" },
    { word: "happened", start: 0.55, end: 1.0 },
    { word: "nothing", start: 1.05, end: 1.5, speaker: "S2" },
    { word: "really", start: 1.55, end: 1.9, speaker: "S2" },
  ];
  const lines = transcriptLines(words);
  assert.deepEqual(lines.map((l) => [l.speaker, l.text]), [["S1", "so what happened"], ["S2", "nothing really"]]);
  /* Words without labels break exactly as before. */
  const plain = transcriptLines(words.map(({ speaker, ...w }) => w));
  assert.equal(plain.length, 1);
  assert.equal(plain[0].speaker, undefined);
});

test("the transcript names speakers only when there are two, and puts sounds in their place", () => {
  const two = transcriptLines([...say(0, 3, { speaker: "S1" }), ...say(1.4, 3, { speaker: "S2" })]);
  const text = formatTimedTranscript(two, { sounds: [{ start: 2.7, end: 4.1, kind: "reaction" }, { start: 30, end: 50, kind: "noise" }] });
  const rows = text.split("\n");
  assert.match(rows[0], /^\[0\.0-1\.[12]\] S1: /);
  assert.match(rows[1], /^\[1\.4-2\.[56]\] S2: /);
  assert.equal(rows[2], `[2.7-4.1] ${SOUND_LINE}`);
  assert.equal(rows[3], `[30.0-50.0] ${NOISE_LINE}`);
  const one = formatTimedTranscript(transcriptLines(say(0, 3, { speaker: "S1" })));
  assert.doesNotMatch(one, /S1:/);
});

test("sound events are the loud stretches with no words in them", () => {
  const words = [...say(0, 5), ...say(6, 5)];           // speech 0-2, silence, speech 6-8
  const loud = [{ start: 0, end: 4.2 }, { start: 5.9, end: 8.1 }, { start: 20, end: 45 }];
  const events = soundEvents(loud, words, { duration: 60 });
  assert.deepEqual(events, [{ start: 2.15, end: 4.2, kind: "reaction" }, { start: 20, end: 45, kind: "noise" }]);
  /* Music under everything says nothing about reactions. */
  assert.deepEqual(soundEvents([{ start: 0, end: 59 }], words, { duration: 60 }), []);
  assert.deepEqual(soundEvents(null, words, { duration: 60 }), []);
});

test("a clip that ends before a heard laugh is carried over it", () => {
  const words = [...say(0, 10), ...say(4.5, 10), ...say(9, 10), ...say(13.5, 10), ...say(22, 10)];
  const laugh = { start: 17.6, end: 20.4, kind: "reaction" };
  const pick = { id: 1, title: "t", startTime: 0, endTime: 17.5, engagementScore: 90, kind: "joke" };
  const [plain] = snapHighlights([pick], words, { videoDuration: 60 });
  const [heard] = snapHighlights([pick], words, { videoDuration: 60, sounds: [laugh] });
  assert.ok(plain.endTime < 19.2, `without the sound track the clip guesses a tail: ${plain.endTime}`);
  assert.equal(plain.soundReaction, undefined);
  assert.ok(heard.endTime >= 20.4 && heard.endTime <= 20.6, `ends after the laugh: ${heard.endTime}`);
  assert.equal(heard.soundReaction, true);
  /* The model was told to end on the sound line: same result, and the next
   * sentence is not pulled in. */
  const [onSound] = snapHighlights([{ ...pick, endTime: 20.4 }], words, { videoDuration: 60, sounds: [laugh] });
  assert.ok(onSound.endTime >= 20.4 && onSound.endTime <= 20.6, `ends after the laugh: ${onSound.endTime}`);
  /* Noise is never treated as a reaction. */
  const [noise] = snapHighlights([pick], words, { videoDuration: 60, sounds: [{ ...laugh, kind: "noise" }] });
  assert.equal(noise.endTime, plain.endTime);
});

test("an insight clip keeps only a short reaction", () => {
  const words = [...say(0, 10), ...say(4.5, 10), ...say(9, 10), ...say(13.5, 10), ...say(30, 10)];
  const applause = { start: 17.6, end: 27, kind: "reaction" };
  const [clip] = snapHighlights([{ id: 1, title: "t", startTime: 0, endTime: 17.5, engagementScore: 90, kind: "insight" }], words,
    { videoDuration: 60, sounds: [applause] });
  assert.ok(clip.endTime > 20 && clip.endTime <= 20.6, `three seconds of applause at most: ${clip.endTime}`);
});

test("subtractRanges leaves the uncovered parts", () => {
  assert.deepEqual(subtractRanges({ start: 0, end: 10 }, [{ start: 2, end: 3 }, { start: 8, end: 12 }]),
    [{ start: 0, end: 2 }, { start: 3, end: 8 }]);
  assert.deepEqual(subtractRanges({ start: 0, end: 1 }, [{ start: -1, end: 2 }]), []);
});

test("jump cuts keep a laugh between two sentences and still remove real silence", () => {
  const words = [
    { word: "punchline.", start: 0.2, end: 1.0 },
    { word: "anyway", start: 4.0, end: 4.5 },        // 3 s gap holding a laugh
    { word: "next", start: 4.55, end: 5.0 },
    { word: "thing.", start: 7.0, end: 7.5 },         // 2 s of real silence
    { word: "done", start: 7.55, end: 8.0 },
  ];
  const duration = 8.2;
  const loud = [{ start: 0.15, end: 1.05 }, { start: 1.3, end: 3.4 }, { start: 3.95, end: 5.05 }, { start: 6.95, end: 8.05 }];
  const plain = detectCuts(words, duration);
  assert.equal(plain.length, 2);
  assert.ok(plain[0].start < 1.3 && plain[0].end > 3.4, "word timings alone cut straight through the laugh");
  const aware = detectCuts(words, duration, { loud });
  assert.ok(!aware.some((c) => c.start < 3.4 && c.end > 1.3), `the laugh survives: ${JSON.stringify(aware)}`);
  assert.ok(aware.some((c) => c.start >= 5 && c.end <= 7 && c.end - c.start > 1), `the silence is still cut: ${JSON.stringify(aware)}`);
  assert.equal(protectedMoments(words, duration, loud), 1);
});

test("a filler is heard but still cut, and steady noise falls back to word timings", () => {
  const words = [
    { word: "well", start: 0.1, end: 0.5 },
    { word: "um", start: 1.0, end: 1.6 },
    { word: "yes", start: 2.2, end: 2.6 },
    ...say(2.65, 12),
  ];
  const duration = 7.6;
  const loud = [{ start: 0.05, end: 0.55 }, { start: 0.95, end: 1.65 }, { start: 2.15, end: 7.45 }];
  const aware = detectCuts(words, duration, { loud });
  assert.ok(aware.some((c) => c.start <= 1.0 && c.end >= 1.6), `the filler goes: ${JSON.stringify(aware)}`);
  /* Everything loud (music bed): the sound cannot tell speech from silence. */
  assert.equal(heardRanges([{ start: 0, end: 7.5 }], words, duration), null);
  assert.equal(detectCuts(words, duration).length, 1);
  assert.deepEqual(detectCuts(words, duration, { loud: [{ start: 0, end: 7.5 }] }), detectCuts(words, duration));
});

test("without a transcript the quiet stretches themselves are cut", () => {
  const loud = [{ start: 0, end: 3 }, { start: 6, end: 9 }];
  const cuts = detectCuts([], 10, { loud });
  assert.equal(cuts.length, 2);
  assert.ok(cuts[0].start > 3 && cuts[0].end < 6);
  assert.equal(cuts[1].end, 10);
  assert.deepEqual(detectCuts([], 10), []);
});

test("the prompt explains speakers and sounds only when the transcript has them", () => {
  const base = { transcript: "[0.0-1.0] hello", timed: true, videoDuration: 60 };
  const plain = buildHighlightPrompts(base);
  assert.doesNotMatch(plain.system, /SPEAKERS\.|SOUND\./);
  const rich = buildHighlightPrompts({ ...base, voices: 2, sounds: true });
  assert.match(rich.system, /SPEAKERS\. Each line starts with the voice/);
  assert.match(rich.system, /SOUND\. A line written "\(loud sound, no words\)"/);
  assert.match(rich.user, /"\[start-end\] speaker: text"/);
  /* One voice is not a conversation. */
  assert.doesNotMatch(buildHighlightPrompts({ ...base, voices: 1 }).system, /SPEAKERS\./);
});

test("the final comparison is told which candidates got a real reaction", () => {
  const lines = transcriptLines([...say(0, 4, { speaker: "S1" }), ...say(2, 4, { speaker: "S2" })]);
  const candidates = [
    { id: 1, title: "a", startTime: 0, endTime: 5, kind: "joke", evidence: "speech" },
    { id: 2, title: "b", startTime: 40, endTime: 55, kind: "story", evidence: "speech" },
  ];
  const { system, user } = buildJudgePrompt({ candidates, lines, count: 1, sounds: [{ start: 3.7, end: 5, kind: "reaction" }] });
  assert.match(user, /#1 .*\nS1: .* \/ S2: .*\nSound track: 1 loud reaction without words .*one right at the end/);
  assert.doesNotMatch(user.split("#2")[1], /Sound track/);
  assert.match(system, /S1, S2 mark who is speaking/);
});

test("auto-editor's level listing is read, whatever surrounds it", () => {
  assert.deepEqual(parseLevels("\n@start\n0.2147\n0.0\n0.00003\n\n"), [0.2147, 0, 0.00003]);
  assert.deepEqual(parseLevels("Error! Input file doesn't exist"), []);
  assert.deepEqual(parseLevels(""), []);
});

test("quiet and loud are placed between the recording's own floor and voice", () => {
  /* A clean voice: silence near zero. auto-editor's own 4% would do here. */
  const clean = soundProfile([...Array(60).fill(0.002), ...Array(40).fill(0.3)]);
  assert.ok(clean.quietAt > 0.03 && clean.quietAt < 0.05, `quiet near 4%: ${clean.quietAt}`);
  assert.equal(clean.loudAt, 0.15);
  /* A music bed at 5%: a fixed 4% would call the whole video loud. */
  const bed = soundProfile([...Array(60).fill(0.05), ...Array(40).fill(0.34)]);
  assert.ok(bed.quietAt > 0.05 && bed.quietAt < 0.17, `above the bed: ${bed.quietAt}`);
  /* No contrast, or no sound: nothing to learn. */
  assert.equal(soundProfile(Array(100).fill(0.2)), null);
  assert.equal(soundProfile(Array(100).fill(0)), null);
  assert.equal(soundProfile([]), null);
});

test("loud stretches are found in seconds, bridged over dips and counted from the clip's start", () => {
  const levels = Array(300).fill(0.01);            // 10 s at 30 readings a second
  for (let i = 30; i < 90; i++) levels[i] = 0.4;   // 1-3 s
  levels[45] = 0.01;                               // a one-frame dip
  for (let i = 150; i < 152; i++) levels[i] = 0.4; // a click, too short to count
  for (let i = 240; i < 300; i++) levels[i] = 0.4; // 8-10 s
  assert.deepEqual(rangesAbove(levels, 0.2), [{ start: 1, end: 3 }, { start: 8, end: 10 }]);
  /* A clip that starts 2 s in and lasts 7 s. */
  assert.deepEqual(rangesAbove(levels, 0.2, { from: 60, to: 270 }), [{ start: 0, end: 1 }, { start: 6, end: 7 }]);
});
