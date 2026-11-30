#!/usr/bin/env python3
"""Refine a timed transcript with WhisperX: exact word times and speakers.

usage: whisperx_refine.py <audio-path> <transcript.json|-> [language]
       whisperx_refine.py --fetch en,ar     download the models for these
                                            languages once (and the speaker
                                            model when HF_TOKEN is set)

The transcript is what scripts/whisper_words.py prints: {"words": [{"word",
"start", "end"}], "language": "en"}. The text is kept exactly as it is (it may
come from the Darija model, which WhisperX does not have); only two things
are added:

1. ALIGNMENT. Whisper times its words from attention weights, which is good
   to a few tenths of a second and tends to stretch a word over the pause
   next to it. WhisperX lines the same words up against a phoneme model
   (wav2vec2), which hears where each one really starts and stops. Clips are
   cut, tightened and captioned from these times, so every one of those
   gets cleaner. The silence left at the edges of a word is then trimmed
   against the loudness of the audio itself, which also helps the languages
   that have no phoneme model here.
2. SPEAKERS. With a Hugging Face token, pyannote tells the voices apart and
   every word gets "speaker": "S1", "S2", ... in order of first appearance.
   The clip picker then reads a conversation instead of a wall of text.

Prints {"words": [...], "aligned": n, "speakers": n, "notes": [...]} and exits
0 even when a stage could not run: the words are then returned as they came.
Nothing here may fail a transcription that already succeeded.

Environment:
  CLIP_MAKER_WHISPERX_ALIGN     "0" skips alignment
  CLIP_MAKER_WHISPERX_TRIM      "0" keeps the silence at the edges of words
  CLIP_MAKER_WHISPERX_DIARIZE   "0" skips speakers; "1" tries without a token
                                (a model already in the cache needs none)
  HF_TOKEN                      Hugging Face token for the speaker model
                                (also HUGGING_FACE_HUB_TOKEN); accept the terms
                                of pyannote/speaker-diarization-community-1
                                on huggingface.co once
  WHISPERX_ALIGN_MODEL          another wav2vec2 model (torchaudio or HF name);
                                WHISPERX_ALIGN_MODEL_FR and so on set it for
                                one language
  CLIP_MAKER_WHISPERX_NONCOMMERCIAL
                                "1" allows WhisperX's default models for
                                French, German, Spanish and Italian. They are
                                licensed CC BY-NC 4.0 (non-commercial), so a
                                paid service must not use them; those four
                                languages keep Whisper's own times otherwise
  WHISPERX_DIARIZE_MODEL        another pyannote pipeline
  WHISPERX_MIN_SPEAKERS, WHISPERX_MAX_SPEAKERS
                                bounds for the number of voices (default 1-6)
  WHISPERX_DEVICE               "cpu", "mps" or "cuda" (default: cuda if there
                                is one, else cpu; set mps to try the Mac GPU)
  CLIP_MAKER_FFMPEG             ffmpeg binary (default "ffmpeg")
  CLIP_MAKER_WHISPER_PROGRESS   "1" prints whisperx-progress:<0..1> on stderr
"""

import json
import math
import os
import subprocess
import sys

SAMPLE_RATE = 16000
# One piece is aligned in a single pass of the phoneme model, so it has to
# stay well under the 30 seconds those models are trained on.
PIECE_SECONDS = 24.0
PIECE_GAP = 0.6
# Whisper's own times can be off at the edges of a phrase. The aligner is
# given this much audio either side so it can move the first and last word.
PIECE_PAD = 0.4
SENTENCE_END = (".", "!", "?", "؟", "…")
# WhisperX aligns these with torchaudio's VoxPopuli models, published under
# CC BY-NC 4.0. English (MIT) and the Hugging Face models it uses for other
# languages, Arabic among them (Apache 2.0), carry no such limit.
NON_COMMERCIAL = {"fr", "de", "es", "it"}


def log(message: str) -> None:
    print(f"whisperx: {message}", file=sys.stderr, flush=True)


def progress(fraction: float) -> None:
    if os.environ.get("CLIP_MAKER_WHISPER_PROGRESS") == "1":
        print(f"whisperx-progress:{max(0.0, min(1.0, fraction)):.4f}", file=sys.stderr, flush=True)


def usable(word) -> bool:
    try:
        start, end = float(word["start"]), float(word["end"])
    except (KeyError, TypeError, ValueError):
        return False
    return bool(str(word.get("word", "")).strip()) and math.isfinite(start) and math.isfinite(end) and end > start


def build_pieces(words, duration: float, limit: float = PIECE_SECONDS, gap: float = PIECE_GAP, pad: float = PIECE_PAD):
    """Groups words into pieces to align: [{"first", "last", "start", "end"}],
    `first`/`last` indexing `words`, `start`/`end` the audio window.

    A piece ends at a pause, or at the end of a sentence once it is half
    full, or when it is full. The window reaches `pad` seconds past its words
    on each side but never into the neighbouring piece's words."""
    pieces, first = [], None
    for i, word in enumerate(words):
        if first is None:
            first = i
            continue
        previous = words[i - 1]
        length = previous["end"] - words[first]["start"]
        if (word["start"] - previous["end"] >= gap or word["end"] - words[first]["start"] > limit
                or (length > limit / 2 and str(previous["word"]).strip().endswith(SENTENCE_END))):
            pieces.append({"first": first, "last": i - 1})
            first = i
    if first is not None:
        pieces.append({"first": first, "last": len(words) - 1})
    for n, piece in enumerate(pieces):
        start, end = words[piece["first"]]["start"], words[piece["last"]]["end"]
        before = words[pieces[n - 1]["last"]]["end"] if n else 0.0
        after = words[pieces[n + 1]["first"]]["start"] if n + 1 < len(pieces) else duration
        # Two pieces share a short gap half each, so neither window holds
        # the other's words.
        lead = min(pad, max(0.0, start - before) / (2 if n else 1))
        tail = min(pad, max(0.0, after - end) / (2 if n + 1 < len(pieces) else 1))
        piece["start"] = round(max(0.0, start - lead), 3)
        piece["end"] = round(min(duration, end + tail), 3)
    return pieces


def piece_text(words, piece) -> str:
    """The piece as one line of space-separated tokens. WhisperX splits on
    spaces and returns one timed word per token, so a token must not hold a
    space of its own."""
    return " ".join("_".join(str(w["word"]).split()) for w in words[piece["first"]: piece["last"] + 1])


def apply_alignment(words, piece, aligned) -> int:
    """Writes the aligner's times for one piece into `words` and returns how
    many words it moved. Keeps a word's own time when the aligner has none
    for it, puts it outside the piece's window, or would put it out of order.
    A piece that came back with another number of words is left alone: the
    two lists can then not be matched one to one."""
    count = piece["last"] - piece["first"] + 1
    if len(aligned) != count:
        return 0
    moved = 0
    floor = piece["start"]
    for offset, new in enumerate(aligned):
        word = words[piece["first"] + offset]
        try:
            start, end = float(new["start"]), float(new["end"])
        except (KeyError, TypeError, ValueError):
            start = end = math.nan
        ok = (math.isfinite(start) and math.isfinite(end)
              and start >= piece["start"] - 0.02 and end <= piece["end"] + 0.02)
        if ok:
            # The phoneme model marks a sound by its strongest frames, so a
            # one-letter word can come back 20 ms long. Captions need longer.
            end = max(end, start + 0.06)
            start = max(start, floor)
            ok = end - start >= 0.04
        if ok:
            if abs(start - word["start"]) > 0.005 or abs(end - word["end"]) > 0.005:
                moved += 1
            word["start"], word["end"] = round(start, 3), round(end, 3)
            score = new.get("score")
            if isinstance(score, (int, float)) and math.isfinite(score):
                word["score"] = round(float(score), 3)
        else:
            # Kept as Whisper had it, but never before the word in front.
            if word["start"] < floor:
                word["start"] = round(floor, 3)
                word["end"] = round(max(word["end"], floor + 0.06), 3)
        floor = word["end"]
    return moved


def trust_alignment(words, piece, before) -> bool:
    """Whether a piece's new times are believable. The aligner always answers,
    also for text that is not in the audio (music under a wrong transcript),
    and then it crams the words into a corner of the window. Compared with
    Whisper's own times, a good alignment moves words by tenths of a second."""
    shifts = sorted(abs((w["start"] + w["end"]) / 2 - (b[0] + b[1]) / 2)
                    for w, b in zip(words[piece["first"]: piece["last"] + 1], before))
    if not shifts:
        return True
    median = shifts[len(shifts) // 2]
    return median <= 1.0


def settle(words, lead: float = 0.03, shortest: float = 0.12) -> None:
    """Gives aligned words the room speech needs. The phoneme model marks a
    sound where it is strongest, so a word starts a few hundredths late and
    "I" or "to" can come back 60 ms long: too short to light up in a caption.
    Each word starts `lead` earlier and lasts at least `shortest`, as far as
    the silence around it allows. Words never overlap."""
    for i, word in enumerate(words):
        if "score" not in word:
            continue  # not re-timed: Whisper's own time already has that room
        before = words[i - 1]["end"] if i else 0.0
        after = words[i + 1]["start"] if i + 1 < len(words) else math.inf
        start = max(before, word["start"] - lead)
        end = min(after, max(word["end"], start + shortest))
        if end - start >= 0.04:
            word["start"], word["end"] = round(start, 3), round(end, 3)


HOP = 0.02  # seconds per loudness reading


def frame_energy(audio):
    """Loudness (RMS) of the audio in steps of HOP seconds."""
    import numpy as np

    size = int(HOP * SAMPLE_RATE)
    count = len(audio) // size
    if count == 0:
        return []
    # A minute at a time. Squaring three hours of audio in one go asks for
    # nearly three gigabytes on top of the recording itself.
    energy, block = [], int(60 / HOP)
    for first in range(0, count, block):
        last = min(count, first + block)
        frames = audio[first * size: last * size].astype(np.float64).reshape(last - first, size)
        energy.extend(np.sqrt((frames ** 2).mean(axis=1)).tolist())
    return energy


def silence_level(energy):
    """The loudness below which this recording is silent, placed between its
    quietest tenth and its loudest twentieth (the same rule the server uses
    on auto-editor's readings, server/auto-editor.mjs). None when the
    recording has no such contrast: music or noise under everything."""
    if not energy:
        return None
    ordered = sorted(energy)
    floor = ordered[min(len(ordered) - 1, int(len(ordered) * 0.1))]
    voice = ordered[min(len(ordered) - 1, int(len(ordered) * 0.95))]
    if voice <= 0 or voice < floor * 2:
        return None
    return min(voice * 0.4, max(voice * 0.12, floor * 2))


def trim_silence(words, energy, threshold, slack: float = 0.15, keep: float = 0.04, shortest: float = 0.12) -> int:
    """Pulls the edges of each word in to where its sound is. Returns how
    many words changed.

    Both timers leave silence inside words. Whisper stretches a word over the
    pause beside it; the phoneme model gives the pause to the last letter
    before it (the Arabic one does this for nearly every pause, so a word
    before a breath came back a second long). Either way the pause vanishes
    from the transcript, and with it the place where a clip should end or a
    jump cut should fall. `slack` is how much silence an edge must hold
    before it is moved, `keep` how much is left. A word with no sound under
    it at all is left where it is: there is nothing to pull it towards."""
    changed = 0
    for word in words:
        first = max(0, int(word["start"] / HOP))
        last = min(len(energy), int(math.ceil(word["end"] / HOP)))
        heard = [i for i in range(first, last) if energy[i] >= threshold]
        if not heard:
            continue
        start, end = word["start"], word["end"]
        if heard[0] * HOP - start >= slack:
            start = heard[0] * HOP - keep
        if end - (heard[-1] + 1) * HOP >= slack:
            end = (heard[-1] + 1) * HOP + keep
        if (start, end) != (word["start"], word["end"]) and end - start >= shortest:
            word["start"], word["end"] = round(start, 3), round(end, 3)
            changed += 1
    return changed


def smooth_speakers(labels, words, min_words: int = 2, min_seconds: float = 0.7):
    """Removes flicker from per-word speaker labels: a run of one voice
    shorter than `min_words` words and `min_seconds` seconds, with the same
    other voice on both sides, is a mistake at a turn boundary, not a turn.
    Words the diarizer could not place take the voice before them (or after,
    at the very start)."""
    labels = list(labels)
    last = None
    for i, label in enumerate(labels):
        if label is None:
            labels[i] = last
        else:
            last = label
    first = next((label for label in labels if label is not None), None)
    labels = [first if label is None else label for label in labels]
    runs, start = [], 0
    for i in range(1, len(labels) + 1):
        if i == len(labels) or labels[i] != labels[start]:
            runs.append([start, i - 1, labels[start]])
            start = i
    for n in range(1, len(runs) - 1):
        a, b, _ = runs[n]
        short = b - a + 1 < min_words and words[b]["end"] - words[a]["start"] < min_seconds
        if short and runs[n - 1][2] == runs[n + 1][2]:
            runs[n][2] = runs[n - 1][2]
    for a, b, label in runs:
        for i in range(a, b + 1):
            labels[i] = label
    return labels


def name_speakers(labels):
    """Renames whatever the diarizer called its voices to S1, S2, ... in the
    order they first speak, so the first voice of a video is always S1."""
    names = {}
    for label in labels:
        if label is not None and label not in names:
            names[label] = f"S{len(names) + 1}"
    return [names.get(label) for label in labels]


def load_audio(path: str):
    import numpy as np

    ffmpeg = os.environ.get("CLIP_MAKER_FFMPEG") or "ffmpeg"
    decoded = subprocess.run(
        [ffmpeg, "-nostdin", "-v", "error", "-threads", "0", "-i", path, "-f", "s16le", "-ac", "1",
         "-acodec", "pcm_s16le", "-ar", str(SAMPLE_RATE), "-"],
        capture_output=True, check=True).stdout
    return np.frombuffer(decoded, np.int16).astype(np.float32) / 32768.0


def pick_device() -> str:
    chosen = (os.environ.get("WHISPERX_DEVICE") or "").strip().lower()
    if chosen:
        return chosen
    import torch

    return "cuda" if torch.cuda.is_available() else "cpu"


def align_model_for(language: str) -> str | None:
    """A model chosen in the environment for this language, or None."""
    return (os.environ.get(f"WHISPERX_ALIGN_MODEL_{language.upper()}") or os.environ.get("WHISPERX_ALIGN_MODEL") or "").strip() or None


def may_use_default(language: str) -> bool:
    return language not in NON_COMMERCIAL or os.environ.get("CLIP_MAKER_WHISPERX_NONCOMMERCIAL") == "1"


def fetch(languages) -> int:
    """Downloads what a later run needs, so that run can work offline (the
    server sets HF_HUB_OFFLINE=1). Returns the number of failures."""
    os.environ["HF_HUB_OFFLINE"] = "0"
    import nltk
    from whisperx.alignment import load_align_model

    nltk.download("punkt_tab", quiet=True)
    failed = 0
    for language in languages:
        if not align_model_for(language) and not may_use_default(language):
            log(f"{language}: skipped, its default model is non-commercial (see CLIP_MAKER_WHISPERX_NONCOMMERCIAL)")
            continue
        try:
            load_align_model(language, "cpu", model_name=align_model_for(language))
            log(f"{language}: alignment model ready")
        except Exception as exc:
            failed += 1
            log(f"{language}: {type(exc).__name__}: {exc}")
    if hf_token():
        try:
            from whisperx.diarize import DiarizationPipeline

            DiarizationPipeline(model_name=os.environ.get("WHISPERX_DIARIZE_MODEL") or None, token=hf_token(), device="cpu")
            log("speaker model ready")
        except Exception as exc:
            failed += 1
            log(f"speaker model: {str(exc)[:300]}")
    else:
        log("speaker model not fetched: no HF_TOKEN")
    return failed


def align(words, audio, language: str, device: str, notes: list) -> int:
    """Aligns every piece in place. Returns the number of words moved."""
    from whisperx.alignment import DEFAULT_ALIGN_MODELS_HF, DEFAULT_ALIGN_MODELS_TORCH, load_align_model
    from whisperx.alignment import align as whisperx_align

    model_name = align_model_for(language)
    if not model_name and language not in DEFAULT_ALIGN_MODELS_TORCH and language not in DEFAULT_ALIGN_MODELS_HF:
        notes.append(f"no alignment model for language {language!r}")
        return 0
    if not model_name and not may_use_default(language):
        notes.append(f"no alignment for {language!r}: WhisperX's model for it is licensed for non-commercial use. "
                     f"Set WHISPERX_ALIGN_MODEL_{language.upper()} to another wav2vec2 model, "
                     "or CLIP_MAKER_WHISPERX_NONCOMMERCIAL=1 if that licence fits your use")
        return 0
    try:
        model, metadata = load_align_model(language, device, model_name=model_name)
    except Exception as exc:
        if device != "cpu":
            log(f"alignment model failed on {device}, using the CPU: {exc}")
            device = "cpu"
            model, metadata = load_align_model(language, device, model_name=model_name)
        elif os.environ.get("HF_HUB_OFFLINE") == "1":
            raise RuntimeError(f"the alignment model for {language!r} is not downloaded yet "
                               f"(run: whisperx_refine.py --fetch {language})") from exc
        else:
            raise
    duration = len(audio) / SAMPLE_RATE
    pieces = build_pieces(words, duration)
    moved = distrusted = 0
    for n, piece in enumerate(pieces):
        segment = {"text": piece_text(words, piece), "start": piece["start"], "end": piece["end"]}
        before = [(w["start"], w["end"]) for w in words[piece["first"]: piece["last"] + 1]]
        try:
            result = whisperx_align([segment], model, metadata, audio, device, return_char_alignments=False)
            changed = apply_alignment(words, piece, result.get("word_segments") or [])
        except Exception as exc:
            log(f"piece at {piece['start']:.1f}s could not be aligned: {type(exc).__name__}: {exc}")
            changed = 0
        if changed and not trust_alignment(words, piece, before):
            for word, (start, end) in zip(words[piece["first"]: piece["last"] + 1], before):
                word["start"], word["end"] = start, end
                word.pop("score", None)
            distrusted += 1
            changed = 0
        moved += changed
        progress(0.6 * (n + 1) / len(pieces))
    settle(words)
    if distrusted:
        notes.append(f"{distrusted} of {len(pieces)} pieces kept Whisper's times (alignment not believable)")
    notes.append(f"aligned with {model_name or DEFAULT_ALIGN_MODELS_TORCH.get(language) or DEFAULT_ALIGN_MODELS_HF.get(language)} on {device}")
    return moved


def hf_token() -> str | None:
    for name in ("HF_TOKEN", "HUGGING_FACE_HUB_TOKEN", "CLIP_MAKER_HF_TOKEN"):
        value = (os.environ.get(name) or "").strip()
        if value:
            return value
    return None


def diarize(words, audio, device: str, notes: list) -> int:
    """Labels every word with its speaker in place. Returns the number of
    voices (0 when it did not run, 1 when there is only one)."""
    from whisperx.diarize import DiarizationPipeline, assign_word_speakers

    def bound(name: str, default: int) -> int:
        value = os.environ.get(name) or ""
        return int(value) if value.isdigit() and int(value) > 0 else default

    pipeline = DiarizationPipeline(model_name=os.environ.get("WHISPERX_DIARIZE_MODEL") or None, token=hf_token(), device=device)
    table = pipeline(audio, min_speakers=bound("WHISPERX_MIN_SPEAKERS", 1), max_speakers=bound("WHISPERX_MAX_SPEAKERS", 6),
                     progress_callback=lambda percent: progress(0.6 + 0.4 * percent / 100))
    carrier = {"segments": [{"start": words[0]["start"], "end": words[-1]["end"],
                             "words": [{"word": w["word"], "start": w["start"], "end": w["end"]} for w in words]}]}
    assign_word_speakers(table, carrier, fill_nearest=True)
    raw = [w.get("speaker") for w in carrier["segments"][0]["words"]]
    labels = name_speakers(smooth_speakers(raw, words))
    voices = len({label for label in labels if label})
    if voices > 1:
        for word, label in zip(words, labels):
            if label:
                word["speaker"] = label
    return voices


def refine(audio_path: str, transcript: dict, language: str | None) -> dict:
    words = [dict(w, word=str(w["word"]).strip(), start=float(w["start"]), end=float(w["end"]))
             for w in transcript.get("words") or [] if usable(w)]
    words.sort(key=lambda w: w["start"])
    result = {"words": words, "aligned": 0, "trimmed": 0, "speakers": 0, "notes": []}
    if not words:
        return result
    language = (language or transcript.get("language") or "").split("-", 1)[0].lower() or "en"
    want_align = os.environ.get("CLIP_MAKER_WHISPERX_ALIGN") != "0"
    diarize_setting = os.environ.get("CLIP_MAKER_WHISPERX_DIARIZE")
    want_speakers = diarize_setting != "0" and (diarize_setting == "1" or hf_token() is not None)
    if diarize_setting != "0" and not want_speakers:
        result["notes"].append("no speakers: set HF_TOKEN to tell voices apart")
    want_trim = os.environ.get("CLIP_MAKER_WHISPERX_TRIM") != "0"
    if not (want_align or want_speakers or want_trim):
        return result
    audio = load_audio(audio_path)
    device = pick_device()
    if want_align:
        try:
            result["aligned"] = align(words, audio, language, device, result["notes"])
        except Exception as exc:
            result["notes"].append(f"alignment failed: {type(exc).__name__}: {str(exc)[:200]}")
    if want_trim:
        energy = frame_energy(audio)
        threshold = silence_level(energy)
        if threshold is not None:
            result["trimmed"] = trim_silence(words, energy, threshold)
    progress(0.6)
    if want_speakers:
        try:
            result["speakers"] = diarize(words, audio, device, result["notes"])
        except Exception as exc:
            message = str(exc)
            if device != "cpu":
                try:
                    result["speakers"] = diarize(words, audio, "cpu", result["notes"])
                    message = ""
                except Exception as again:
                    message = str(again)
            if message:
                hint = " (accept the model's terms on huggingface.co and check HF_TOKEN)" if any(
                    key in message.lower() for key in ("gated", "401", "403", "token", "access")) else ""
                result["notes"].append(f"speakers failed: {message[:200]}{hint}")
    for word in words:
        word.pop("score", None)
    progress(1.0)
    return result


def main() -> None:
    if len(sys.argv) >= 2 and sys.argv[1] == "--fetch":
        languages = [code.strip().lower() for code in (sys.argv[2] if len(sys.argv) > 2 else "en").split(",") if code.strip()]
        sys.exit(1 if fetch(languages) else 0)
    if len(sys.argv) < 3:
        raise ValueError("usage: whisperx_refine.py <audio-path> <transcript.json|-> [language]")
    audio_path, source = sys.argv[1], sys.argv[2]
    if not os.path.isfile(audio_path):
        raise FileNotFoundError(audio_path)
    transcript = json.load(sys.stdin if source == "-" else open(source, encoding="utf-8"))
    # WhisperX, pyannote and lightning print to stdout as they load. Only the
    # result may go there.
    out = os.fdopen(os.dup(sys.stdout.fileno()), "w", encoding="utf-8")
    os.dup2(sys.stderr.fileno(), sys.stdout.fileno())
    sys.stdout = sys.stderr
    result = refine(audio_path, transcript, sys.argv[3] if len(sys.argv) > 3 else None)
    for note in result["notes"]:
        log(note)
    log(f"{result['aligned']} of {len(result['words'])} words re-timed, {result['trimmed']} trimmed to their sound, "
        f"{result['speakers']} speaker(s)")
    json.dump(result, out, ensure_ascii=False)
    out.flush()


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print(f"whisperx: {type(exc).__name__}: {exc}", file=sys.stderr)
        sys.exit(1)
