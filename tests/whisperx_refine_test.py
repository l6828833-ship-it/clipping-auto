"""The WhisperX pass: what it may change in a transcript and what it may not.

Runs without WhisperX or torch: the model calls are not exercised here, only
the code that prepares their input and decides what to take from their answer.
"""

import importlib.util
import json
import os
from pathlib import Path
import stat
import tempfile
import unittest
from unittest.mock import patch

SCRIPTS = Path(__file__).parents[1] / "scripts"


def load(name):
    spec = importlib.util.spec_from_file_location(name, SCRIPTS / f"{name}.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


refine = load("whisperx_refine")
words = load("whisper_words")


def say(start, count, step=0.4):
    return [{"word": f"w{i}", "start": round(start + i * step, 3), "end": round(start + i * step + 0.3, 3)} for i in range(count)]


class Pieces(unittest.TestCase):
    def test_a_pause_starts_a_new_piece_and_windows_keep_to_their_own_words(self):
        spoken = say(1.0, 5) + say(4.0, 5)
        pieces = refine.build_pieces(spoken, duration=10.0)
        self.assertEqual([(p["first"], p["last"]) for p in pieces], [(0, 4), (5, 9)])
        first, second = pieces
        # Each window reaches past its words, but only half way into the gap.
        self.assertLess(first["start"], 1.0)
        self.assertGreater(first["end"], spoken[4]["end"])
        self.assertLessEqual(first["end"], second["start"])
        self.assertLess(second["start"], 4.0)
        self.assertLessEqual(second["end"], 10.0)

    def test_the_padding_is_bounded(self):
        spoken = say(5.0, 3)
        (piece,) = refine.build_pieces(spoken, duration=60.0)
        self.assertAlmostEqual(piece["start"], 5.0 - refine.PIECE_PAD)
        self.assertAlmostEqual(piece["end"], spoken[-1]["end"] + refine.PIECE_PAD)
        # At the very start of the audio there is nothing to reach back into.
        (early,) = refine.build_pieces(say(0.1, 3), duration=60.0)
        self.assertEqual(early["start"], 0.0)

    def test_non_stop_speech_is_cut_into_pieces_the_model_can_take(self):
        spoken = say(0.0, 200, step=0.32)  # 64 seconds without a pause
        pieces = refine.build_pieces(spoken, duration=70.0)
        self.assertGreater(len(pieces), 2)
        for piece in pieces:
            self.assertLessEqual(spoken[piece["last"]]["end"] - spoken[piece["first"]]["start"], refine.PIECE_SECONDS + 0.01)
        self.assertEqual(sum(p["last"] - p["first"] + 1 for p in pieces), 200)

    def test_a_token_never_holds_a_space(self):
        spoken = [{"word": "New York", "start": 0, "end": 1}, {"word": "city.", "start": 1, "end": 2}]
        self.assertEqual(refine.piece_text(spoken, {"first": 0, "last": 1}), "New_York city.")


class Alignment(unittest.TestCase):
    def piece(self, spoken):
        return {"first": 0, "last": len(spoken) - 1, "start": spoken[0]["start"] - 0.4, "end": spoken[-1]["end"] + 0.4}

    def test_times_are_taken_and_words_are_not_touched(self):
        spoken = say(1.0, 3)
        aligned = [{"word": "w0", "start": 1.1, "end": 1.25, "score": 0.9},
                   {"word": "w1", "start": 1.5, "end": 1.7, "score": 0.8},
                   {"word": "w2", "start": 1.9, "end": 2.2, "score": 0.7}]
        moved = refine.apply_alignment(spoken, self.piece(spoken), aligned)
        self.assertEqual(moved, 3)
        self.assertEqual([w["word"] for w in spoken], ["w0", "w1", "w2"])
        self.assertEqual([(w["start"], w["end"]) for w in spoken], [(1.1, 1.25), (1.5, 1.7), (1.9, 2.2)])

    def test_a_word_the_aligner_could_not_place_keeps_its_time(self):
        spoken = say(1.0, 3)
        aligned = [{"word": "w0", "start": 1.1, "end": 1.25}, {"word": "w1"}, {"word": "w2", "start": 99.0, "end": 99.5}]
        refine.apply_alignment(spoken, self.piece(spoken), aligned)
        self.assertEqual((spoken[1]["start"], spoken[1]["end"]), (1.4, 1.7))   # no time given
        self.assertEqual((spoken[2]["start"], spoken[2]["end"]), (1.8, 2.1))   # outside the window

    def test_another_number_of_words_changes_nothing(self):
        spoken = say(1.0, 3)
        before = json.dumps(spoken)
        self.assertEqual(refine.apply_alignment(spoken, self.piece(spoken), [{"word": "w0", "start": 1.1, "end": 1.2}]), 0)
        self.assertEqual(json.dumps(spoken), before)

    def test_words_stay_in_order(self):
        spoken = say(1.0, 3)
        aligned = [{"word": "w0", "start": 1.2, "end": 1.6}, {"word": "w1", "start": 1.3, "end": 1.9}, {"word": "w2", "start": 2.0, "end": 2.3}]
        refine.apply_alignment(spoken, self.piece(spoken), aligned)
        for a, b in zip(spoken, spoken[1:]):
            self.assertGreaterEqual(b["start"], a["end"])
            self.assertGreater(b["end"], b["start"])

    def test_words_crammed_far_from_where_whisper_heard_them_are_not_believed(self):
        spoken = say(10.0, 6)
        before = [(w["start"], w["end"]) for w in spoken]
        piece = {"first": 0, "last": 5, "start": 5.0, "end": 14.0}
        for i, word in enumerate(spoken):
            word["start"], word["end"] = 5.0 + i * 0.1, 5.08 + i * 0.1
        self.assertFalse(refine.trust_alignment(spoken, piece, before))
        near = [dict(w, start=b[0] + 0.15, end=b[1] + 0.1) for w, b in zip(spoken, before)]
        self.assertTrue(refine.trust_alignment(near, piece, before))

    def test_re_timed_words_get_room_without_overlapping(self):
        spoken = [{"word": "I", "start": 1.59, "end": 1.65, "score": 0.9},
                  {"word": "call", "start": 1.71, "end": 1.95, "score": 0.9},
                  {"word": "it", "start": 1.96, "end": 2.0, "score": 0.9},
                  {"word": "kept", "start": 2.0, "end": 2.5}]
        refine.settle(spoken)
        self.assertGreaterEqual(round(spoken[0]["end"] - spoken[0]["start"], 3), 0.12)
        self.assertEqual((spoken[3]["start"], spoken[3]["end"]), (2.0, 2.5))   # not re-timed: left alone
        for a, b in zip(spoken, spoken[1:]):
            self.assertGreaterEqual(b["start"], a["end"])

    def test_silence_is_trimmed_off_the_edges_of_a_word(self):
        # 50 readings a second: speech 1.0-1.5 and 2.5-3.0, silence between.
        energy = [0.3 if 50 <= i < 75 or 125 <= i < 150 else 0.001 for i in range(200)]
        threshold = refine.silence_level(energy)
        self.assertTrue(0.001 < threshold < 0.3)
        spoken = [{"word": "stretched", "start": 1.0, "end": 2.4},     # over the pause after it
                  {"word": "late", "start": 2.0, "end": 3.0},          # starts in the pause before it
                  {"word": "lost", "start": 3.2, "end": 3.8},          # nothing heard under it
                  {"word": "fine", "start": 1.02, "end": 1.48}]
        self.assertEqual(refine.trim_silence(spoken, energy, threshold), 2)
        self.assertEqual((spoken[0]["start"], spoken[0]["end"]), (1.0, 1.54))
        self.assertEqual((spoken[1]["start"], spoken[1]["end"]), (2.46, 3.0))
        self.assertEqual((spoken[2]["start"], spoken[2]["end"]), (3.2, 3.8))
        self.assertEqual((spoken[3]["start"], spoken[3]["end"]), (1.02, 1.48))

    def test_loudness_is_the_same_worked_out_a_minute_at_a_time(self):
        import numpy as np

        rng = np.random.default_rng(7)
        # Two and a half minutes: three blocks, the last one short, and a few
        # samples left over that do not fill a reading.
        audio = (rng.standard_normal(150 * refine.SAMPLE_RATE + 123) * 0.1).astype(np.float32)
        size = int(refine.HOP * refine.SAMPLE_RATE)
        count = len(audio) // size
        whole = np.sqrt((audio[: count * size].astype(np.float64).reshape(count, size) ** 2).mean(axis=1))
        energy = refine.frame_energy(audio)
        self.assertEqual(len(energy), count)
        self.assertTrue(np.allclose(energy, whole))
        self.assertEqual(refine.frame_energy(audio[:10]), [])

    def test_steady_noise_gives_no_silence_level(self):
        self.assertIsNone(refine.silence_level([0.2, 0.21, 0.19, 0.22] * 50))
        self.assertIsNone(refine.silence_level([]))
        self.assertIsNone(refine.silence_level([0.0] * 100))

    def test_non_commercial_models_need_a_decision(self):
        with patch.dict(os.environ, {}, clear=True):
            self.assertTrue(refine.may_use_default("en"))
            self.assertTrue(refine.may_use_default("ar"))
            self.assertFalse(refine.may_use_default("fr"))
            self.assertIsNone(refine.align_model_for("fr"))
        with patch.dict(os.environ, {"CLIP_MAKER_WHISPERX_NONCOMMERCIAL": "1"}, clear=True):
            self.assertTrue(refine.may_use_default("fr"))
        with patch.dict(os.environ, {"WHISPERX_ALIGN_MODEL_FR": "some/model"}, clear=True):
            self.assertEqual(refine.align_model_for("fr"), "some/model")
            self.assertIsNone(refine.align_model_for("en"))


class Speakers(unittest.TestCase):
    def test_a_stray_label_at_a_turn_is_not_a_turn(self):
        spoken = say(0.0, 9)
        raw = ["A", "A", "A", "B", "A", "A", "B", "B", "B"]
        self.assertEqual(refine.smooth_speakers(raw, spoken), ["A", "A", "A", "A", "A", "A", "B", "B", "B"])

    def test_a_real_short_answer_is_kept(self):
        spoken = say(0.0, 4) + [{"word": "no!", "start": 2.0, "end": 3.0}] + say(3.2, 3)
        raw = ["A"] * 4 + ["B"] + ["A"] * 3
        self.assertEqual(refine.smooth_speakers(raw, spoken)[4], "B")   # one word, but a second long

    def test_unplaced_words_join_the_voice_next_to_them(self):
        spoken = say(0.0, 5)
        self.assertEqual(refine.smooth_speakers([None, "A", None, "B", "B"], spoken), ["A", "A", "A", "B", "B"])

    def test_voices_are_named_in_the_order_they_speak(self):
        self.assertEqual(refine.name_speakers(["SPEAKER_03", "SPEAKER_03", "SPEAKER_00", "SPEAKER_03"]), ["S1", "S1", "S2", "S1"])


class Handover(unittest.TestCase):
    """whisper_words.refine: a transcript only ever comes back better or unchanged."""

    payload = {"text": "hello there", "language": "en", "model": "base",
               "words": [{"word": "hello", "start": 0.0, "end": 0.6}, {"word": "there", "start": 0.6, "end": 1.2}]}

    def fake(self, body: str) -> str:
        """An executable standing in for the WhisperX Python: it ignores its
        arguments and input and prints `body`."""
        handle = tempfile.NamedTemporaryFile("w", suffix=".sh", delete=False)
        handle.write(f"#!/bin/sh\ncat > /dev/null\n{body}\n")
        handle.close()
        os.chmod(handle.name, os.stat(handle.name).st_mode | stat.S_IXUSR)
        self.addCleanup(os.unlink, handle.name)
        return handle.name

    def answer(self, result: dict) -> str:
        return self.fake("cat <<'JSON'\n" + json.dumps(result) + "\nJSON")

    def test_without_whisperx_the_transcript_is_untouched(self):
        self.assertIs(words.refine("audio.wav", self.payload, 2.0, None), self.payload)

    def test_better_times_and_speakers_are_taken(self):
        python = self.answer({"aligned": 2, "speakers": 2, "words": [
            {"word": "hello", "start": 0.11, "end": 0.5, "speaker": "S1"},
            {"word": "there", "start": 0.7, "end": 1.1, "speaker": "S2", "score": 0.4}]})
        result = words.refine("audio.wav", self.payload, 2.0, python)
        self.assertEqual(result["words"], [{"word": "hello", "start": 0.11, "end": 0.5, "speaker": "S1"},
                                           {"word": "there", "start": 0.7, "end": 1.1, "speaker": "S2"}])
        self.assertEqual((result["aligned"], result["speakers"], result["text"]), ("whisperx", 2, "hello there"))

    def test_changed_words_are_refused(self):
        python = self.answer({"aligned": 2, "words": [{"word": "hullo", "start": 0.1, "end": 0.5}, {"word": "there", "start": 0.7, "end": 1.1}]})
        self.assertIs(words.refine("audio.wav", self.payload, 2.0, python), self.payload)

    def test_a_missing_word_or_a_broken_time_is_refused(self):
        short = self.answer({"aligned": 1, "words": [{"word": "hello", "start": 0.1, "end": 0.5}]})
        self.assertIs(words.refine("audio.wav", self.payload, 2.0, short), self.payload)
        backwards = self.answer({"aligned": 2, "words": [{"word": "hello", "start": 0.5, "end": 0.1}, {"word": "there", "start": 0.7, "end": 1.1}]})
        self.assertIs(words.refine("audio.wav", self.payload, 2.0, backwards), self.payload)

    def test_a_crash_or_nonsense_is_survived(self):
        self.assertIs(words.refine("audio.wav", self.payload, 2.0, self.fake("exit 1")), self.payload)
        self.assertIs(words.refine("audio.wav", self.payload, 2.0, self.fake("echo not json")), self.payload)
        self.assertIs(words.refine("audio.wav", self.payload, 2.0, "/nonexistent/python"), self.payload)

    def test_the_switch_turns_it_off(self):
        with patch.dict(os.environ, {"CLIP_MAKER_WHISPERX": "0"}):
            self.assertIsNone(words.whisperx_python())
        with patch.dict(os.environ, {"CLIP_MAKER_WHISPERX_PYTHON": "/nonexistent/python"}):
            self.assertIsNone(words.whisperx_python())


if __name__ == "__main__":
    unittest.main()
