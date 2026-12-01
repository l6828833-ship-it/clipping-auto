import { useState, useRef, useMemo, useEffect, useLayoutEffect, useId } from "react";
// (useRef/useEffect drive the one-shot import trigger in StepSubtitles)
import AppLayout from "@/components/AppLayout";
import ClipPreview from "@/components/ClipPreview";
import { CropView, DEFAULT_FRAMING, type Framing } from "@/components/VideoFramer";
import SubtitleOverlay, {
  DEFAULT_SUBTITLE_STYLE, MIN_FONT_SIZE, MAX_FONT_SIZE,
  CAPTION_FONTS, CaptionPresetPicker, captionAnchor, previewWordsFor,
} from "@/components/SubtitleOverlay";
import { captionAt, groupCaptionWords, type CaptionPresetId } from "@shared/captions.mjs";
import { LONG_VIDEO_SECONDS, MAX_ANALYSIS_RANGE_SECONDS, parseAnalysisTime } from "@shared/analysis-range.mjs";
import { kickChannel } from "@shared/kick.mjs";
import {
  AI_VIDEO_STYLES, VIDEO_STYLES, allowsAutoGaming, montageCaptionStyle, punchIns,
  type GamingSplit, type OwnableCaptionField, type VideoLayout, type VideoStyleId,
} from "@shared/video-styles.mjs";
import VideoStylePicker from "@/components/VideoStylePicker";
import RangePicker from "@/components/RangePicker";
import { downloadUrl, parseYouTubeId, youTubeThumbnail } from "@/lib/videoSource";
import { downloadMedia } from "@/lib/download";
import { CAPTION_LANGUAGES } from "@/lib/captionLanguages";
import { trpc } from "@/lib/trpc";
import { useSourceTranscription, type AnalysisRange, type SourceTranscriptionStage } from "@/hooks/useSourceTranscription";
import { toast } from "sonner";
import {
  Upload, Link2, Sparkles, Type, Download, CheckCircle2,
  Loader2, Play, Clock, FileVideo, Youtube,
  X, Palette, Save, Film, ArrowRight, ChevronRight, Zap,
  AlertCircle, RefreshCw, Wand2,
  Captions, Globe2, ChevronDown, Radio,
} from "lucide-react";
import type { TimelineWord } from "@/components/ClipTimeline";
import { framingAt, segmentAt, type FramingSegment } from "@shared/framing";

// ─── Types ────────────────────────────────────────────────────────────────────
type Step = 1 | 2 | 3 | 4;
const STEPS = [
  { id: 1, label: "Input",      icon: Upload   },
  { id: 2, label: "Highlights", icon: Sparkles },
  { id: 3, label: "Captions",   icon: Type     },
  { id: 4, label: "Export",     icon: Download },
] as const;

type Highlight = {
  id: number; title: string; startTime: number; endTime: number;
  engagementScore: number; reason: string;
  /** Editing style the AI suggested for this clip. */
  montage?: string;
};
type SubStyle = {
  preset?: CaptionPresetId;
  font: string; fontSize: number; color: string;
  highlightColor: string; position: "top"|"center"|"bottom"; outline: boolean;
  /** Free position as a percentage of the frame; overrides `position`. */
  posX?: number; posY?: number;
  captionLanguage?: string;
  /** Settings chosen by hand, which each clip's video style leaves alone. */
  own?: OwnableCaptionField[];
};
type ClipSettings = { style: SubStyle; captionsOn: boolean; layout?: VideoLayout };
const DEFAULT_CLIP_SETTINGS: ClipSettings = {
  style: { ...DEFAULT_SUBTITLE_STYLE, preset: "karaoke", own: [] },
  captionsOn: false,
};

/** What highlight detection found for a video, and the title language it wrote in. */
type Detected = { highlights: Highlight[]; reelTitle: string; language: string; visualWarning?: string; contentType?: string; requestedType?: string };
type UploadSource = { title: string; transcribeSpeech: boolean };

/** The video style a clip is exported in: the one chosen for the video, else the AI's pick for that clip. */
function clipVideoStyle(clip: Highlight, layout: VideoLayout | null): VideoStyleId {
  return clipVideoLayout(clip, layout)?.style ?? "normal";
}

function clipVideoLayout(clip: Highlight, layout: VideoLayout | null): VideoLayout | null {
  if (layout) return layout;
  return clip.montage && (AI_VIDEO_STYLES as readonly string[]).includes(clip.montage)
    ? { style: clip.montage as VideoStyleId, auto: true } : null;
}

/**
 * Caption fonts. The first three are bundled with the server (see
 * assets/fonts/README.md) so the burned-in output matches this preview.
 * Impact and Arial Black rely on the server having them installed.
 */
const FONTS = CAPTION_FONTS;
const TEXT_COLORS = ["#FFFFFF","#FFE600","#39FF14","#00B4FF","#FF2D78"];
const HL_COLORS   = ["#FFE600","#39FF14","#00B4FF","#FF2D78"];
const LANGUAGES = [{ code: "auto", label: "Auto-detect" }, ...CAPTION_LANGUAGES];

/** m:ss, or h:mm:ss from an hour on (a long stream showed "150:00"). */
function fmt(s: number) {
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = Math.floor(s % 60);
  const pad = (n: number) => n.toString().padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(sec)}` : `${m}:${pad(sec)}`;
}

// ─── No API key warning ───────────────────────────────────────────────────────
function NoKeyWarning() {
  return null;
}

// ─── Extraction progress stages ───────────────────────────────────────────────
type Stage = "idle" | SourceTranscriptionStage | "uploading" | "saving" | "done" | "error";
const STAGE_LABELS: Record<Stage, string> = {
  idle: "",
  "fetching-info": "Fetching video info…",
  "checking-captions": "Checking for YouTube captions…",
  downloading: "Downloading source audio…",
  queued: "Waiting for the current transcription to finish…",
  transcribing: "Transcribing audio…",
  uploading: "Uploading and preparing your file…",
  saving: "Saving your video…",
  done: "Transcript ready!",
  error: "Extraction failed",
};
function ProcessingScreen({ status, progress }: { status: string; progress?: number }) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const headingId = useId();

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    dialog.showModal();
    headingRef.current?.focus();
    return () => dialog.close();
  }, []);

  const percent = progress != null && Number.isFinite(progress) && progress > 0
    ? Math.min(100, Math.round(progress * 100))
    : undefined;

  return (
    <dialog ref={dialogRef} aria-labelledby={headingId} onCancel={event => event.preventDefault()}
      className="fixed inset-0 m-0 size-full max-h-none max-w-none bg-background text-foreground">
      <div className="grid min-h-full place-items-center px-6 py-12"
        style={{ background: "radial-gradient(ellipse at 50% 42%, color-mix(in oklab, var(--cobalt) 14%, transparent), transparent 55%)" }}>
        <div className="w-full max-w-sm text-center">
          <h2 ref={headingRef} id={headingId} tabIndex={-1}
            className="inline-flex items-center gap-3 whitespace-nowrap text-[clamp(2.2rem,8vw,3.25rem)] font-bold leading-none tracking-[-0.07em] outline-none sm:gap-4">
            <img src="/clip-maker-favicon.svg" alt="" width={56} height={56}
              className="size-12 shrink-0 drop-shadow-[0_8px_18px_rgba(49,94,245,0.3)] motion-safe:animate-[clip-maker-logo-lift_2.4s_ease-in-out_infinite] sm:size-14" />
            <span>Clip <span className="text-primary">Maker</span></span>
            <span className="sr-only"> loading</span>
          </h2>
          <div role="progressbar" aria-label="Video processing" aria-valuenow={percent}
            className="relative mx-auto mt-7 h-1 w-full max-w-56 overflow-hidden rounded-full bg-primary/15">
            {percent == null
              ? <div className="h-full w-2/5 rounded-full bg-primary motion-safe:animate-[clip-maker-progress-sweep_1.6s_ease-in-out_infinite]" />
              : <div className="h-full rounded-full bg-primary motion-safe:transition-[width] motion-safe:duration-500" style={{ width: `${percent}%` }} />}
          </div>
          <p role="status" className="mt-4 text-sm text-muted-foreground">{status}</p>
          {percent != null && <p aria-hidden="true" className="mt-1 text-xs tabular-nums text-muted-foreground">{percent}%</p>}
        </div>
      </div>
    </dialog>
  );
}

// ─── Step bar ─────────────────────────────────────────────────────────────────
function StepBar({ current, onGo }: { current: Step; onGo: (s: Step) => void }) {
  return (
    <div className="flex items-center gap-0 mb-8">
      {STEPS.map((s, i) => {
        const done = current > s.id, active = current === s.id;
        return (
          <div key={s.id} className="flex items-center flex-1 last:flex-none">
            <button onClick={() => done && onGo(s.id as Step)}
              className={`flex items-center gap-2 px-3 py-2 rounded-xl text-sm font-semibold transition-all duration-200 whitespace-nowrap ${active ? "text-white shadow-lg" : done ? "text-foreground hover:bg-secondary/60 cursor-pointer" : "text-muted-foreground cursor-default"}`}
              style={active ? { background: "linear-gradient(135deg, var(--cobalt), oklch(0.55 0.22 270))", boxShadow: "0 2px 16px rgba(49, 94, 245, 0.18)" } : {}}>
              {done
                ? <CheckCircle2 className="w-4 h-4 shrink-0" style={{ color: "var(--mint)" }} />
                : <div className={`w-6 h-6 rounded-full flex items-center justify-center text-xs font-black shrink-0 ${active ? "bg-white/20" : "bg-secondary"}`}>{s.id}</div>}
              <span className="hidden sm:inline">{s.label}</span>
            </button>
            {i < STEPS.length - 1 && (
              <ChevronRight className={`w-4 h-4 mx-1 shrink-0 ${done ? "" : "text-muted-foreground/40"}`}
                style={done ? { color: "var(--mint)" } : {}} />
            )}
          </div>
        );
      })}
    </div>
  );
}

/** What the server found behind a Kick channel link (extract.kickStream). */
type KickStream = {
  /** The recording of the stream, which the rest of the app works on. */
  url: string;
  live: boolean;
  title: string;
  channel: string;
  startedAt: number | null;
  /** How much there is: for a stream on air, the time since it began. */
  seconds: number;
  language: string;
};

/** Says which stream a Kick channel link was turned into, or why none was. */
function KickStreamCard({ channel, stream, error, looking, onRefresh }: {
  channel: string; stream: KickStream | null; error: string; looking: boolean; onRefresh: () => void;
}) {
  const box = "rounded-xl border border-border px-3 py-2.5 text-xs";
  if (!stream) {
    if (looking) {
      return (
        <div className={`${box} flex items-center gap-2 text-muted-foreground`}>
          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" /> Looking for {channel}’s stream on Kick…
        </div>
      );
    }
    return (
      <div className={`${box} flex items-start gap-2`}>
        <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" style={{ color: "var(--coral)" }} />
        <p className="flex-1 text-muted-foreground">{error || "This channel’s stream couldn’t be found."}</p>
        <button type="button" onClick={onRefresh} className="shrink-0 font-semibold text-foreground underline-offset-2 hover:underline">Try again</button>
      </div>
    );
  }
  const began = stream.startedAt ? new Date(stream.startedAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "";
  return (
    <div className={`${box} space-y-1`}>
      <div className="flex items-center gap-2">
        {stream.live ? (
          <span className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] font-black uppercase tracking-wide text-white" style={{ background: "#e5484d" }}>
            <Radio className="h-3 w-3" /> Live
          </span>
        ) : (
          <span className="rounded-md bg-secondary px-1.5 py-0.5 text-[10px] font-black uppercase tracking-wide text-muted-foreground">Last stream</span>
        )}
        <p className="min-w-0 flex-1 truncate text-sm font-bold text-foreground" dir="auto">{stream.title || `${channel} on Kick`}</p>
        <button type="button" onClick={onRefresh} disabled={looking}
          className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-border px-2 py-1 font-semibold text-foreground transition-colors hover:bg-secondary/60 disabled:opacity-40">
          <RefreshCw className={`h-3 w-3 ${looking ? "animate-spin" : ""}`} /> {stream.live ? "Get the latest minutes" : "Check again"}
        </button>
      </div>
      <p className="text-muted-foreground">
        {stream.live
          ? `${channel} is live${stream.seconds > 0 ? `, on air for ${fmt(stream.seconds)}` : ""}. Clips come from what has been streamed so far; Kick’s recording runs about a minute behind.`
          : `${channel} isn’t streaming now. This is the last stream${began ? `, from ${began}` : ""}${stream.seconds > 0 ? ` (${fmt(stream.seconds)})` : ""}.`}
      </p>
    </div>
  );
}

// ─── Step 1: Input with auto-extraction ──────────────────────────────────────
function StepInput({ apiKey, layout, uploadSource, onLayoutChange, onNext }: {
  apiKey: string;
  uploadSource?: UploadSource;
  /** Video style for every clip of this video; null lets the AI pick per clip. */
  layout: VideoLayout | null;
  onLayoutChange: (layout: VideoLayout | null) => void;
  onNext: (v: {
    videoId: number; title: string; url: string;
    /** The source's own title and channel, for titles that name its people. */
    sourceTitle: string; channel: string;
    transcript: string; duration: number; transcribeSpeech: boolean; analysisRange?: AnalysisRange;
    words: { word: string; start: number; end: number }[];
    heatmap: { start: number; end: number; value: number }[];
    chapters: { start: number; end: number; title: string }[];
  }) => void
}) {
  const [transcribeSpeech, setTranscribeSpeech] = useState(uploadSource?.transcribeSpeech ?? true);
  // Real word timings from the source caption track, when it had them.
  const [timedWords, setTimedWords] = useState<{ word: string; start: number; end: number }[]>([]);
  /**
   * YouTube's "most replayed" curve and chapters for this video.
   *
   * Measured engagement, so highlight detection can prioritise the seconds
   * viewers actually rewatched. Empty when the platform published neither.
   */
  const [heatmap, setHeatmap] = useState<{ start: number; end: number; value: number }[]>([]);
  const [chapters, setChapters] = useState<{ start: number; end: number; title: string }[]>([]);
  const [mode, setMode] = useState<"url"|"upload">(uploadSource ? "upload" : "url");
  const [url, setUrl] = useState("");
  const [title, setTitle] = useState(uploadSource?.title ?? "");
  const [transcript, setTranscript] = useState("");
  const [language, setLanguage] = useState(() => {
    try { const saved = localStorage.getItem("clip-maker-speech-language"); return LANGUAGES.some(l => l.code === saved) ? saved! : "auto"; }
    catch { return "auto"; }
  });
  useEffect(() => { try { localStorage.setItem("clip-maker-speech-language", language); } catch {} }, [language]);
  const [detectedLanguage, setDetectedLanguage] = useState("auto");
  const [showLangPicker, setShowLangPicker] = useState(false);
  const [file, setFile] = useState<File|null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [stage, setStage] = useState<Stage>("idle");
  const [videoMeta, setVideoMeta] = useState<{ title: string; duration: number; uploader: string } | null>(null);
  const [stageError, setStageError] = useState("");
  const [limitAnalysis, setLimitAnalysis] = useState(true);
  /* A Kick channel link (kick.com/name) is not a video: it stands for the
   * stream the channel has on air, or its last one. The server finds that
   * stream's recording, and everything from here on works on the recording
   * (`sourceUrl`) as it would on a video link. Kick writes the recording
   * while the stream runs, so a stream can be clipped before it ends. */
  const typedUrl = url.trim();
  const channel = mode === "url" ? kickChannel(typedUrl) : null;
  const [settledUrl, setSettledUrl] = useState("");
  useEffect(() => {
    /* Typing a link fires on every key; wait until it has settled. */
    const timer = window.setTimeout(() => setSettledUrl(typedUrl), 500);
    return () => window.clearTimeout(timer);
  }, [typedUrl]);
  // The precompiled backend does not expose a generated router type.
  const kick = (trpc as any).extract.kickStream.useQuery({ url: settledUrl }, {
    enabled: Boolean(channel) && settledUrl === typedUrl, staleTime: 15_000, retry: false, refetchOnWindowFocus: false,
  });
  const stream = channel && settledUrl === typedUrl ? (kick.data as KickStream | null | undefined) ?? null : null;
  const sourceUrl = stream?.url ?? typedUrl;
  /* Counts "Get the latest minutes": the player opens the recording again. */
  const [streamRefreshes, setStreamRefreshes] = useState(0);
  /* The video's length once the player knows it. A full video may be any
   * length; a long one gets a note that it takes a while. */
  const [sourceLength, setSourceLength] = useState<{ url: string; seconds: number } | null>(null);
  const knownLength = sourceLength?.url === sourceUrl ? sourceLength.seconds : null;
  const longVideo = knownLength != null && knownLength > LONG_VIDEO_SECONDS;
  const [rangeStart, setRangeStart] = useState("0:00");
  const [rangeEnd, setRangeEnd] = useState("5:00");
  const rangeFrom = parseAnalysisTime(rangeStart);
  const rangeTo = parseAnalysisTime(rangeEnd);
  const requestedRange = rangeFrom != null && rangeTo != null && rangeTo > rangeFrom
    && rangeTo - rangeFrom <= MAX_ANALYSIS_RANGE_SECONDS ? { start: rangeFrom, end: rangeTo } : undefined;
  const resetRangeResult = () => {
    if (stage === "done") {
      setTranscript("");
      setTimedWords([]);
    }
    setStage("idle");
  };
  /** Chooses the last `minutes` of a video `length` seconds long. */
  const chooseLatest = (minutes: number, length: number) => {
    const end = Math.floor(length);
    const chosen = { start: fmt(Math.max(0, end - minutes * 60)), end: fmt(end) };
    setRangeStart(chosen.start);
    setRangeEnd(chosen.end);
    resetRangeResult();
    return chosen;
  };
  /* A stream on air opens on its latest ten minutes: that is what someone
   * clipping a live stream is after, and the picker would otherwise start
   * three hours back at 0:00. Done once per time the recording is opened,
   * and again while the player is still finding the recording's end (its
   * first reading can be half a minute short), unless the part was changed
   * by hand in between. */
  const openedOnLatest = useRef<{ opened: string; start: string; end: string } | null>(null);
  const learnLength = (seconds: number) => {
    setSourceLength({ url: sourceUrl, seconds });
    if (!stream?.live) return;
    const opened = `${sourceUrl}#${streamRefreshes}`;
    const before = openedOnLatest.current;
    if (before?.opened === opened && (before.start !== rangeStart || before.end !== rangeEnd)) return;
    openedOnLatest.current = { opened, ...chooseLatest(10, seconds) };
  };
  const fileRef = useRef<HTMLInputElement>(null);
  const utils = trpc.useUtils();

  const createVideo = trpc.videos.create.useMutation({
    onSuccess: async () => {
      await utils.videos.list.invalidate();
    },
    onError: (err) => toast.error(err.message),
  });

  const { transcribe: transcribeSource, progress: transcriptionProgress } = useSourceTranscription();
  const [analysisRange, setAnalysisRange] = useState<AnalysisRange>();

  /** Set when transcription came back empty, so the person can go on without it. */
  const [noTranscript, setNoTranscript] = useState(false);

  type Found = {
    transcript: string;
    words: { word: string; start: number; end: number }[];
    meta: { title: string; duration: number; uploader: string } | null;
    language: string;
    heatmap: { start: number; end: number; value: number }[];
    chapters: { start: number; end: number; title: string }[];
    analysisRange?: AnalysisRange;
  };

  /**
   * Reads the video and transcribes it. Resolves to what was found, or null
   * when there is nothing to find highlights in (the reason is then shown).
   * A transcript pasted by hand is used as it is.
   */
  const extract = async (): Promise<Found | null> => {
    const pasted = transcript.trim();
    setStage("fetching-info");
    setStageError("");
    setNoTranscript(false);
    try {
      const result = await transcribeSource({
        url: sourceUrl,
        language,
        allowSpeechToText: transcribeSpeech && !pasted,
        quickImport: true,
        analysisRange: limitAnalysis ? requestedRange : undefined,
        /* A recording has no name of its own; Kick told us the stream's. */
        ...(stream ? {
          sourceTitle: stream.title || undefined, sourceChannel: stream.channel,
          sourceLanguage: stream.language !== "auto" ? stream.language : undefined,
        } : {}),
      }, setStage);
      const found: Found = {
        transcript: pasted || result.transcript,
        words: pasted ? [] : result.words ?? [],
        meta: { title: result.title, duration: result.duration, uploader: result.uploader },
        language: result.language ?? "auto",
        // Real viewer rewatch data, when YouTube published it for this video.
        heatmap: result.heatmap ?? [],
        chapters: result.chapters ?? [],
        analysisRange: result.analysisRange,
      };
      setTranscript(found.transcript);
      setTimedWords(found.words);
      setDetectedLanguage(found.language);
      setHeatmap(found.heatmap);
      setChapters(found.chapters);
      setAnalysisRange(found.analysisRange);
      setVideoMeta(found.meta);
      if (!title.trim()) setTitle(result.title);
      if (result.skipped && result.note) toast.info(result.note);
      if (!result.skipped && transcribeSpeech && !found.transcript.trim()) {
        // Music, sport and visual comedy can have no intelligible speech.
        // Still save the source so the next step can inspect its frames.
        toast.info(result.note || "No speech found. Continuing with visual analysis.");
      }
      return found;
    } catch (error) {
      const message = error instanceof Error ? error.message : "Video analysis failed.";
      setStage("error");
      setStageError(message);
      toast.error(message);
      return null;
    }
  };

  /** Saves the video row and moves on to the highlights. */
  const saveAndContinue = async (found: Found) => {
    const name = (title.trim() || found.meta?.title || "Untitled video").slice(0, 512);
    setStage("saving");
    const videoResult = await createVideo.mutateAsync({
      title: name,
      sourceType: "url",
      sourceUrl,
      transcript: found.transcript.trim() || undefined,
      duration: found.meta?.duration || undefined,
      transcriptWords: found.words.length > 0 ? found.words : undefined,
      captionLanguage: language === "auto" ? found.language : language,
      transcriptionEnabled: transcribeSpeech,
    }).catch(() => null);
    if (!videoResult) {
      // The mutation has already said why; Continue tries the save again.
      setStage("done");
      return;
    }
    // No video import here: only the parts of the video the chosen clips
    // need are fetched, starting as soon as the highlights are known.
    onNext({
      videoId: videoResult.id,
      title: name,
      url: sourceUrl,
      sourceTitle: found.meta?.title ?? "",
      channel: found.meta?.uploader ?? "",
      transcript: found.transcript,
      duration: found.meta?.duration ?? 0,
      transcribeSpeech,
      // Carried forward so highlight detection can anchor clips to the words
      // actually spoken instead of estimating times from the text.
      words: found.words,
      // Measured engagement signals, when the platform exposed them.
      heatmap: found.heatmap,
      chapters: found.chapters,
      analysisRange: found.analysisRange,
    });
  };

  /* What has been found so far, for going on without a transcript. */
  const foundSoFar = (): Found => ({
    transcript, words: timedWords, meta: videoMeta, language: detectedLanguage, heatmap, chapters, analysisRange,
  });

  const selectFile = (selected: File | null) => {
    setFile(selected);
    setStage("idle");
    setTranscript("");
    setTimedWords([]);
    if (selected && (!title || title === file?.name.replace(/\.[^.]+$/, ""))) {
      setTitle(selected.name.replace(/\.[^.]+$/, "").slice(0, 512));
    }
  };

  /*
   * The one button of this step. A link is read, transcribed and saved in one
   * go, with the processing screen shown, and the highlights are looked for as
   * soon as the next step opens. An upload is sent and transcribed by the server.
   */
  const handleProceed = async () => {
    if (mode === "url") {
      if (!url.trim()) { toast.error("Please enter a video URL"); return; }
      if (channel && !stream) {
        toast.error(kick.error?.message ?? "Still looking for this channel’s stream. Try again in a moment.");
        return;
      }
      if (limitAnalysis && !requestedRange) return;
      /* Already read (a save that failed is simply tried again). */
      const found = stage === "done" ? foundSoFar() : await extract();
      if (found) await saveAndContinue(found);
      return;
    }
    if (!title.trim()) { toast.error("Please enter a title"); return; }
    if (!file || stage === "uploading") return;
    setStage("uploading");
    setStageError("");
    const parameters = new URLSearchParams({
      title: title.trim(),
      captions: transcribeSpeech ? "on" : "off",
      language,
    });
    try {
      const response = await fetch(`/api/media/upload?${parameters}`, {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/octet-stream" },
        body: file,
      });
      const result = await response.json().catch(() => null);
      if (!response.ok || !result?.id) {
        if (response.status === 413) throw new Error("This file is too large to upload. Trim the part you want to analyze or choose a smaller file.");
        throw new Error(result?.error ?? "Upload failed. Check your connection and try again.");
      }
      void utils.videos.list.invalidate();
      if (result.note) toast.info(result.note);
      onNext({
        videoId: result.id, title: title.trim(), url: "", duration: result.duration,
        sourceTitle: title.trim(), channel: "",
        transcribeSpeech, transcript: result.transcript, words: result.words, heatmap: [], chapters: [],
      });
    } catch (error) {
      setStage("error");
      setStageError(error instanceof Error ? error.message : "Upload failed. Try again.");
    }
  };

  const isExtracting = stage !== "idle" && stage !== "done" && stage !== "error";
  if (isExtracting) {
    return <ProcessingScreen
      status={stage === "downloading" && mode === "url" && limitAnalysis
        ? "Downloading selected time range…"
        : STAGE_LABELS[stage]}
      progress={stage === "transcribing" ? transcriptionProgress : undefined}
    />;
  }

  return (
    /* "backwards", not the class's "both": a transform left on this element
     * after the entry animation would pin the range picker's mini player to
     * this form instead of the screen. The animation looks the same. */
    <div className="max-w-2xl mx-auto animate-slide-up" style={{ animationFillMode: "backwards" }}>
      <div className="mb-6">
        <h2 className="text-2xl font-black text-foreground mb-1" style={{ fontFamily: "Montserrat, sans-serif" }}>Add Your Video</h2>
        <p className="text-sm text-muted-foreground">Paste a video link or upload a file and press Continue. We read the video, transcribe it and find its best moments for you.</p>
      </div>

      {!apiKey && <NoKeyWarning />}

      {/* Video style, chosen once for every clip made from this video */}
      <div className="glass rounded-2xl p-4 mb-5">
        <p className="text-sm font-bold text-foreground">Video style</p>
        <p className="text-xs text-muted-foreground mb-3">Choose Auto for a style tailored to each clip, or pick one style for all clips.</p>
        <VideoStylePicker value={layout} onChange={onLayoutChange} allowAuto />
      </div>

      {/* Speech can help choose highlights even when exports have captions off. */}
      <button
        type="button"
        role="switch"
        aria-checked={transcribeSpeech}
        onClick={() => { setTranscribeSpeech(v => !v); setStage("idle"); setTranscript(""); setTimedWords([]); }}
        className="w-full glass rounded-2xl p-4 mb-5 flex items-center gap-3 text-left transition-colors hover:bg-secondary/30">
        <Captions className="w-5 h-5 shrink-0" style={{ color: transcribeSpeech ? "var(--coral)" : "var(--muted-foreground)" }} />
        <div className="flex-1 min-w-0">
          <p className="text-sm font-bold text-foreground">Transcribe speech for highlights</p>
          <p className="text-xs text-muted-foreground">
            {transcribeSpeech
              ? "Use spoken moments to help find the best clips."
              : "Skip speech recognition for faster analysis."}
          </p>
        </div>
        <div className={`relative w-11 h-6 rounded-full shrink-0 transition-colors ${transcribeSpeech ? "" : "bg-secondary"}`}
          style={transcribeSpeech ? { background: "var(--mint)" } : {}}>
          <div className={`absolute top-0.5 w-5 h-5 rounded-full bg-white transition-all ${transcribeSpeech ? "left-[22px]" : "left-0.5"}`} />
        </div>
      </button>

      {/* Mode toggle */}
      <div className="flex gap-2 p-1 rounded-xl bg-secondary/40 mb-6 w-fit">
        {(["url","upload"] as const).map(m => (
          <button key={m} onClick={() => { setMode(m); setStage("idle"); setTranscript(""); setTimedWords([]); setVideoMeta(null); setHeatmap([]); setChapters([]); }}
            className={`flex items-center gap-2 px-5 py-2 rounded-lg text-sm font-semibold transition-all duration-200 ${mode === m ? "text-white" : "text-muted-foreground hover:text-foreground"}`}
            style={mode === m ? { background: "var(--cobalt)" } : {}}>
            {m === "url" ? <Link2 className="w-4 h-4" /> : <Upload className="w-4 h-4" />}
            {m === "url" ? "Video URL" : "Upload File"}
          </button>
        ))}
      </div>

      <div className="space-y-5">
        {/* URL input */}
        {mode === "url" && (
          <div className="space-y-2">
            <label className="text-sm font-medium text-foreground">Video URL</label>
            <div className="flex gap-2">
              <div className="relative flex-1">
                <Youtube className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
                <input type="url" value={url} onChange={e => { setUrl(e.target.value); setStage("idle"); setTranscript(""); setTimedWords([]); setVideoMeta(null); setHeatmap([]); setChapters([]); }}
                  placeholder="https://youtube.com/watch?v=... or any video URL"
                  className="w-full pl-10 pr-4 py-3 rounded-xl bg-input border border-border text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-primary/50 focus:border-primary transition-all text-sm" />
              </div>
              {/* Language picker */}
              <div className="relative">
                <button onClick={() => setShowLangPicker(v => !v)}
                  className="flex items-center gap-1.5 px-3 py-3 rounded-xl bg-secondary/60 hover:bg-secondary text-sm font-semibold text-foreground transition-colors whitespace-nowrap">
                  <Globe2 className="w-4 h-4" />
                  {LANGUAGES.find(l => l.code === language)?.label ?? language}
                  <ChevronDown className="w-3 h-3" />
                </button>
                {showLangPicker && (
                  <div className="absolute right-0 top-full mt-1 z-20 glass rounded-xl shadow-xl border border-border p-1 w-40 max-h-48 overflow-y-auto">
                    {LANGUAGES.map(l => (
                      <button key={l.code} onClick={() => {
                        setShowLangPicker(false);
                        if (l.code === language) return;
                        setLanguage(l.code);
                        setStage("idle");
                        setTranscript("");
                        setTimedWords([]);
                      }}
                        className={`w-full text-left px-3 py-2 rounded-lg text-xs font-semibold transition-colors ${language === l.code ? "text-white" : "text-muted-foreground hover:text-foreground hover:bg-secondary/60"}`}
                        style={language === l.code ? { background: "var(--cobalt)" } : {}}>
                        {l.label}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </div>
            <p className="text-xs text-muted-foreground">Supports YouTube, Kick, Twitch, Vimeo, Twitter/X, TikTok, direct MP4 links, and 1000+ sites via yt-dlp. A Kick channel link (kick.com/name) opens the stream that is live now.</p>
            {channel && (
              <KickStreamCard channel={channel} stream={stream} error={kick.error?.message ?? ""}
                looking={settledUrl !== typedUrl || kick.isFetching}
                onRefresh={() => { setStreamRefreshes((n) => n + 1); void kick.refetch(); }} />
            )}
            <p className="text-xs text-muted-foreground">For Moroccan videos, select Moroccan Darija. Auto-detect identifies Arabic but cannot reliably identify the dialect.</p>
            <fieldset className="space-y-2 rounded-xl border border-border px-3 py-3">
              <legend className="px-1 text-sm font-semibold">Analyze</legend>
              <div className="flex flex-wrap gap-4 text-sm">
                <label className="flex items-center gap-2">
                  <input type="radio" name="analysis-scope" checked={limitAnalysis}
                    onChange={() => { setLimitAnalysis(true); resetRangeResult(); }} />
                  Part of the video
                </label>
                <label className="flex items-center gap-2">
                  <input type="radio" name="analysis-scope" checked={!limitAnalysis}
                    onChange={() => { setLimitAnalysis(false); resetRangeResult(); }} />
                  Full video
                </label>
              </div>
              {longVideo && !limitAnalysis && knownLength != null && (
                <p className="text-xs text-muted-foreground">
                  This video is {fmt(knownLength)} long. Transcribing all of it can take as long as the video itself: keep this page open until it finishes. A part of up to {MAX_ANALYSIS_RANGE_SECONDS / 60} minutes is quicker.
                </p>
              )}
              {limitAnalysis && (
                <>
                  {/* Watch the video and pick the part, in the browser: the
                   * server downloads nothing until Continue. */}
                  {/* A channel link has nothing to play until its stream is found. */}
                  {(!channel || stream) && (
                    <RangePicker url={sourceUrl} version={streamRefreshes} start={rangeFrom} end={rangeTo} maxLength={MAX_ANALYSIS_RANGE_SECONDS}
                      onDuration={learnLength}
                      onChange={(from, to) => { setRangeStart(fmt(from)); setRangeEnd(fmt(to)); resetRangeResult(); }} />
                  )}
                  {stream?.live && knownLength != null && (
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <span className="font-semibold text-muted-foreground">Latest</span>
                      {[5, 10, 30, 60].filter((minutes, index) => index === 0 || knownLength > minutes * 30).map((minutes) => (
                        <button key={minutes} type="button" onClick={() => chooseLatest(minutes, knownLength)}
                          className="rounded-lg border border-border px-2.5 py-1.5 font-semibold text-foreground transition-colors hover:bg-secondary/60">
                          {minutes === 60 ? "1 hour" : `${minutes} min`}
                        </button>
                      ))}
                    </div>
                  )}
                  <div className="grid grid-cols-2 gap-3">
                    <label className="text-xs font-semibold">Start time
                      <input value={rangeStart} onChange={e => { setRangeStart(e.target.value); resetRangeResult(); }}
                        className="mt-1 w-full rounded-lg border border-border bg-input px-3 py-2 text-sm" placeholder="0:00" />
                    </label>
                    <label className="text-xs font-semibold">End time
                      <input value={rangeEnd} onChange={e => { setRangeEnd(e.target.value); resetRangeResult(); }}
                        className="mt-1 w-full rounded-lg border border-border bg-input px-3 py-2 text-sm" placeholder="5:00" />
                    </label>
                  </div>
                  <p className="text-xs text-muted-foreground">
                    {requestedRange
                      ? "Find automatic highlights in this range. Times use minutes:seconds, or hours:minutes:seconds."
                      : `Enter a valid start and end time up to ${MAX_ANALYSIS_RANGE_SECONDS / 60} minutes apart, like 1:05:00 to 1:35:00.`}
                  </p>
                </>
              )}
            </fieldset>
          </div>
        )}

        {/* File upload */}
        {mode === "upload" && (
          <div className="space-y-2">
            <label className="text-sm font-medium text-foreground">Video File</label>
            <div
              onDragOver={e => { e.preventDefault(); setDragOver(true); }}
              onDragLeave={() => setDragOver(false)}
              onDrop={e => { e.preventDefault(); setDragOver(false); if (e.dataTransfer.files[0]) selectFile(e.dataTransfer.files[0]); }}
              onClick={() => fileRef.current?.click()}
              className={`relative flex flex-col items-center justify-center gap-3 p-8 rounded-2xl border-2 border-dashed cursor-pointer transition-all duration-200 ${dragOver ? "border-primary bg-primary/5" : "border-border hover:border-primary/50 hover:bg-secondary/30"}`}>
              <input ref={fileRef} type="file" accept="video/*,audio/*" className="hidden"
                aria-label="Video or audio file"
                onChange={e => { const f = e.target.files?.[0]; if (f) selectFile(f); e.target.value = ""; }} />
              {file ? (
                <>
                  <CheckCircle2 className="w-8 h-8" style={{ color: "var(--mint)" }} />
                  <p className="text-sm font-semibold text-foreground">{file.name}</p>
                  <p className="text-xs text-muted-foreground">{(file.size / (1024*1024)).toFixed(1)} MB</p>
                  <button type="button" aria-label="Remove selected file" onClick={e => { e.stopPropagation(); selectFile(null); }}
                    className="absolute top-3 right-3 p-1.5 rounded-lg text-muted-foreground hover:text-destructive hover:bg-destructive/10 transition-colors"><X className="w-4 h-4" /></button>
                </>
              ) : (
                <>
                  <FileVideo className="w-8 h-8" style={{ color: "var(--cobalt)" }} />
                  <button type="button" className="text-sm font-semibold text-foreground"
                    onClick={e => { e.stopPropagation(); fileRef.current?.click(); }}>Choose a video or audio file</button>
                  <p className="text-xs text-muted-foreground">MP4, MOV, AVI, WebM, MP3, or WAV · up to 500 MB</p>
                </>
              )}
            </div>
            {transcribeSpeech && (
              <label className="flex items-center gap-3 text-sm font-medium">
                Caption language
                <select value={language} onChange={e => setLanguage(e.target.value)}
                  className="rounded-lg border border-border bg-input px-3 py-2">
                  {LANGUAGES.map(option => <option key={option.code} value={option.code}>{option.label}</option>)}
                </select>
              </label>
            )}
          </div>
        )}

        {/* Error state */}
        {stage === "error" && stageError && (
          <div role="alert" className="glass rounded-2xl p-4 border border-destructive/30">
            <div className="flex items-center gap-2 mb-1">
              <AlertCircle className="w-4 h-4 text-destructive" />
              <span className="text-sm font-semibold text-destructive">
                {mode === "upload" ? "Upload failed" : noTranscript ? "No transcript" : "Couldn’t read this video"}
              </span>
            </div>
            <p className="text-xs text-muted-foreground">{stageError}</p>
            {mode === "url" && noTranscript && (
              <button type="button" onClick={() => void saveAndContinue(foundSoFar())} disabled={createVideo.isPending}
                className="mt-3 rounded-lg border border-border px-3 py-1.5 text-xs font-semibold text-foreground hover:bg-secondary/60 transition-colors disabled:opacity-40">
                Continue without a transcript and pick the clip by hand
              </button>
            )}
          </div>
        )}

        {/* Video metadata card */}
        {videoMeta && stage === "done" && (
          <div className="glass rounded-2xl p-4 flex items-center gap-3 border border-green-500/20">
            <CheckCircle2 className="w-5 h-5 shrink-0" style={{ color: "var(--mint)" }} />
            <div className="flex-1 min-w-0">
              <p className="text-sm font-bold text-foreground truncate">{videoMeta.title}</p>
              <p className="text-xs text-muted-foreground">
                {videoMeta.uploader && <span>{videoMeta.uploader} · </span>}
                {videoMeta.duration > 0 && <span>{fmt(videoMeta.duration)} duration</span>}
              </p>
            </div>
          </div>
        )}

        {/* Transcript is extracted and stored silently — only show a
            compact status, not the full text, so the UI stays clean. */}
        {transcribeSpeech && (stage === "done" || transcript) && transcript.trim() && (
          <div className="flex items-center gap-2 text-xs">
            <Captions className="w-4 h-4 shrink-0" style={{ color: "var(--coral)" }} />
            <span className="text-muted-foreground">
              {transcript.trim().split(/\s+/).length} words extracted
              {timedWords.length > 0 && " · speech-synced"}
            </span>
            <button onClick={() => { setTranscript(""); setTimedWords([]); setStage("idle"); }}
              className="text-muted-foreground hover:text-foreground transition-colors ml-auto">
              Clear
            </button>
          </div>
        )}

        {/* Manual transcript fallback — kept minimal */}
        {mode === "url" && transcribeSpeech && stage === "idle" && !transcript && (
          <div className="space-y-2">
            <label className="text-xs font-medium text-muted-foreground flex items-center gap-2">
              <Captions className="w-3.5 h-3.5" />
              Or paste a transcript manually
            </label>
            <textarea
              dir="auto"
              value={transcript}
              onChange={e => setTranscript(e.target.value)}
              rows={3}
              placeholder="Paste transcript here if you already have one…"
              className="w-full px-4 py-3 rounded-xl bg-input border border-border text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-primary/50 focus:border-primary transition-all text-sm resize-none leading-relaxed"
            />
          </div>
        )}

        {/* Title */}
        <div className="space-y-2">
          <label className="text-sm font-medium text-foreground">
            Video Title{mode === "url" && <span className="font-normal text-muted-foreground"> (optional)</span>}
          </label>
          <input type="text" value={title} maxLength={512} onChange={e => setTitle(e.target.value)}
            placeholder={videoMeta?.title ?? (mode === "url" ? "Leave empty to use the video’s own title" : "e.g. Top 5 Moments from My Podcast")}
            className="w-full px-4 py-3 rounded-xl bg-input border border-border text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-primary/50 focus:border-primary transition-all text-sm" />
        </div>

        {/* The one button: read, transcribe and save, then on to the highlights. */}
        <button
          onClick={handleProceed}
          disabled={createVideo.isPending || (mode === "upload" ? !file || !title.trim() : !url.trim() || Boolean(channel && !stream) || (limitAnalysis && !requestedRange))}
          className="w-full flex items-center justify-center gap-2 py-3.5 rounded-xl font-bold text-sm text-white transition-all hover:opacity-90 disabled:opacity-40 disabled:cursor-not-allowed glow-blue"
          style={{ background: "linear-gradient(135deg, var(--cobalt), oklch(0.55 0.22 270))" }}>
          {stage === "error" && mode === "url"
              ? <><RefreshCw className="w-4 h-4" /> Try again</>
              : <><ArrowRight className="w-4 h-4" /> {mode === "upload" ? "Upload & Continue" : "Continue"}</>}
        </button>
      </div>
    </div>
  );
}

/**
 * Fallback for step 2 when there is no transcript to analyse.
 *
 * Lets the user enter clip ranges directly when automatic analysis cannot
 * suggest clips.
 */
function ManualClipPicker({ videoTitle, videoDuration, onNext }: {
  videoTitle: string; videoDuration: number;
  onNext: (clips: Highlight[], reelTitle: string) => void;
}) {
  const [start, setStart] = useState("0:00");
  const [end, setEnd] = useState(() => String(Number(Math.min(45, videoDuration || 45).toFixed(3))));
  const [reelTitle, setReelTitle] = useState(videoTitle);

  // Accepts "m:ss", "h:mm:ss" or a plain number of seconds.
  const parseTime = (s: string): number | null => {
    const t = s.trim();
    if (!t) return null;
    if (!/^\d+(?::\d{1,2}){0,2}(?:\.\d{1,3})?$/.test(t)) return null;
    const secs = t.split(":").reduce((acc, p) => acc * 60 + Number(p), 0);
    return Number.isFinite(secs) ? secs : null;
  };

  const startSec = parseTime(start);
  const endSec = parseTime(end);
  const valid =
    startSec !== null && endSec !== null && endSec > startSec &&
    (videoDuration <= 0 || endSec <= videoDuration + 0.001);
  const length = valid ? endSec! - startSec! : 0;

  const proceed = () => {
    if (!valid) return;
    onNext(
      [{
        id: 1,
        title: reelTitle.trim() || videoTitle || "Clip 1",
        startTime: startSec!,
        endTime: endSec!,
        engagementScore: 0,
        reason: "Range chosen manually.",
      }],
      reelTitle.trim() || videoTitle,
    );
  };

  return (
    <div className="max-w-2xl mx-auto animate-slide-up">
      <div className="mb-6">
        <h2 className="text-2xl font-black text-foreground mb-1" style={{ fontFamily: "Montserrat, sans-serif" }}>Choose Your Clip</h2>
        <p className="text-sm text-muted-foreground">From: <span className="text-foreground font-medium">{videoTitle}</span></p>
      </div>

      <div className="glass rounded-2xl p-5 space-y-4 mb-5">
        <div className="grid grid-cols-2 gap-4">
          <div className="space-y-2">
            <label className="text-sm font-medium text-foreground">Start</label>
            <input type="text" aria-label="Clip start" value={start} onChange={e => setStart(e.target.value)} placeholder="0:00"
              className="w-full px-4 py-3 rounded-xl bg-input border border-border text-foreground font-mono focus:outline-none focus:ring-2 focus:ring-primary/50 focus:border-primary transition-all text-sm" />
          </div>
          <div className="space-y-2">
            <label className="text-sm font-medium text-foreground">End</label>
            <input type="text" aria-label="Clip end" value={end} onChange={e => setEnd(e.target.value)} placeholder="0:45"
              className="w-full px-4 py-3 rounded-xl bg-input border border-border text-foreground font-mono focus:outline-none focus:ring-2 focus:ring-primary/50 focus:border-primary transition-all text-sm" />
          </div>
        </div>

        <div className="space-y-2">
          <label className="text-sm font-medium text-foreground">Clip Title</label>
          <input type="text" value={reelTitle} onChange={e => setReelTitle(e.target.value)}
            placeholder={videoTitle || "My clip"}
            className="w-full px-4 py-3 rounded-xl bg-input border border-border text-foreground focus:outline-none focus:ring-2 focus:ring-primary/50 focus:border-primary transition-all text-sm" />
        </div>

        <div className="flex items-center gap-2 text-xs">
          {valid ? (
            <>
              <Clock className="w-3.5 h-3.5" style={{ color: "var(--mint)" }} />
              <span className="text-muted-foreground">
                {length}s clip
                {videoDuration > 0 && <> · source is {fmt(videoDuration)} long</>}
              </span>
            </>
          ) : (
            <>
              <AlertCircle className="w-3.5 h-3.5 text-destructive" />
              <span className="text-destructive">
                {videoDuration > 0
                  ? `Enter a valid range within 0:00–${fmt(videoDuration)} (end after start).`
                  : "Enter a valid range — end must be after start."}
              </span>
            </>
          )}
        </div>
      </div>

      <button onClick={proceed} disabled={!valid}
        className="w-full flex items-center justify-center gap-2 py-3.5 rounded-xl font-bold text-sm text-white transition-all hover:opacity-90 disabled:opacity-40 disabled:cursor-not-allowed glow-blue"
        style={{ background: "linear-gradient(135deg, var(--cobalt), oklch(0.55 0.22 270))" }}>
        Use This Clip <ArrowRight className="w-4 h-4" />
      </button>
    </div>
  );
}

// ─── Step 2: Highlights ───────────────────────────────────────────────────────
function StepHighlights({
  videoId, layout, videoTitle, sourceTitle, channel, transcript, apiKey, model, videoDuration,
  transcriptWords, heatmap, chapters, titleLanguage, onTitleLanguageChange,
  detected, onDetected, pickedIds, onNext, analysisRange, onUploadSource
}: {
  videoId: number | null;
  /** Video style chosen in the first step; null uses the AI's pick per clip. */
  layout: VideoLayout | null;
  /** The source's own title and channel: the names the clip titles should use. */
  sourceTitle: string; channel: string;
  videoTitle: string; transcript: string; apiKey: string; model: string;
  videoDuration: number;
  /** Word timings, so detected clips land on the words actually spoken. */
  transcriptWords: { word: string; start: number; end: number }[];
  /** YouTube's most-replayed curve, when available — real engagement data. */
  heatmap: { start: number; end: number; value: number }[];
  chapters: { start: number; end: number; title: string }[];
  titleLanguage: string;
  onTitleLanguageChange: (language: string) => void;
  /** What the AI found earlier for this video, so coming back here does not ask again. */
  detected: Detected | null;
  onDetected: (detected: Detected) => void;
  /** Ids picked last time, when coming back to this step. */
  pickedIds: number[];
  analysisRange?: AnalysisRange;
  onUploadSource?: () => void;
  onNext: (clips: Highlight[], reelTitle: string) => void
}) {
  const [found, setFound] = useState<Detected | null>(detected);
  const [selected, setSelected] = useState<Set<number>>(() => new Set(
    pickedIds.length > 0 ? pickedIds : detected?.highlights.map(h => h.id) ?? [],
  ));
  const [reelTitle, setReelTitle] = useState(detected?.reelTitle ?? "");
  const [manual, setManual] = useState(false);
  /* The kind of video is always detected automatically. */
  const contentType = "auto";
  /** The title language the shown highlights were written in. */
  const generatedLanguage = found?.language ?? "";

  /* Fetches clip parts of the video in the background (see onSuccess below). */
  const prefetch = trpc.videos.prefetch.useMutation();
  const detect = trpc.gemini.detectHighlights.useMutation({
    onSuccess: (data) => {
      const next: Detected = { highlights: data.highlights, reelTitle: data.reelTitle, language: titleLanguage,
        visualWarning: data.visualWarning ?? (data.analysisMode === "speech" ? data.analysisNote : undefined),
        contentType: data.contentType, requestedType: contentType };
      setFound(next);
      onDetected(next);
      setReelTitle(data.reelTitle);
      setSelected(new Set(data.highlights.map(h => h.id)));
      /* Every suggestion starts out selected, so start fetching their parts
       * of the video now, best first, together with the framing each will be
       * exported with. By the time the next step opens they are ready to
       * preview, and the export only has to render them. */
      if (videoId != null && data.highlights.length > 0) {
        prefetch.mutate({
          id: videoId,
          ranges: data.highlights.slice(0, 12).map(h => ({
            startTime: h.startTime, endTime: h.endTime, style: clipVideoStyle(h, layout),
          })),
        });
      }
      toast.success(
        data.heatPeaksUsed > 0
          ? `Found ${data.highlights.length} moments, guided by ${data.heatPeaksUsed} most-replayed peaks.`
          : `Found ${data.highlights.length} clip suggestions.`
      );
      /*
       * Without word timings the boundaries are the model's estimate from the
       * text, so they can drift from what the title describes. Say so rather
       * than letting a mismatched clip look like a bug.
       */
      if (!data.hasWordTimings && data.analysisMode !== "visual-and-speech") {
        toast.info("This transcript has no word timings, so clip times are approximate. Nudge the start/end in the editor if a clip looks off.");
      }
    },
    onError: (err) => toast.error(`AI error: ${err.message}`),
  });

  /** Everything the detector needs, including whichever signals this source had. */
  const detectInput = {
    transcript, model, apiKey, videoDuration, titleLanguage, contentType, analysisRange, videoId: videoId ?? undefined,
    autoStyle: layout == null,
    /* The names people search for are in the video's title, rarely in what is said. */
    sourceTitle: (sourceTitle || videoTitle).slice(0, 200) || undefined,
    channel: channel.slice(0, 200) || undefined,
    transcriptWords: transcriptWords.length > 0 ? transcriptWords : undefined,
    heatmap: heatmap.length > 0 ? heatmap : undefined,
    chapters: chapters.length > 0 ? chapters : undefined,
  };

  /* Runs by itself: pressing Continue on the first step already asked for it. */
  const autoStarted = useRef(false);
  useEffect(() => {
    if (manual || autoStarted.current || found || (!transcript.trim() && !videoId)) return;
    autoStarted.current = true;
    detect.mutate(detectInput);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const toggle = (id: number) => setSelected(prev => { const s = new Set(prev); s.has(id) ? s.delete(id) : s.add(id); return s; });
  const proceed = () => {
    if (!found) return;
    onNext(found.highlights.filter(h => selected.has(h.id)), reelTitle);
  };
  const highlights = found?.highlights ?? [];
  /* Also true for the moment before the request goes out, so the page opens
   * on the progress animation rather than on an empty list. */
  const analysing = detect.isPending || (!found && !detect.isError);

  // A saved video can be analysed visually even without a transcript.
  if (manual || (!transcript.trim() && !videoId)) {
    return (
      <ManualClipPicker
        videoTitle={videoTitle}
        videoDuration={videoDuration}
        onNext={onNext}
      />
    );
  }
  if (analysing) return <ProcessingScreen status="Finding the best moments…" />;

  return (
    <div className="max-w-2xl mx-auto animate-slide-up">
      <div className="mb-6">
        <h2 className="text-2xl font-black text-foreground mb-1" style={{ fontFamily: "Montserrat, sans-serif" }}>Highlights</h2>
        <p className="text-sm text-muted-foreground">Analyzing: <span className="text-foreground font-medium">{videoTitle}</span></p>
        <p className="mt-2 text-xs text-muted-foreground">Find spoken and visual moments in interviews, football, performances and mixed videos. Preview each suggestion before exporting.</p>
      </div>
      <label className="mb-4 block text-sm font-semibold text-foreground">
        Highlight title language
        <select value={titleLanguage}
          onChange={event => onTitleLanguageChange(event.target.value)}
          className="mt-1 block w-full rounded-lg border border-border bg-background px-3 py-2 text-sm">
          {LANGUAGES.map(({ code, label }) => (
            <option key={code} value={code}>{code === "auto" ? "Same as video" : label}</option>
          ))}
        </select>
      </label>
      {!apiKey && <NoKeyWarning />}
      <button type="button" onClick={() => setManual(true)}
        className="mb-4 rounded-lg border border-border px-4 py-2 text-sm font-semibold">
        Choose Clip Manually
      </button>
      {found?.visualWarning && !detect.isError && (
        <div role="status" className="glass mb-5 rounded-2xl border border-border px-4 py-3">
          <p className="text-sm text-foreground">{found.visualWarning}</p>
          {onUploadSource && (
            <button type="button" onClick={onUploadSource} className="mt-2 text-xs font-semibold text-primary underline underline-offset-4">
              Upload a video excerpt
            </button>
          )}
        </div>
      )}
      {detect.isError && (
        <div role="alert" className="glass rounded-2xl p-5 mb-5 border border-destructive/30">
          <div className="flex items-center gap-2 mb-2">
            <AlertCircle className="w-4 h-4 text-destructive" />
            <span className="text-sm font-semibold text-destructive">Analysis failed</span>
          </div>
          <p className="text-xs text-muted-foreground mb-3">{detect.error?.message}</p>
          <div className="flex flex-wrap items-center gap-3">
            <button type="button" onClick={() => detect.mutate(detectInput)}
              className="flex items-center gap-2 px-4 py-2 rounded-lg text-xs font-semibold text-white transition-all hover:opacity-80"
              style={{ background: "var(--cobalt)" }}>
              <RefreshCw className="w-3.5 h-3.5" /> Retry
            </button>
            {onUploadSource && detect.error?.data?.code === "PRECONDITION_FAILED" && (
              <button type="button" onClick={onUploadSource} className="text-xs font-semibold text-primary underline underline-offset-4">
                Upload a video excerpt
              </button>
            )}
          </div>
        </div>
      )}
      {highlights.length > 0 && (
        <>
          {reelTitle && (
            <div className="glass rounded-xl p-3 mb-4 flex items-center gap-3">
              <Wand2 className="w-4 h-4 shrink-0" style={{ color: "var(--mint)" }} />
              <div className="flex-1 min-w-0">
                <p className="text-xs text-muted-foreground">Suggested reel title:</p>
                <p dir="auto" className="text-sm font-bold text-foreground truncate">{reelTitle}</p>
              </div>
            </div>
          )}
          <div className="space-y-3 mb-6">
            {highlights.map(h => {
              const sel = selected.has(h.id);
              const color = h.engagementScore >= 90 ? "var(--mint)" : h.engagementScore >= 80 ? "var(--cobalt)" : "var(--amber)";
              return (
                <div key={h.id} onClick={() => toggle(h.id)}
                  className={`glass rounded-2xl p-4 cursor-pointer transition-all duration-200 border-2 ${sel ? "border-primary" : "border-transparent hover:border-border"}`}
                  style={sel ? { boxShadow: "0 0 0 1px oklch(0.62 0.22 255 / 0.3)" } : {}}>
                  <div className="flex items-start gap-3">
                    <div className={`w-6 h-6 rounded-full border-2 flex items-center justify-center shrink-0 mt-0.5 transition-all ${sel ? "border-primary" : "border-border"}`}
                      style={sel ? { background: "var(--cobalt)" } : {}}>
                      {sel && <CheckCircle2 className="w-3.5 h-3.5 text-white" />}
                    </div>
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center justify-between gap-2 mb-1">
                        <span dir="auto" className="text-sm font-bold text-foreground" style={{ fontFamily: "Montserrat, sans-serif" }}>{h.title}</span>
                        <span className="text-xs font-black px-2 py-0.5 rounded-full shrink-0" style={{ color, background: `${color}22` }}>{h.engagementScore}</span>
                      </div>
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground mb-2">
                        <span className="flex items-center gap-1"><Clock className="w-3 h-3" />{fmt(h.startTime)}–{fmt(h.endTime)}</span>
                        <span>{Math.round(h.endTime - h.startTime)}s</span>
                        <span>{VIDEO_STYLES[clipVideoStyle(h, layout)].label}</span>
                      </div>
                      <p dir="auto" className="text-xs text-muted-foreground italic">{h.reason}</p>
                      <div className="mt-2 h-1 rounded-full bg-secondary overflow-hidden">
                        <div className="h-full rounded-full" style={{ width:`${h.engagementScore}%`, background: color }} />
                      </div>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
          <div className="flex gap-3">
            <button onClick={() => detect.mutate(detectInput)}
              className="flex items-center gap-2 px-4 py-3 rounded-xl text-sm font-semibold text-muted-foreground bg-secondary/60 hover:text-foreground transition-colors">
              <RefreshCw className="w-4 h-4" /> {generatedLanguage === titleLanguage ? "Re-analyze" : "Regenerate in selected language"}
            </button>
            <button onClick={proceed} disabled={selected.size === 0 || generatedLanguage !== titleLanguage}
              className="flex-1 flex items-center justify-center gap-2 py-3 rounded-xl font-bold text-sm text-white transition-all hover:opacity-90 disabled:opacity-40 glow-blue"
              style={{ background: "linear-gradient(135deg, var(--cobalt), oklch(0.55 0.22 270))" }}>
              Continue with {selected.size} clip{selected.size !== 1 ? "s" : ""} <ArrowRight className="w-4 h-4" />
            </button>
          </div>
        </>
      )}
    </div>
  );
}

function useClipPreviewImport(
  videoId: number | null,
  clip: Highlight | undefined,
  video: { sourceUrl?: string | null; hostedStatus: string; hostedUrl?: string | null; hostedOffset?: number | null; hostedDuration?: number | null } | undefined,
  request: (input: { id: number; startTime: number; endTime: number; force: boolean }) => void,
) {
  const attempted = useRef("");
  const offset = video?.hostedOffset ?? 0;
  const coversClip = !clip || video?.hostedDuration == null || (
    clip.startTime >= offset - 0.15 && clip.endTime <= offset + video.hostedDuration + 0.15
  );
  const ready = video?.hostedStatus === "ready" && !!video.hostedUrl && coversClip;
  const canImport = videoId != null && !!clip && !!video?.sourceUrl;
  const importClip = canImport && clip && videoId != null ? () => request({
    id: videoId, startTime: clip.startTime, endTime: clip.endTime,
    force: video?.hostedStatus === "ready",
  }) : undefined;

  useEffect(() => {
    if (ready) {
      attempted.current = "";
      return;
    }
    if (!importClip || video?.hostedStatus === "downloading" || video?.hostedStatus === "error") return;
    const target = `${videoId}:${clip?.startTime}:${clip?.endTime}:${video?.hostedUrl ?? ""}`;
    if (attempted.current === target) return;
    attempted.current = target;
    importClip();
  }, [videoId, clip, video, ready, importClip]);

  return {
    hostedUrl: ready ? video?.hostedUrl : null,
    hostedStatus: (ready ? "ready" : video?.hostedStatus === "ready" ? "none" : video?.hostedStatus ?? "none") as
      "none" | "downloading" | "ready" | "error",
    importClip,
  };
}

// ─── Step 3: Subtitles ────────────────────────────────────────────────────────
function StepSubtitles({
  clips, videoId, layout, settings, onSettingsChange, onNext,
}: {
  clips: Highlight[];
  videoId: number | null;
  /** Video style chosen in the first step; null uses the AI's pick per clip. */
  layout: VideoLayout | null;
  settings: Record<number, ClipSettings>;
  onSettingsChange: (id: number, update: (current: ClipSettings) => ClipSettings) => void;
  onNext: () => void;
}) {
  // Which selected clip the preview is showing.
  const [previewIdx, setPreviewIdx] = useState(0);
  const clip = clips[previewIdx] ?? clips[0];
  const current = (clip && settings[clip.id]) || DEFAULT_CLIP_SETTINGS;
  const { style, captionsOn } = current;
  const activeLayout = current.layout ?? layout;
  const update = (apply: (value: ClipSettings) => ClipSettings) => {
    if (clip) onSettingsChange(clip.id, apply);
  };
  const changeStyle = (patch: Partial<SubStyle>, field?: OwnableCaptionField) => {
    update(value => ({
      ...value, style: {
        ...value.style, ...patch,
        own: field ? [...new Set([...(value.style.own ?? []), field])] : value.style.own,
      },
    }));
  };
  const { font } = style;
  const freePos = style.posX != null && style.posY != null ? { posX: style.posX, posY: style.posY } : null;
  const utils = trpc.useUtils();

  /*
   * Poll this specific video while the import runs, so the preview lights up on
   * its own. Fetching the row directly avoids depending on it being present in
   * a cached list.
   */
  const { data: video, error: videoError } = trpc.videos.get.useQuery(
    { id: videoId ?? 0 },
    { enabled: videoId != null, refetchInterval: 3000, retry: false }
  );
  const host = trpc.videos.host.useMutation({
    onSuccess: async () => {
      await utils.videos.get.invalidate();
      await utils.videos.list.invalidate();
    },
    onError: err => toast.error(`Import failed: ${err.message}`),
  });

  /*
   * Which selected clips are already imported, and where each plays from.
   * A clip that is on the server is shown straight from its own file, so
   * going to another clip and back never starts its import again. Polled
   * until every clip is in.
   */
  const ranges = useMemo(
    () => clips.slice(0, 12).map(c => ({ startTime: c.startTime, endTime: c.endTime })),
    [clips],
  );
  const [allImported, setAllImported] = useState(false);
  const { data: sectionData } = trpc.videos.sections.useQuery(
    { id: videoId ?? 0, ranges },
    { enabled: videoId != null && ranges.length > 0, refetchInterval: allImported ? false : 4000 },
  );
  const sections = (sectionData as { sections?: ({ url: string; offset: number; duration: number } | null)[] } | undefined)?.sections;
  useEffect(() => {
    setAllImported(!!sections && sections.length === ranges.length && sections.every(Boolean));
  }, [sections, ranges.length]);
  const section = sections?.[previewIdx] ?? null;

  /* Only a clip that is not on the server yet asks for its import. */
  const imported = useClipPreviewImport(videoId, section ? undefined : clip, video, host.mutate);
  const importClip = imported.importClip;
  const hostedUrl = section?.url ?? imported.hostedUrl;
  const hostedStatus = section ? "ready" as const : imported.hostedStatus;
  /* The playing file's t=0 is `hostedOffset` seconds into the original. */
  const hostedOffset = section?.offset ?? video?.hostedOffset ?? 0;

  /* Make sure every selected clip's part of the video is being fetched, with
   * the framing it will be exported in. The highlights step started this as
   * soon as the AI answered; asking again only moves the chosen clips up, as
   * the server shares a fetch that is already running. Switching the preview
   * to clip 2, 3, 4… and the export that follows then find them ready. */
  const prefetch = trpc.videos.prefetch.useMutation();
  const prefetched = useRef("");
  useEffect(() => {
    if (videoId == null || clips.length === 0) return;
    const key = `${videoId}:${clips.map(c => `${c.startTime}-${c.endTime}`).join(",")}`;
    if (prefetched.current === key) return;
    prefetched.current = key;
    const wanted = clips.slice(0, 12).map(c => ({ startTime: c.startTime, endTime: c.endTime, style: clipVideoStyle(c, layout) }));
    /* Best effort, with one more try: nothing breaks if it fails, the clips
     * are simply fetched when they are needed. */
    prefetch.mutateAsync({ id: videoId, ranges: wanted })
      .catch(() => new Promise(resolve => setTimeout(resolve, 4000)).then(() => prefetch.mutateAsync({ id: videoId, ranges: wanted })))
      .catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [videoId, clips]);

  /* The video style this clip will be exported in, imitated by the preview. */
  const requestedLayout = clip ? clipVideoLayout(clip, activeLayout) : null;
  const clipStyle = requestedLayout?.style ?? "normal";
  const checkAutoGaming = allowsAutoGaming(requestedLayout);
  const { data: library } = trpc.videos.list.useQuery(undefined, { enabled: activeLayout?.backgroundVideoId != null });
  const backgroundUrl = activeLayout?.backgroundVideoId != null
    ? ((library as { id: number; hostedUrl?: string | null }[] | undefined)?.find(v => v.id === activeLayout.backgroundVideoId)?.hostedUrl ?? null)
    : null;

  /* The framing the export will use: the server follows the speaker's face,
   * and for Dual Speaker also says which shots have two people in them.
   * Asked for once the clip's part of the video is imported, so the preview
   * shows the same picture as the finished clip rather than the plain centre. */
  const canCheckFraming = videoId != null && !!clip && hostedStatus === "ready";
  const { data: autoFraming, isPending: framingPending } = trpc.videos.previewFraming.useQuery(
    {
      id: videoId ?? 0, startTime: clip?.startTime ?? 0, endTime: clip?.endTime ?? 0,
      ...(clipStyle === "dual" || clipStyle === "gaming" ? { style: clipStyle } : {}),
    },
    { enabled: canCheckFraming, staleTime: Infinity },
  );
  /* Auto checks the clip's frames even when the highlight analysis already
   * suggested a style from the speech. */
  const framingAnswer = autoFraming as { gaming?: GamingSplit; segments?: PlanSegment[]; autoGaming?: { gaming: GamingSplit; segments: PlanSegment[] } } | undefined;
  const autoGaming = checkAutoGaming ? framingAnswer?.autoGaming : undefined;
  const waitingForFraming = canCheckFraming && framingPending && (checkAutoGaming || clipStyle === "gaming");
  const shownClipStyle: VideoStyleId = autoGaming ? "gaming" : clipStyle === "gaming" && framingAnswer && !framingAnswer.gaming ? "normal" : clipStyle;
  const shownStyle = montageCaptionStyle(shownClipStyle, style) as SubStyle;
  /** Playback position in the clip, in steps coarse enough not to re-render every frame. */
  const [previewPosition, setPreviewPosition] = useState<{ clipId: number; time: number }>();
  const previewTime = previewPosition?.clipId === clip?.id ? previewPosition?.time ?? 0 : 0;
  const plan = useMemo(
    () => (autoGaming?.segments ?? framingAnswer?.segments ?? []),
    [autoGaming, framingAnswer],
  );
  const planIndex = plan.length ? segmentAt(plan, previewTime) : undefined;
  const planSegment = planIndex != null ? plan[planIndex] : undefined;
  /* Facecam + Gameplay is split except while the camera fills the screen. */
  const gamingPlan = shownClipStyle === "gaming" ? (autoGaming?.gaming ?? framingAnswer?.gaming) : undefined;
  const gaming = gamingPlan && (!plan.length || planSegment?.split) ? gamingPlan : undefined;
  /* Two people on screen right now: one per half. */
  const pair = clipStyle === "dual" && planSegment?.dual?.length === 2
    ? { top: planSegment.dual[0], bottom: planSegment.dual[1] } : null;
  const previewFraming = planSegment && !planSegment.dual ? framingAt(planSegment, previewTime) : DEFAULT_FRAMING;
  /* Captions sit across the join while the picture is split. */
  const captionStyle = pair && shownStyle.posX == null && shownStyle.posY == null
    ? { ...shownStyle, position: "center" as const } : shownStyle;

  /*
   * The caption on screen right now: the clip's own timed words, split into
   * lines exactly as the export splits them and lit word by word as the clip
   * plays, in whatever design is chosen at this moment. While the player is
   * paused between two lines the next line is shown, so there is always a
   * caption to judge the design by.
   */
  const [playing, setPlaying] = useState(false);
  const clipWords = useMemo(
    () => clip ? wordsInClip(video?.transcriptWords, clip) : [],
    [video?.transcriptWords, clip],
  );
  const punches = useMemo(() => shownClipStyle === "dynamic" && clip
    ? punchIns(captionsOn ? clipWords : [], clip.endTime - clip.startTime) : [],
  [shownClipStyle, clip, captionsOn, clipWords]);
  const timed = clipWords.length > 0;
  const caption = (() => {
    if (!timed) {
      /* No word timings: a sample of the transcript, shown as one still line. */
      const sample = clip ? previewWordsFor(video?.transcript ?? "", clip.startTime, []) : [];
      return sample.length > 0 ? { words: sample, activeIndex: -1 } : null;
    }
    const groups = groupCaptionWords(clipWords, captionStyle);
    if (groups.length === 0) return null;
    const hit = captionAt(groups, previewTime);
    if (hit) return { words: hit.group.words.map(w => w.text), activeIndex: hit.activeIndex };
    if (playing) return null;
    const next = groups.find(g => g.start >= previewTime) ?? groups[groups.length - 1];
    return { words: next.words.map(w => w.text), activeIndex: 0 };
  })();
  /* Where the caption sits now, from the preset or from a hand placement;
   * the sliders start there and move it from there. */
  const anchor = captionAnchor(shownStyle);
  const place = (axis: "x" | "y", value: number) => {
    changeStyle({ posX: axis === "x" ? value : anchor.x, posY: axis === "y" ? value : anchor.y }, "position");
  };
  const captionLayer = captionsOn && caption ? (
    <SubtitleOverlay
      words={caption.words}
      activeIndex={caption.activeIndex}
      style={captionStyle}
      onPositionChange={pos => changeStyle(pos, "position")}
    />
  ) : null;
  const thumbnail = (() => {
    const id = parseYouTubeId(video?.sourceUrl ?? "");
    return id ? youTubeThumbnail(id) : null;
  })();
  return (
    <div className="animate-slide-up">
      <div className="mb-6">
        <h2 className="text-2xl font-black text-foreground mb-1" style={{ fontFamily: "Montserrat, sans-serif" }}>Clip settings</h2>
        <p className="text-sm text-muted-foreground">Caption and video settings apply to the selected clip.</p>
        {clips.length > 1 && (
          <div className="mt-3 flex flex-wrap gap-1.5" role="group" aria-label="Choose clip to edit">
            {clips.map((entry, i) => (
              <button type="button" key={entry.id} onClick={() => setPreviewIdx(i)}
                aria-pressed={i === previewIdx} title={entry.title}
                className={`rounded-lg px-3 py-1.5 text-xs font-bold ${i === previewIdx ? "bg-primary text-primary-foreground" : "bg-secondary text-secondary-foreground"}`}>
                #{i + 1}
              </button>
            ))}
          </div>
        )}
      </div>
      <div className="grid lg:grid-cols-2 gap-6">
        <div className="space-y-4">
          {clip && (
            <details className="glass rounded-2xl p-4" key={clip.id}>
              <summary className="cursor-pointer text-sm font-semibold">Video style · {VIDEO_STYLES[shownClipStyle].label}</summary>
              <div className="mt-3">
                <VideoStylePicker value={requestedLayout} excludeVideoId={videoId} allowAuto={!layout}
                  onChange={next => update(value => ({ ...value, layout: next ?? undefined }))} />
                {current.layout && layout && (
                  <button type="button" onClick={() => update(value => ({ ...value, layout: undefined }))}
                    className="mt-2 text-xs font-semibold text-primary underline underline-offset-4">Reset video style</button>
                )}
              </div>
            </details>
          )}
          {/* Captions are optional for each clip. */}
          <div className="glass rounded-2xl p-5">
            <div className="flex items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <Captions className="w-4 h-4" style={{ color: captionsOn ? "var(--cobalt)" : "var(--muted-foreground)" }} />
                <div>
                  <p className="text-sm font-semibold text-foreground leading-tight">Burn in subtitles</p>
                  <p className="text-[11px] text-muted-foreground">
                    {captionsOn ? "Captions will appear on this clip" : "This clip will export without captions"}
                  </p>
                </div>
              </div>
              <button
                role="switch"
                aria-checked={captionsOn}
                aria-label="Burn subtitles into this clip"
                onClick={() => update(value => ({ ...value, captionsOn: !value.captionsOn }))}
                className="w-11 h-6 rounded-full transition-colors relative shrink-0"
                style={{ background: captionsOn ? "var(--cobalt)" : "var(--secondary)" }}
              >
                <span className="absolute top-0.5 w-5 h-5 rounded-full bg-white transition-all"
                  style={{ left: captionsOn ? "1.375rem" : "0.125rem" }} />
              </button>
            </div>
            {captionsOn && (
              <label className="mt-3 block text-xs font-semibold">
                Caption language
                <select aria-label="Caption language" value={style.captionLanguage ?? "auto"} onChange={event =>
                  changeStyle({ captionLanguage: event.target.value === "auto" ? undefined : event.target.value })}
                  className="mt-1 block w-full rounded-lg border border-border bg-background px-3 py-2 text-sm">
                  <option value="auto">Same as video</option>
                  {CAPTION_LANGUAGES.map(option => (
                    <option key={option.code} value={option.code}>{option.label}</option>
                  ))}
                </select>
                {style.captionLanguage && <span className="mt-1 block font-normal text-muted-foreground">Translation is applied at export.</span>}
              </label>
            )}
          </div>
          <div hidden={!captionsOn} className="glass rounded-2xl p-5 space-y-4">
            <div className="flex items-center gap-2"><Type className="w-4 h-4" style={{ color: "var(--cobalt)" }} /><span className="text-sm font-semibold">Typography</span></div>
            {/* Each control shows what the preview shows for this clip, which
                its video style may have picked, and a change made here wins. */}
            <div>
              <label className="text-xs text-muted-foreground mb-2 block">Design</label>
              <CaptionPresetPicker value={shownStyle.preset} onChange={preset => changeStyle({ preset }, "preset")} />
            </div>
            <div>
              <label className="text-xs text-muted-foreground mb-2 block">Font Family <span className="opacity-70">(Arabic text always uses Tajawal or Almarai)</span></label>
              <div className="flex flex-wrap gap-2">{FONTS.map(f => <button key={f} onClick={() => changeStyle({ font: f })} className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-all ${font === f ? "text-white" : "text-muted-foreground hover:text-foreground bg-secondary/60"}`} style={font === f ? { background: "var(--cobalt)" } : {}}>{f}</button>)}</div>
            </div>
            <div>
              <label className="text-xs text-muted-foreground mb-2 block">Font Size: <span className="text-foreground font-semibold">{shownStyle.fontSize}px</span></label>
              <input type="range" min={MIN_FONT_SIZE} max={MAX_FONT_SIZE} step={2} value={shownStyle.fontSize}
                aria-label="Caption font size" onChange={e => changeStyle({ fontSize: Number(e.target.value) }, "fontSize")} className="w-full accent-primary" />
            </div>
          </div>
          <div hidden={!captionsOn} className="glass rounded-2xl p-5 space-y-4">
            <div className="flex items-center gap-2"><Palette className="w-4 h-4" style={{ color: "var(--coral)" }} /><span className="text-sm font-semibold">Colors</span></div>
            <div><label className="text-xs text-muted-foreground mb-2 block">Text Color</label><div className="flex gap-2">{TEXT_COLORS.map(c => <button key={c} aria-label={`Text colour ${c}`} onClick={() => changeStyle({ color: c }, "color")} className={`w-7 h-7 rounded-full border-2 transition-all ${shownStyle.color === c ? "scale-110 border-white" : "border-transparent hover:scale-105"}`} style={{ background: c }} />)}</div></div>
            <div><label className="text-xs text-muted-foreground mb-2 block">Highlight Color</label><div className="flex gap-2">{HL_COLORS.map(c => <button key={c} aria-label={`Highlight colour ${c}`} onClick={() => changeStyle({ highlightColor: c }, "highlightColor")} className={`w-7 h-7 rounded-full border-2 transition-all ${shownStyle.highlightColor === c ? "scale-110 border-white" : "border-transparent hover:scale-105"}`} style={{ background: c }} />)}</div></div>
          </div>
          <div hidden={!captionsOn} className="glass rounded-2xl p-5 space-y-4">
            <div>
              <div className="flex items-center justify-between mb-2">
                <label className="text-xs text-muted-foreground">Position</label>
                {freePos && (
                  <span className="text-[10px] font-bold tabular-nums" style={{ color: "var(--cobalt)" }}>
                    free · {Math.round(freePos.posX)}%, {Math.round(freePos.posY)}%
                  </span>
                )}
              </div>
              <div className="flex gap-2">
                {(["top","center","bottom"] as const).map(p => (
                  <button key={p}
                    onClick={() => changeStyle({ position: p, posX: undefined, posY: undefined }, "position")}
                    className={`flex-1 py-2 rounded-lg text-xs font-semibold capitalize transition-all ${shownStyle.position === p && !freePos ? "text-white" : "text-muted-foreground bg-secondary/60 hover:text-foreground"}`}
                    style={shownStyle.position === p && !freePos ? { background: "var(--cobalt)" } : {}}>
                    {p}
                  </button>
                ))}
              </div>
              {/* Exact placement: where the caption's centre sits, in percent
                  of the frame, the same number the export positions it by. */}
              <div className="mt-3 space-y-3">
                {([
                  { axis: "y", label: "Vertical", from: "Top", to: "Bottom", min: 4, max: 96 },
                  { axis: "x", label: "Horizontal", from: "Left", to: "Right", min: 10, max: 90 },
                ] as const).map(({ axis, label, from, to, min, max }) => (
                  <div key={axis}>
                    <div className="flex items-center justify-between text-[11px] text-muted-foreground mb-1">
                      <span>{label}</span>
                      <span className="tabular-nums font-semibold text-foreground">{Math.round(anchor[axis])}%</span>
                    </div>
                    <div className="flex items-center gap-2 text-[10px] text-muted-foreground">
                      <span className="w-9 shrink-0">{from}</span>
                      <input type="range" min={min} max={max} step={0.5}
                        value={Math.min(max, Math.max(min, anchor[axis]))}
                        aria-label={`Caption position, ${label.toLowerCase()}`}
                        onChange={e => place(axis, Number(e.target.value))}
                        className="flex-1 accent-primary" />
                      <span className="w-9 shrink-0 text-right">{to}</span>
                    </div>
                  </div>
                ))}
              </div>
              <p className="text-[10px] text-muted-foreground mt-1.5">
                {freePos
                  ? "Placed by hand. Pick Top, Center or Bottom to go back to a preset."
                  : "Use the sliders, or drag the caption in the preview, to place it exactly."}
              </p>
            </div>
            <div className="flex items-center justify-between"><label className="text-xs text-muted-foreground">Text Outline</label><button role="switch" aria-checked={shownStyle.outline} aria-label="Text outline" onClick={() => changeStyle({ outline: !shownStyle.outline }, "outline")} className="w-10 h-5 rounded-full transition-all relative" style={{ background: shownStyle.outline ? "var(--cobalt)" : "var(--secondary)" }}><div className={`absolute top-0.5 w-4 h-4 rounded-full bg-white transition-all ${shownStyle.outline ? "left-5" : "left-0.5"}`} /></button></div>
          </div>
        </div>
        <div className="glass rounded-2xl overflow-hidden self-start">
          <div className="px-5 py-4 border-b border-border flex items-center justify-between gap-2">
            <span className="text-sm font-semibold">Live Preview</span>
            <span className="text-[10px] text-muted-foreground">
              {VIDEO_STYLES[shownClipStyle as VideoStyleId]?.label ?? "Normal"} style{autoGaming ? " (facecam found)" : ""}
            </span>
          </div>
          <div className="p-4 flex flex-col items-center gap-3">
            {hostedStatus === "ready" && hostedUrl && !waitingForFraming ? (
              /*
               * No `onChange`, so the frame cannot be panned here: the export
               * follows the speaker by itself. The caption IS draggable,
               * because where it sits is part of the look being styled.
               */
              <CropView
                key={clip?.id}
                src={hostedUrl}
                framing={previewFraming}
                fit={planSegment && !planSegment.dual ? planSegment.fit : undefined}
                startTime={(clip?.startTime ?? 0) - hostedOffset}
                endTime={(clip?.endTime ?? 0) - hostedOffset}
                className="w-full shadow-2xl"
                style={{ maxWidth: "300px" }}
                look={{ style: shownClipStyle, backgroundUrl, punch: punches.some(([a, b]) => previewTime >= a && previewTime < b),
                  dual: pair, hasDual: plan.some(seg => seg.dual || seg.split), gaming }}
                onTime={t => {
                  if (!clip) return;
                  const time = Math.max(0, Math.round((t + hostedOffset - clip.startTime) * 20) / 20);
                  setPreviewPosition(previous => previous?.clipId === clip.id && previous.time === time ? previous : { clipId: clip.id, time });
                }}
                onPlayingChange={setPlaying}
              >
                {captionLayer}
              </CropView>
            ) : (
              /* Until this clip's part of the video is in: its thumbnail with
               * the caption on top, so the design can be styled straight away. */
              <div className="relative w-full overflow-hidden rounded-2xl bg-black shadow-2xl"
                style={{ maxWidth: "300px", aspectRatio: "9/16", containerType: "size" }}>
                {thumbnail && <img src={thumbnail} alt="" className="absolute inset-0 h-full w-full object-cover opacity-60" />}
                <div className="absolute inset-x-3 top-3 z-40 flex items-center gap-2 rounded-xl px-3 py-2 text-[11px] font-semibold text-white"
                  style={{ background: "rgba(0,0,0,0.6)", backdropFilter: "blur(4px)" }} role="status">
                  {hostedStatus === "error" ? (
                    <>
                      <AlertCircle className="h-3.5 w-3.5 shrink-0" style={{ color: "oklch(0.72 0.19 45)" }} />
                      <span className="flex-1">This clip couldn’t be fetched.</span>
                      {importClip && <button type="button" onClick={importClip} className="underline">Try again</button>}
                    </>
                  ) : (
                    <>
                      <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
                      <span>{waitingForFraming ? "Checking clip framing…" : `Getting clip #${previewIdx + 1} ready${video?.hostProgress ? `… ${video.hostProgress}%` : "…"}`}</span>
                    </>
                  )}
                </div>
                {captionLayer}
              </div>
            )}

            {hostedStatus === "error" && video?.hostError && (
              <p className="text-[11px] text-center leading-relaxed" style={{ color: "oklch(0.72 0.19 45)" }}>
                {video.hostError}
              </p>
            )}

            <p className="text-xs text-muted-foreground text-center">
              {clip ? <>Clip #{previewIdx + 1} · {fmt(clip.startTime)}–{fmt(clip.endTime)}<br /></> : null}
              {captionsOn && (!caption && !timed
                ? "If this clip has speech, captions will be generated at export."
                : style.captionLanguage
                  ? "This preview shows the original captions."
                  : timed
                    ? "Press play to check the caption timing."
                    : "This transcript has no word timings, so each line is shown whole.")}
            </p>

            {/* Make the import state explicit rather than leaving a bare
                placeholder that gives no clue what is happening. */}
            {videoError ? (
              <p className="text-[11px] text-center leading-relaxed" style={{ color: "oklch(0.72 0.19 45)" }}>
                Could not load the video: {videoError.message}
              </p>
            ) : (
              <p className="text-[10px] text-muted-foreground/60 text-center">
                {videoId == null
                  ? "No video linked — go back to step 1"
                  : `video #${videoId} · ${hostedStatus}${hostedStatus === "downloading" ? ` ${video?.hostProgress ?? 0}%` : ""}`}
              </p>
            )}
          </div>
        </div>
      </div>
      <button onClick={onNext} className="mt-6 w-full flex items-center justify-center gap-2 py-3.5 rounded-xl font-bold text-sm transition-all hover:opacity-90 glow-green" style={{ background: "linear-gradient(135deg, var(--mint), oklch(0.65 0.20 165))", color: "black" }}>
        <Save className="w-4 h-4" /> Save & Export Clips <ArrowRight className="w-4 h-4" />
      </button>
    </div>
  );
}

/** A framing segment from the server; a two-person shot carries the crop for each half. */
type PlanSegment = FramingSegment & { dual?: Framing[]; split?: boolean };

/** The words spoken inside a clip, in clip-relative seconds. */
function wordsInClip(words: TimelineWord[] | null | undefined, clip: Highlight): TimelineWord[] {
  if (!Array.isArray(words)) return [];
  return words
    .filter(word => word.end > clip.startTime && word.start < clip.endTime)
    .map(word => ({
      word: word.word,
      start: Math.max(0, word.start - clip.startTime),
      end: Math.min(clip.endTime - clip.startTime, word.end - clip.startTime),
    }))
    .filter(word => word.end > word.start);
}

// ─── Step 4: Export ───────────────────────────────────────────────────────────

/**
 * True for a failure that says the server could not be reached or answered
 * with something that was not ours: it was restarting, or a proxy replied in
 * its place. The browser reports the latter as a JSON parsing error, which
 * means nothing to the person looking at it.
 */
function serverAway(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  return /is not valid JSON|Unexpected token|Unexpected end of JSON|Failed to fetch|NetworkError|Load failed|\b50[234]\b/i.test(message);
}

/** Runs a request, waiting and trying again (three more times) while the server is away. */
async function patiently<T>(request: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await request();
    } catch (err) {
      if (attempt >= 3 || !serverAway(err)) throw err;
      await new Promise(resolve => setTimeout(resolve, 4000 * (attempt + 1)));
    }
  }
}

/** An error message fit to show: never the raw text of a JSON parsing failure. */
function plainError(err: unknown, fallback: string) {
  if (serverAway(err)) return "The server was restarting and did not answer. Try again in a moment.";
  return err instanceof Error && err.message ? err.message : fallback;
}

/**
 * Creates a clip row for every selected highlight, saves the caption design
 * and video style on it, then renders them all, one after another, without
 * waiting to be asked. The server imports each clip's part of the video,
 * follows the speaker and transcribes as part of the render, so there is
 * nothing to prepare by hand in between.
 */
function StepExport({ clips, settings, layout, videoId, videoTitle, sourceTitle, reelTitle, videoUrl, renderLog, apiKey, model, titleLanguage }: {
  clips: Highlight[]; settings: Record<number, ClipSettings>; videoTitle: string; reelTitle: string;
  /** The source's own title, for AI hooks that name its people. */
  sourceTitle: string;
  /** Video style chosen in the first step; null uses the AI's pick per clip. */
  layout: VideoLayout | null;
  videoId: number | null;
  videoUrl: string;
  /**
   * What each clip was last rendered with, kept by the page so it survives
   * leaving this step. A clip is rendered again only when that has changed.
   */
  renderLog: { current: Record<number, string> };
  apiKey: string; model: string; titleLanguage: string;
}) {
  const utils = trpc.useUtils();
  const { data: exports = [] } = trpc.clips.list.useQuery(undefined, { refetchInterval: 2500 });
  const exportById = new Map<number, { status: string; downloadUrl?: string | null; errorMessage?: string | null }>(
    exports.map(clip => [clip.id, clip]),
  );
  /* Always fetched afresh on entering this step: a cached list from an earlier
   * visit would not include the rows made then, and they would be duplicated. */
  const { data: existingClips, isFetchedAfterMount, error: listError, refetch: reloadClips } = trpc.clips.listByVideo.useQuery(
    { videoId: videoId ?? 0 },
    { enabled: videoId != null, refetchOnMount: "always" },
  );
  const createClip = trpc.clips.create.useMutation();
  const updateClip = trpc.clips.update.useMutation();
  const saveSubtitles = trpc.subtitles.save.useMutation();
  const startRender = trpc.clips.render.useMutation({ onSuccess: () => utils.clips.list.invalidate() });
  const generateTitle = trpc.gemini.generateTitle.useMutation();
  const [hookTitles, setHookTitles] = useState<Record<number, { title: string; hook: string; hashtags: string[] }>>({});

  /** Row ids, keyed by highlight id, filled in as each clip is saved. */
  const [clipIds, setClipIds] = useState<Record<number, number>>({});
  /** Highlights waiting their turn, and the one whose render is being started. */
  const [queued, setQueued] = useState<Set<number>>(new Set());
  const [rendering, setRendering] = useState<Set<number>>(new Set());
  const [failed, setFailed] = useState<Record<number, string>>({});

  /** Everything that changes how a clip looks, to tell when a re-render is due. */
  const settingsFor = (clip: Highlight) => settings[clip.id] ?? DEFAULT_CLIP_SETTINGS;
  const renderSignature = (clip: Highlight) => {
    const { captionsOn, style, layout: override } = settingsFor(clip);
    return JSON.stringify([captionsOn, captionsOn ? style : null, clipVideoLayout(clip, override ?? layout)]);
  };

  const renderClip = async (h: Highlight, clipId: number) => {
    setRendering(prev => new Set(prev).add(h.id));
    setFailed(prev => { const next = { ...prev }; delete next[h.id]; return next; });
    try {
      /* Resolves once this clip's part of the video is on the server and the
       * render is under way; the card then follows the clip's status. */
      await patiently(() => startRender.mutateAsync({ id: clipId, captionsEnabled: settingsFor(h).captionsOn }));
      renderLog.current[clipId] = renderSignature(h);
    } catch (err) {
      const message = plainError(err, "Could not start the render");
      setFailed(prev => ({ ...prev, [h.id]: message }));
      toast.error(`${h.title}: ${message}`);
    } finally {
      setRendering(prev => { const next = new Set(prev); next.delete(h.id); return next; });
    }
  };

  /* One at a time: each render first imports its own part of the video, and
   * starting them together only makes them compete for the same download. */
  const line = useRef<Promise<void>>(Promise.resolve());
  const enqueue = (h: Highlight, clipId: number) => {
    setQueued(prev => new Set(prev).add(h.id));
    line.current = line.current.then(async () => {
      setQueued(prev => { const next = new Set(prev); next.delete(h.id); return next; });
      await renderClip(h, clipId);
    });
  };

  /*
   * Save every clip, then render. Runs once per visit to this step, after the
   * video's existing rows are known so a clip made earlier is reused rather
   * than duplicated. The ref guard matters: effects can run twice in
   * development.
   */
  const started = useRef(false);
  const [saving, setSaving] = useState(true);
  useEffect(() => {
    if (videoId == null || !existingClips || !isFetchedAfterMount || started.current) return;
    started.current = true;
    (async () => {
      /* A clip this video already has for the same moment is reused, not made
       * again. "The same moment" is judged by overlap, because analysing a
       * video a second time moves the edges by a second or two and an exact
       * match then left two copies of every clip. */
      const taken = new Set<number>();
      const shared = (c: { startTime?: number | null; endTime?: number | null }, h: Highlight) => {
        const a = c.startTime ?? 0, b = c.endTime ?? 0;
        const both = Math.min(b, h.endTime) - Math.max(a, h.startTime);
        const either = Math.max(b, h.endTime) - Math.min(a, h.startTime);
        return either > 0 ? Math.max(0, both) / either : 0;
      };
      for (const h of clips) {
        try {
          const found = existingClips
            .filter(c => !taken.has(c.id) && shared(c, h) >= 0.6)
            .sort((x, y) => shared(y, h) - shared(x, h))[0];
          if (found) taken.add(found.id);
          const moved = !!found && (Math.abs((found.startTime ?? 0) - h.startTime) > 0.05 || Math.abs((found.endTime ?? 0) - h.endTime) > 0.05);
          const { captionsOn, style, layout: override } = settingsFor(h);
          const wanted = clipVideoLayout(h, override ?? layout);
          let id = found?.id;
          if (id == null) {
            ({ id } = await patiently(() => createClip.mutateAsync({
              videoId,
              title: h.title,
              startTime: h.startTime,
              endTime: h.endTime,
              engagementScore: h.engagementScore,
              captionsEnabled: captionsOn,
              ...(wanted ? { style: wanted.style, ...(wanted.auto ? { autoStyle: true as const } : {}) } : {}),
            })));
          }
          const saved = (found as { layout?: VideoLayout | null } | undefined)?.layout ?? null;
          const styleChanged = found
            ? saved?.style !== wanted?.style
              || saved?.auto !== wanted?.auto
              || (saved?.backgroundVideoId ?? null) !== (wanted?.backgroundVideoId ?? null)
            : wanted?.backgroundVideoId != null;
          const clipRow = id;
          await patiently(() => updateClip.mutateAsync({
            id: clipRow, captionsEnabled: captionsOn,
            ...(styleChanged ? { layout: wanted } : {}),
            // Bring a reused clip onto the newly chosen edges and title.
            ...(moved ? { startTime: h.startTime, endTime: h.endTime, title: h.title } : {}),
          }));
          const subtitles = captionsOn
            ? await patiently(() => saveSubtitles.mutateAsync({ clipId: clipRow, style, invalidateRender: true }))
            : null;
          setClipIds(prev => ({ ...prev, [h.id]: id }));

          const status = found?.status;
          const signature = renderSignature(h);
          const upToDate = status === "done" && (renderLog.current[id] ?? signature) === signature
            && !styleChanged && !moved && !subtitles?.changed && found?.captionsEnabled === captionsOn;
          if (!upToDate && status !== "rendering") enqueue(h, id);
        } catch (err) {
          const message = plainError(err, "Could not save this clip");
          setFailed(prev => ({ ...prev, [h.id]: message }));
          toast.error(`${h.title}: ${message}`);
        }
      }
      setSaving(false);
      await utils.clips.list.invalidate();
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [videoId, existingClips, isFetchedAfterMount]);

  const genHook = async (h: Highlight) => {
    try {
      const result = await generateTitle.mutateAsync({
        clipContent: `${h.title}: ${h.reason}`, style: "tiktok", apiKey, model, titleLanguage,
        videoTitle: (sourceTitle || videoTitle).slice(0, 200) || undefined,
      });
      setHookTitles(prev => ({ ...prev, [h.id]: result }));
      toast.success("AI generated a viral hook!");
    } catch { toast.error("Failed to generate hook"); }
  };

  const busy = (h: Highlight) => queued.has(h.id) || rendering.has(h.id) || exportById.get(clipIds[h.id])?.status === "rendering";
  const renderAll = () => clips.forEach(h => {
    const id = clipIds[h.id];
    if (id != null && !busy(h) && exportById.get(id)?.status !== "done") enqueue(h, id);
  });
  const finished = clips.filter(h => exportById.get(clipIds[h.id])?.status === "done" && !busy(h)).length;
  const working = saving || clips.some(busy);

  /* The clip shown in the side preview: the one clicked, else the first. */
  const [chosen, setChosen] = useState<number | null>(null);
  const shown = clips.find(h => h.id === chosen) ?? clips[0];
  const shownRow = shown ? exportById.get(clipIds[shown.id]) : undefined;
  const shownBusy = shown ? busy(shown) || clipIds[shown.id] == null : false;
  const shownFile = shownRow?.status === "done" && !shownBusy ? shownRow.downloadUrl : null;
  const shownProblem = shown
    ? failed[shown.id] ?? (shownRow?.status === "error" ? shownRow.errorMessage ?? "Rendering failed." : null)
    : null;

  return (
    <div className="animate-slide-up">
      <div className="mb-6 flex items-center justify-between flex-wrap gap-3">
        <div>
          <h2 className="text-2xl font-black text-foreground mb-1" style={{ fontFamily: "Montserrat, sans-serif" }}>Export Your Clips</h2>
          <p className="text-sm text-muted-foreground">{clips.length} clip{clips.length !== 1 ? "s" : ""} from <span className="text-foreground font-medium">{videoTitle}</span></p>
          {listError && !existingClips && (
            <p className="text-xs text-destructive mt-0.5" role="alert">
              Could not load this video's clips ({listError.message}).{" "}
              <button type="button" className="underline font-semibold" onClick={() => void reloadClips()}>Try again</button>
            </p>
          )}
          <p className="text-xs text-muted-foreground mt-0.5" role="status">
            {working
              ? `Making your clips, one after another: ${finished} of ${clips.length} ready. You can leave this page; they keep rendering.`
              : `${finished} of ${clips.length} ready.`}
          </p>
          {reelTitle && <p className="text-xs text-muted-foreground mt-0.5">Reel title: <span style={{ color: "var(--mint)" }}>{reelTitle}</span></p>}
        </div>
        {!working && finished < clips.length && (
          <button onClick={renderAll} className="flex items-center gap-2 px-5 py-2.5 rounded-xl text-sm font-bold text-white transition-all hover:opacity-90" style={{ background: "linear-gradient(135deg, var(--coral), oklch(0.65 0.20 300))" }}>
            <Zap className="w-4 h-4" /> Render the rest
          </button>
        )}
      </div>
      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_280px] items-start">
      <div className="grid sm:grid-cols-2 gap-4">
        {clips.map(h => {
          const { style } = settingsFor(h);
          const clipId = clipIds[h.id];
          const result = exportById.get(clipId);
          const isRendering = busy(h);
          const file = result?.status === "done" && !isRendering ? result.downloadUrl : null;
          const progressLabel = clipId == null ? "Saving…"
            : queued.has(h.id) ? "Waiting its turn…"
            : rendering.has(h.id) ? "Importing this part of the video…"
            : "Rendering…";
          const problem = failed[h.id] ?? (result?.status === "error" ? result.errorMessage ?? "Rendering failed." : null);
          const scoreColor = h.engagementScore >= 90 ? "var(--mint)" : "var(--cobalt)";
          const hook = hookTitles[h.id];
          const ytId = parseYouTubeId(videoUrl);
          const thumbnail = ytId ? youTubeThumbnail(ytId) : null;
          return (
            <div key={h.id} className="glass rounded-2xl overflow-hidden transition-colors"
              style={shown?.id === h.id ? { borderColor: "var(--cobalt)", boxShadow: "0 0 0 1px var(--cobalt)" } : undefined}>
              <button type="button" onClick={() => setChosen(h.id)} aria-pressed={shown?.id === h.id}
                aria-label={`Preview ${h.title}`}
                className="relative flex w-full items-center justify-center overflow-hidden" style={{ height:"140px", background:"linear-gradient(135deg, #0a0a1a, #1a0a2e)" }}>
                {thumbnail && (
                  <img src={thumbnail} alt="" className="absolute inset-0 w-full h-full object-cover opacity-70" loading="lazy" />
                )}
                <div className="relative w-12 h-12 rounded-full flex items-center justify-center" style={{ background:"rgba(49, 94, 245, 0.18)", backdropFilter: "blur(4px)" }}>
                  <Play className="w-5 h-5 ml-0.5 text-white" />
                </div>
                <div className="absolute bottom-3 left-0 right-0 text-center px-2">
                  <span className="text-xs font-black uppercase" style={{ fontFamily: style.font, color: style.color, textShadow: style.outline ? "0 0 3px #000, 1px 1px 0 #000" : "none" }}>
                    {hook?.title ?? h.title.split(" ").slice(0,3).join(" ")}…
                  </span>
                </div>
                <div className="absolute top-2 right-2 text-xs font-black px-1.5 py-0.5 rounded" style={{ color: scoreColor, background: `${scoreColor}22` }}>{h.engagementScore}</div>
              </button>
              <div className="p-4">
                <h3 className="text-sm font-bold text-foreground mb-1 truncate" style={{ fontFamily: "Montserrat, sans-serif" }}>{h.title}</h3>
                <p className="text-xs text-muted-foreground mb-1">{fmt(h.startTime)} – {fmt(h.endTime)} · {Math.round(h.endTime - h.startTime)}s</p>
                {hook && (
                  <div className="mb-2 p-2 rounded-lg bg-secondary/40">
                    <p className="text-xs font-semibold text-foreground mb-1">{hook.hook}</p>
                    <div className="flex flex-wrap gap-1">{hook.hashtags.map(t => <span key={t} className="text-[10px] font-semibold px-1.5 py-0.5 rounded" style={{ color:"var(--cobalt)", background:"rgba(49, 94, 245, 0.06)" }}>#{t}</span>)}</div>
                  </div>
                )}
                <div className="flex gap-2 flex-wrap">
                  {!hook && <button onClick={() => genHook(h)} disabled={generateTitle.isPending} className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-semibold transition-all hover:opacity-80" style={{ background:"rgba(221, 125, 113, 0.1)", color:"var(--coral)" }}><Wand2 className="w-3 h-3" /> AI Hook</button>}
                  {file ? (
                    <a href={downloadUrl(file)} download onClick={downloadMedia(file)} className="flex-1 flex items-center justify-center gap-1.5 py-1.5 rounded-lg text-xs font-bold transition-all hover:opacity-80" style={{ background:"rgba(89, 164, 133, 0.1)", color:"var(--mint)" }}><Download className="w-3.5 h-3.5" /> Download</a>
                  ) : isRendering || clipId == null ? (
                    <div className="flex-1 flex items-center justify-center gap-1.5 py-1.5 rounded-lg text-xs font-semibold text-muted-foreground bg-secondary/60"><Loader2 className="w-3.5 h-3.5 animate-spin" /> {progressLabel}</div>
                  ) : (
                    <button onClick={() => enqueue(h, clipId)} className="flex-1 flex items-center justify-center gap-1.5 py-1.5 rounded-lg text-xs font-bold text-white transition-all hover:opacity-80" style={{ background:"var(--cobalt)" }}><Zap className="w-3.5 h-3.5" /> {problem ? "Try again" : "Render"}</button>
                  )}
                </div>
                {file && clipId != null && <a href={`/dashboard/publish?clip=${clipId}`} className="mt-2 block rounded-lg bg-primary px-3 py-2 text-center text-xs font-bold text-primary-foreground">Publish to social media</a>}
                {problem && !isRendering && <p role="alert" className="mt-2 text-xs text-destructive">{problem}</p>}
              </div>
            </div>
          );
        })}
      </div>

      {/* Side preview of the selected clip */}
      {shown && (
        <aside className="glass rounded-2xl p-4 lg:sticky lg:top-4" aria-label="Clip preview">
          <p className="text-[11px] font-semibold text-muted-foreground mb-0.5">Preview</p>
          <p className="text-sm font-bold text-foreground mb-3 truncate" style={{ fontFamily: "Montserrat, sans-serif" }}>{shown.title}</p>
          {shownFile ? (
            /* Keyed by file so choosing another clip starts its own player. */
            <ClipPreview key={shownFile} url={shownFile} startTime={0} endTime={shown.endTime - shown.startTime}
              className="rounded-xl w-full" style={{ aspectRatio: "9/16" }} autoPlay />
          ) : (
            <div className="rounded-xl w-full flex flex-col items-center justify-center gap-2 px-4 text-center"
              style={{ aspectRatio: "9/16", background: "linear-gradient(135deg, #0a0a1a, #1a0a2e)" }}>
              {shownBusy ? (
                <>
                  <Loader2 className="w-6 h-6 animate-spin text-white/80" />
                  <p className="text-xs font-semibold text-white/80">
                    {clipIds[shown.id] == null ? "Saving…"
                      : queued.has(shown.id) ? "Waiting its turn…"
                      : rendering.has(shown.id) ? "Importing this part of the video…"
                      : "Rendering…"}
                  </p>
                  <p className="text-[11px] text-white/50">It plays here as soon as it is ready.</p>
                </>
              ) : (
                <>
                  <AlertCircle className="w-6 h-6 text-white/70" />
                  <p className="text-xs text-white/80">{shownProblem ?? "This clip has not been rendered yet."}</p>
                </>
              )}
            </div>
          )}
          {shownFile && (
            <a href={downloadUrl(shownFile)} download onClick={downloadMedia(shownFile)}
              className="mt-3 flex items-center justify-center gap-1.5 py-2 rounded-lg text-xs font-bold transition-all hover:opacity-80"
              style={{ background: "rgba(89, 164, 133, 0.1)", color: "var(--mint)" }}>
              <Download className="w-3.5 h-3.5" /> Download MP4
            </a>
          )}
        </aside>
      )}
      </div>
      <div className="mt-6 glass rounded-2xl p-5 flex items-center gap-4">
        <div className="w-10 h-10 rounded-xl flex items-center justify-center shrink-0" style={{ background:"rgba(89, 164, 133, 0.1)" }}>
          <Film className="w-5 h-5" style={{ color:"var(--mint)" }} />
        </div>
        <div>
          <p className="text-sm font-semibold text-foreground">All clips saved to your library</p>
          <p className="text-xs text-muted-foreground">View and manage them in the <a href="/dashboard/clips" className="underline" style={{ color:"var(--cobalt)" }}>Clips page</a></p>
        </div>
      </div>
    </div>
  );
}

// ─── Main page ────────────────────────────────────────────────────────────────
export default function CreatePage() {
  const apiKey = "server"; // Key is now in backend .env
  const model = "openai/gpt-4o-mini";
  const [step, setStep] = useState<Step>(1);
  const [videoTitle, setVideoTitle] = useState("");
  /** The source's own title and channel, kept for the AI titles. */
  const [sourceTitle, setSourceTitle] = useState("");
  const [channel, setChannel] = useState("");
  const [videoDuration, setVideoDuration] = useState(0);
  const [transcript, setTranscript] = useState("");
  /**
   * Per-word timings from the caption track, when the source had them.
   *
   * Highlight detection uses these to anchor each clip to the words actually
   * spoken; without them the model can only estimate times from the text.
   */
  const [transcriptWords, setTranscriptWords] = useState<
    { word: string; start: number; end: number }[]
  >([]);
  /** Measured engagement signals from the platform, when it published them. */
  const [heatmap, setHeatmap] = useState<{ start: number; end: number; value: number }[]>([]);
  const [chapters, setChapters] = useState<{ start: number; end: number; title: string }[]>([]);
  // Kept so later steps can actually show and render the video.
  const [videoId, setVideoId] = useState<number | null>(null);
  const [videoUrl, setVideoUrl] = useState("");
  const [uploadSource, setUploadSource] = useState<UploadSource>();
  const [analysisRange, setAnalysisRange] = useState<AnalysisRange>();
  const [selectedClips, setSelectedClips] = useState<Highlight[]>([]);
  /** Highlights found for this video, kept so going back to step 2 shows them again. */
  const [detected, setDetected] = useState<Detected | null>(null);
  const [reelTitle, setReelTitle] = useState("");
  const [titleLanguage, setTitleLanguage] = useState("auto");
  const [clipSettings, setClipSettings] = useState<Record<number, ClipSettings>>({});
  /** What each clip was last rendered with; see StepExport. */
  const renderLog = useRef<Record<number, string>>({});
  const [transcribeSpeech, setTranscribeSpeech] = useState(true);
  /* Video style for the whole video, chosen up front. Null: AI picks per clip. */
  const [videoLayout, setVideoLayout] = useState<VideoLayout | null>(null);
  return (
    <AppLayout title="Create">
      <div className="max-w-4xl mx-auto">
        <StepBar current={step} onGo={s => setStep(s)} />
        {step === 1 && (
          <StepInput apiKey={apiKey} layout={videoLayout} uploadSource={uploadSource} onLayoutChange={setVideoLayout} onNext={v => {
            setUploadSource(undefined);
            setVideoId(v.videoId); setVideoUrl(v.url);
            setAnalysisRange(v.analysisRange);
            setVideoTitle(v.title); setTranscript(v.transcript); setVideoDuration(v.duration);
            setSourceTitle(v.sourceTitle); setChannel(v.channel);
            setTranscriptWords(v.words);
            setHeatmap(v.heatmap); setChapters(v.chapters);
            setTranscribeSpeech(v.transcribeSpeech);
            // A new video: its highlights are looked for afresh.
            setDetected(null); setSelectedClips([]); setClipSettings({});
            setStep(2);
          }} />
        )}
        {step === 2 && (
          <StepHighlights videoId={videoId} layout={videoLayout} analysisRange={analysisRange}
            videoTitle={videoTitle} sourceTitle={sourceTitle} channel={channel}
            transcript={transcript} apiKey={apiKey} model={model} videoDuration={videoDuration}
            transcriptWords={transcriptWords}
            heatmap={heatmap} chapters={chapters}
            titleLanguage={titleLanguage} onTitleLanguageChange={setTitleLanguage}
            detected={detected} onDetected={result => { setDetected(result); setClipSettings({}); }}
            pickedIds={selectedClips.map(c => c.id)}
            onUploadSource={videoUrl ? () => {
              setUploadSource({ title: videoTitle, transcribeSpeech });
              setStep(1);
            } : undefined}
            onNext={(clips, rt) => {
              setSelectedClips(clips);
              setReelTitle(rt);

              // The import is started by StepSubtitles on mount, so it covers
              // the clips actually in play and retries cleanly on remount.
              setStep(3);
            }} />
        )}
        {step === 3 && (
          <StepSubtitles clips={selectedClips} videoId={videoId} layout={videoLayout}
            settings={clipSettings}
            onSettingsChange={(id, update) => setClipSettings(previous => ({
              ...previous, [id]: update(previous[id] ?? DEFAULT_CLIP_SETTINGS),
            }))}
            onNext={() => setStep(4)} />
        )}
        {step === 4 && (
          <StepExport clips={selectedClips} settings={clipSettings} layout={videoLayout} videoId={videoId}
            videoTitle={videoTitle} sourceTitle={sourceTitle} reelTitle={reelTitle} videoUrl={videoUrl}
            renderLog={renderLog}
            apiKey={apiKey} model={model} titleLanguage={titleLanguage} />
        )}
      </div>
    </AppLayout>
  );
}
