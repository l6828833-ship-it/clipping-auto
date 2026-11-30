import { useEffect, useMemo, useRef, useState } from "react";
import AppLayout from "@/components/AppLayout";
import ClipPreview from "@/components/ClipPreview";
import VideoFramer, { CropView, FramingBadge, DEFAULT_FRAMING, type Framing } from "@/components/VideoFramer";
import SubtitleOverlay, {
  previewWordsFor, captionFrame, DEFAULT_SUBTITLE_STYLE, type SubtitleStyle,
} from "@/components/SubtitleOverlay";
import ClipTimeline, {
  type FramingSegment as TimelineSegment, type TimelineWord, type Keyframe, type MusicTrack,
  type TextOverlay,
} from "@/components/ClipTimeline";
import MusicPlayer from "@/components/MusicPlayer";
import {
  materialiseSegments, setSegmentKeyframe, isAnimated, segmentTarget,
  framingAt, segmentAt,
} from "@shared/framing";
import { trpc } from "@/lib/trpc";
import { toast } from "sonner";
import VideoStylePicker from "@/components/VideoStylePicker";
import { allowsAutoGaming, montageCaptionStyle, punchIns, type GamingSplit, type VideoLayout } from "@shared/video-styles.mjs";
import {
  youTubeThumbnail,
  youTubeWatchUrl,
  parseYouTubeId,
  downloadUrl,
  formatTime,
} from "@/lib/videoSource";
import { downloadMedia } from "@/lib/download";
import { CAPTION_LANGUAGES } from "@/lib/captionLanguages";
import {
  Film, Download, Clock, TrendingUp, Loader2, Play, CheckCircle2,
  AlertCircle, Zap, X, Maximize2, Scissors, Save, ExternalLink, CloudDownload, Trash2, Mic, Captions,
  ChevronDown, Undo2, Redo2, ScanFace,
} from "lucide-react";

// ─── Status badge ─────────────────────────────────────────────────────────────
function StatusBadge({ status }: { status: string }) {
  const map: Record<string, { label: string; cls: string; icon: React.ElementType }> = {
    pending:   { label: "Pending",   cls: "status-pending",    icon: Clock },
    rendering: { label: "Rendering", cls: "status-processing", icon: Loader2 },
    done:      { label: "Done",      cls: "status-done",       icon: CheckCircle2 },
    error:     { label: "Error",     cls: "status-error",      icon: AlertCircle },
  };
  const s = map[status] ?? { label: status, cls: "status-pending", icon: Clock };
  return (
    <span className={`inline-flex items-center gap-1 text-xs font-semibold px-2.5 py-1 rounded-full ${s.cls}`}>
      <s.icon className={`w-3 h-3 ${status === "rendering" ? "animate-spin" : ""}`} />
      {s.label}
    </span>
  );
}

type ClipRow = {
  id: number;
  videoId: number;
  title: string | null;
  startTime: number | null;
  endTime: number | null;
  engagementScore: number | null;
  status: string;
  downloadUrl: string | null;
  errorMessage?: string | null;
  zoom?: number | null;
  offsetX?: number | null;
  offsetY?: number | null;
  captionsEnabled?: boolean | null;
  framingSegments?: unknown;
  scale?: number | null;
  barColor?: string | null;
  textOverlays?: unknown;
  cuts?: unknown;
  layout?: unknown;
};

/** A framing segment from the server; a two-person shot carries the crop for each half. */
type PlanSegment = TimelineSegment & { dual?: Framing[]; split?: boolean };

type VideoRow = {
  id: number;
  sourceUrl: string | null;
  hostedStatus: string;
  hostedUrl: string | null;
  hostError?: string | null;
  hostProgress?: number | null;
  hostedOffset?: number | null;
  width?: number | null;
  height?: number | null;
  transcript?: string | null;
  transcriptWords?: unknown;
  /** False when imported with subtitles off, so no transcript exists yet. */
  transcriptionEnabled?: boolean | null;
};

// ─── Live preview + trim editor ───────────────────────────────────────────────
function ClipEditorModal({
  clip, video, onDelete, onClose,
}: {
  clip: ClipRow;
  video: VideoRow | undefined;
  onDelete: () => void;
  onClose: () => void;
}) {
  const utils = trpc.useUtils();
  const [title, setTitle] = useState(clip.title ?? `Clip #${clip.id}`);
  /* Keep the clip's exact edges. They are chosen on word boundaries, and
   * rounding to whole seconds on open cut into the neighbouring words. */
  const [start, setStart] = useState(Math.max(0, Math.round((clip.startTime ?? 0) * 100) / 100));
  const [end, setEnd] = useState(Math.round((clip.endTime ?? (clip.startTime ?? 0) + 30) * 100) / 100);
  /** Jump cuts stored on the clip: pauses removed from the export. */
  const [cuts, setCuts] = useState<{ start: number; end: number }[]>((clip.cuts as { start: number; end: number }[] | null) ?? []);
  const [framing, setFraming] = useState<Framing>({
    zoom: clip.zoom ?? DEFAULT_FRAMING.zoom,
    offsetX: clip.offsetX ?? DEFAULT_FRAMING.offsetX,
    offsetY: clip.offsetY ?? DEFAULT_FRAMING.offsetY,
  });

  // ─── Undo/Redo for framing ─────────────────────────────────────────────────
  const [framingHistory, setFramingHistory] = useState<Framing[]>([]);
  const [framingFuture, setFramingFuture] = useState<Framing[]>([]);

  /** Wraps setFraming to push the previous value onto the undo stack. */
  const pushFraming = (next: Framing) => {
    setFramingHistory(h => [...h.slice(-30), framing]);
    setFramingFuture([]);
    setFraming(next);
  };

  const undo = () => {
    if (framingHistory.length === 0) return;
    const prev = framingHistory[framingHistory.length - 1];
    setFramingHistory(h => h.slice(0, -1));
    setFramingFuture(f => [...f, framing]);
    setFraming(prev);
  };

  const redo = () => {
    if (framingFuture.length === 0) return;
    const next = framingFuture[framingFuture.length - 1];
    setFramingFuture(f => f.slice(0, -1));
    setFramingHistory(h => [...h, framing]);
    setFraming(next);
  };

  // Ctrl+Z / Ctrl+Shift+Z keyboard shortcuts
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === "z" && !e.shiftKey) { e.preventDefault(); undo(); }
      if ((e.ctrlKey || e.metaKey) && e.key === "z" && e.shiftKey) { e.preventDefault(); redo(); }
      if ((e.ctrlKey || e.metaKey) && e.key === "y") { e.preventDefault(); redo(); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });
  // Whether subtitles get burned into the export.
  const [captionsOn, setCaptionsOn] = useState(clip.captionsEnabled ?? true);
  const [captionLanguageOverride, setCaptionLanguageOverride] = useState<string>();
  const [spokenLanguage, setSpokenLanguage] = useState("auto");
  // Video scale (how much of the 9:16 frame the video fills) and bar colour.
  const [videoScale, setVideoScale] = useState(clip.scale ?? 1);
  const [barColor, setBarColor] = useState(clip.barColor ?? "#000000");
  /*
   * The video was imported with subtitles off, so no speech-to-text has run and
   * there is no transcript. Changes the wording to offer generating one now.
   */
  const subtitlesOffForVideo = video?.transcriptionEnabled === false;

  /*
   * Timeline state. Framing segments and words are clip-relative seconds.
   * `selectedSegment` decides whether the reframe controls edit one section or
   * the whole clip.
   */
  const [segments, setSegments] = useState<TimelineSegment[]>(
    (clip.framingSegments as TimelineSegment[] | null) ?? []
  );
  const [music, setMusic] = useState<MusicTrack | null>(null);
  const [textOverlays, setTextOverlays] = useState<TextOverlay[]>(
    (clip.textOverlays as TextOverlay[] | null) ?? []
  );
  const [selectedSegment, setSelectedSegment] = useState<number | null>(null);
  const [playhead, setPlayhead] = useState(0);
  const [showTimeline, setShowTimeline] = useState(false);
  /** The exported MP4 gets a second player only on request; it is tall. */
  const [showRendered, setShowRendered] = useState(false);
  /*
   * Which end of a moving section the preview edits, and whether the preview is
   * currently playing. While playing, the framing follows the easing curve so
   * the move can be watched; when paused it shows the keyframe being edited.
   */
  const [editingKeyframe, setEditingKeyframe] = useState<Keyframe>("from");
  const [previewTime, setPreviewTime] = useState<number | null>(null);

  // Debounced so dragging the sliders does not reload the player on every pixel.
  const [previewRange, setPreviewRange] = useState({ start, end });
  useEffect(() => {
    const t = setTimeout(() => setPreviewRange({ start, end }), 350);
    return () => clearTimeout(t);
  }, [start, end]);

  /** AI reframing: the server follows the speaker's face and returns a framing timeline. */
  const autoFrame = trpc.clips.autoFrame.useMutation({
    onSuccess: (data: { found: boolean; segments: TimelineSegment[]; shots: number; reason: string | null; fitted?: number }) => {
      if (!data.found) {
        toast.info(data.reason ? `Nothing to reframe: ${data.reason}.` : "No face was found in this clip, so the framing was left as it is.");
        return;
      }
      setFraming({ zoom: 1, offsetX: 0, offsetY: 0 });
      setSegments(data.segments);
      setSelectedSegment(null);
      /* Stretches with nobody in them are shown whole on a blurred backdrop. */
      const whole = data.fitted ?? 0;
      if (whole > 0 && whole === data.segments.length) {
        toast.success("Nobody to follow in this clip, so it shows the whole frame on a blurred backdrop. Select a section to crop it instead.");
      } else {
        toast.success(`Framing now follows the speaker across ${data.shots} shot${data.shots === 1 ? "" : "s"}.${whole > 0
          ? ` ${whole} stretch${whole === 1 ? "" : "es"} with nobody in ${whole === 1 ? "it shows" : "them show"} the whole frame on a blurred backdrop.` : ""}`);
      }
    },
    onError: (err: { message: string }) => toast.error(err.message),
  });
  /** Video style the clip is exported in. Saved as soon as it is chosen. */
  const [layout, setLayout] = useState<VideoLayout | null>((clip.layout as VideoLayout | null) ?? null);
  const saveLayout = trpc.clips.update.useMutation({ onError: (err: { message: string }) => toast.error(err.message) });
  const chooseLayout = (next: VideoLayout | null) => {
    const chosen: VideoLayout = next ?? (layout?.auto ? layout : { style: "normal", auto: true });
    setLayout(chosen);
    saveLayout.mutate({ id: clip.id, layout: chosen });
  };
  /** Jump cuts: the server finds pauses and filler sounds from the word
   * timings, and leaves a pause alone when the sound track holds a laugh or
   * another reaction in it (`keptMoments`). */
  const tighten = trpc.clips.tighten.useMutation({
    onSuccess: (data: { cuts: { start: number; end: number }[]; removedSeconds: number; duration: number; keptMoments?: number }, vars: { enabled?: boolean }) => {
      setCuts(data.cuts);
      const kept = data.keptMoments ? ` Kept ${data.keptMoments} reaction${data.keptMoments === 1 ? "" : "s"} heard between the words.` : "";
      if (vars.enabled === false) toast.success("Cuts removed. The export is the full clip again.");
      else if (data.cuts.length === 0) toast.info(`No pauses long enough to cut in this clip.${kept}`);
      else toast.success(`Removed ${data.removedSeconds}s of pauses in ${data.cuts.length} cut${data.cuts.length === 1 ? "" : "s"}. The export will be ${(data.duration - data.removedSeconds).toFixed(1)}s.${kept}`);
    },
    onError: (err: { message: string }) => toast.error(err.message),
  });
  const update = trpc.clips.update.useMutation({
    onSuccess: async () => {
      await utils.clips.list.invalidate();
      toast.success("Clip updated");
    },
    onError: err => toast.error(err.message),
  });

  const render = trpc.clips.render.useMutation({
    onSuccess: async () => {
      await utils.clips.list.invalidate();
      toast.info("Rendering started. It will play here as an MP4 when ready.");
    },
    onError: err => toast.error(err.message),
  });

  const host = trpc.videos.host.useMutation({
    onSuccess: async () => {
      await utils.videos.list.invalidate();
      await utils.videos.sections.invalidate({ id: clip.videoId });
    },
    onError: err => toast.error(err.message),
  });

  const saveSubtitles = trpc.subtitles.save.useMutation({
    onError: err => toast.error(`Could not save subtitles: ${err.message}`),
  });

  const transcribeClip = trpc.clips.transcribe.useMutation({
    onSuccess: async res => {
      await utils.subtitles.get.invalidate({ clipId: clip.id });
      // Transcribing on demand turns subtitles back on for the video.
      await utils.videos.list.invalidate();
      toast.success(`Transcribed ${res.wordCount} timed words. Re-render to burn them in.`);
    },
    onError: err => toast.error(err.message),
  });

  // Saved caption style, so the reframe view shows what will be burned in.
  const { data: savedSubtitle } = trpc.subtitles.get.useQuery({ clipId: clip.id });
  const savedCaptionLanguage = (savedSubtitle?.style as { captionLanguage?: string } | undefined)?.captionLanguage ?? "auto";
  const captionLanguage = captionLanguageOverride ?? savedCaptionLanguage;
  const captionStyle: SubtitleStyle = {
    ...DEFAULT_SUBTITLE_STYLE,
    ...((savedSubtitle?.style as Partial<SubtitleStyle> | null) ?? {}),
  };
  const captionWords = useMemo(
    () => previewWordsFor(video?.transcript ?? "", clip.startTime, []),
    [video?.transcript, clip.startTime]
  );

  // Per-caption free position (override the global style for a specific caption).
  // Stored as a map from word index → {posX, posY} so each caption can be dragged
  // independently. Cleared whenever the subtitles are reset.
  const [captionPositions, setCaptionPositions] = useState<Record<number, { posX: number; posY: number }>>({});

  /*
   * One transport for both players. `seek` carries a nonce so reporting the
   * playback position back up cannot trigger a further seek, and `playing` lets
   * the full-frame view mirror the main preview instead of running its own clock.
   */
  const [seek, setSeek] = useState<{ time: number; nonce: number } | null>(null);
  const [playing, setPlaying] = useState(false);
  const seekNonce = useRef(0);

  /** Moves the playhead and takes both players with it. */
  const scrubTo = (t: number) => {
    setPlayhead(t);
    setPreviewTime(null);
    seekNonce.current += 1;
    setSeek({ time: Math.max(0, start + t - hostedOffset), nonce: seekNonce.current });
  };



  /*
   * Words for the timeline, rebased to clip-relative seconds. Stored words use
   * absolute source times, which the timeline should not expose.
   */
  const clipStartAbs = clip.startTime ?? 0;
  const [timelineWords, setTimelineWords] = useState<TimelineWord[] | null>(null);

  const storedWords = savedSubtitle?.words as TimelineWord[] | null | undefined;
  const effectiveWords = useMemo<TimelineWord[]>(() => {
    if (timelineWords) return timelineWords;
    /* Same order as the renderer: this clip's saved words, else the video's
     * transcript. Without the fallback the preview showed a static sample
     * while the export burned in the real, timed captions. */
    const transcriptWords = video?.transcriptWords as TimelineWord[] | null | undefined;
    const source = Array.isArray(storedWords) && storedWords.length > 0 ? storedWords : transcriptWords;
    if (!Array.isArray(source)) return [];
    const length = (clip.endTime ?? Infinity) - clipStartAbs;
    return source
      .map(w => ({ ...w, start: w.start - clipStartAbs, end: w.end - clipStartAbs }))
      .filter(w => w.end > 0 && w.start < length);
  }, [timelineWords, storedWords, video?.transcriptWords, clip.endTime, clipStartAbs]);

  const validRange = previewRange.end > previewRange.start;
  const sectionInput = {
    id: clip.videoId,
    ranges: [{ startTime: previewRange.start, endTime: previewRange.end }],
  };
  const sectionQuery = trpc.videos.sections.useQuery(sectionInput, {
    enabled: validRange,
    refetchInterval: query => video?.hostedStatus === "downloading" && !query.state.data?.sections?.[0] ? 3000 : false,
  });
  const section = validRange ? sectionQuery.data?.sections?.[0] : null;
  useEffect(() => {
    if (validRange && video?.hostedStatus === "ready" && !section) void sectionQuery.refetch();
  }, [validRange, video?.hostedStatus, video?.hostedUrl]);
  const hostedUrl = section?.url ?? null;
  const hostedOffset = section?.offset ?? 0;
  const [failedPreview, setFailedPreview] = useState<string | null>(null);
  const hostedStatus = section
    ? "ready"
    : host.isPending || video?.hostedStatus === "downloading"
      ? "downloading"
      : video?.hostedStatus === "error" || sectionQuery.isError || host.isError ? "error" : "none";
  const canImport = !!video?.sourceUrl && validRange;
  const importPreview = () => {
    if (canImport) host.mutate({ id: clip.videoId, startTime: previewRange.start, endTime: previewRange.end });
  };
  const attemptedImport = useRef("");
  useEffect(() => {
    if (!canImport || sectionQuery.isPending || hostedStatus !== "none") return;
    const key = `${clip.videoId}:${previewRange.start}:${previewRange.end}`;
    if (attemptedImport.current === key) return;
    attemptedImport.current = key;
    importPreview();
  }, [canImport, clip.videoId, hostedStatus, previewRange, sectionQuery.isPending]);
  /* Cuts are measured from the saved clip start; the player runs on the
   * imported file's clock. */
  const playerCuts = useMemo(
    () => cuts.map(c => ({
      start: (clip.startTime ?? 0) + c.start - hostedOffset,
      end: (clip.startTime ?? 0) + c.end - hostedOffset,
    })),
    [cuts, clip.startTime, hostedOffset]
  );
  const sourceYtId = parseYouTubeId(video?.sourceUrl);
  const duration = Math.max(0, end - start);

  /* The video style as the preview player imitates it. */
  const { data: library } = trpc.videos.list.useQuery(undefined, { enabled: layout?.backgroundVideoId != null });
  const backgroundUrl = layout?.backgroundVideoId != null
    ? ((library as { id: number; hostedUrl?: string | null }[] | undefined)?.find(v => v.id === layout.backgroundVideoId)?.hostedUrl ?? null)
    : null;
  const punches = useMemo(
    () => (layout?.style === "dynamic" ? punchIns(effectiveWords, duration) : []),
    [layout?.style, effectiveWords, duration],
  );
  /* Dual Speaker: which shots have two people, and the crop for each half.
   * The export frames every shot of this style itself, so its preview uses
   * that plan too rather than the manual framing. */
  const splitStyle = layout?.style === "gaming" ? "gaming" : layout?.style === "dual" ? "dual" : undefined;
  const checkAutoGaming = allowsAutoGaming(layout);
  const canCheckFraming = (!!splitStyle || checkAutoGaming) && !!video && hostedStatus === "ready" && validRange;
  const { data: splitPlan, isPending: splitPending } = trpc.videos.previewFraming.useQuery(
    { id: video?.id ?? 0, startTime: previewRange.start, endTime: previewRange.end, ...(splitStyle ? { style: splitStyle } : {}) },
    { enabled: canCheckFraming, staleTime: Infinity },
  );
  const answer = splitPlan as { gaming?: GamingSplit; segments?: PlanSegment[]; autoGaming?: { gaming: GamingSplit; segments: PlanSegment[] } } | undefined;
  const waitingForFraming = canCheckFraming && splitPending && (checkAutoGaming || splitStyle === "gaming");
  const autoGaming = checkAutoGaming ? answer?.autoGaming : undefined;
  const shownStyle = autoGaming ? "gaming" : splitStyle === "gaming" && answer && !answer.gaming ? "normal" : layout?.style ?? "normal";
  const shownCaptionStyle = montageCaptionStyle(shownStyle, captionStyle) as SubtitleStyle;
  /**
   * Only the caption belonging at the playhead.
   *
   * The overlay draws every word it is handed, so passing a whole clip's worth
   * stacked the transcript on top of the frame. The renderer shows one word at a
   * time, so the preview matches it. Falls back to the transcript sample when
   * there are no real word timings to place.
   *
   * When the playhead sits between words (or before/after all words), we show
   * the most-recent word that has already started — this prevents "nothing" from
   * appearing when the video is paused between subtitle events.
   */
  const visibleCaption = useMemo(() => {
    if (effectiveWords.length > 0) {
      // The line the renderer would show at the playhead, in the chosen design.
      const frame = captionFrame(effectiveWords, shownCaptionStyle, playhead);
      return frame ? { words: frame.words, activeIndex: frame.activeIndex, wordIndex: frame.anchorIndex } : null;
    }
    return captionWords.length > 0 ? { words: captionWords, activeIndex: 0, wordIndex: -1 } : null;
  }, [effectiveWords, playhead, captionWords, shownCaptionStyle.preset, shownCaptionStyle.fontSize, shownCaptionStyle.uppercase]);

  const plan = autoGaming ? autoGaming.segments
    : splitStyle ? (answer?.segments ?? []) : [];
  const planIndex = plan.length ? segmentAt(plan, playhead) : undefined;
  const planSegment = planIndex != null ? plan[planIndex] : undefined;
  const pair = planSegment?.dual?.length === 2 ? { top: planSegment.dual[0], bottom: planSegment.dual[1] } : null;
  const gamingPlan = shownStyle === "gaming" ? (autoGaming?.gaming ?? answer?.gaming) : undefined;
  const look = {
    style: shownStyle,
    backgroundUrl,
    punch: punches.some(([a, b]) => playhead >= a && playhead < b),
    dual: pair,
    hasDual: plan.some(seg => seg.dual || seg.split),
    /* Split except while the camera fills the screen. */
    gaming: gamingPlan && (!plan.length || planSegment?.split) ? gamingPlan : undefined,
  };
  const valid = end > start;
  const isRendered = !!clip.downloadUrl && clip.downloadUrl !== "#";
  const rendering = clip.status === "rendering";
  const canRender = valid && hostedStatus === "ready" && !rendering && !render.isPending && !update.isPending && !saveLayout.isPending;

  // Persist edits, then render from the saved values.
  /**
   * Framing edits apply to the selected timeline section, or to the whole clip
   * when nothing is selected.
   */
  const applyFraming = (next: Framing) => {
    const list = materialiseSegments(segments, duration, framing);
    if (selectedSegment != null && list[selectedSegment]) {
      const moving = isAnimated(list[selectedSegment]);
      setSegments(setSegmentKeyframe(
        list, selectedSegment, moving ? editingKeyframe : "from", next
      ));
    } else {
      // Track for undo: only push when this is a new distinct change.
      if (
        Math.abs(framing.zoom - next.zoom) > 0.01 ||
        Math.abs(framing.offsetX - next.offsetX) > 0.01 ||
        Math.abs(framing.offsetY - next.offsetY) > 0.01
      ) {
        // Debounce: only push to history if last push was >300ms ago
        const now = Date.now();
        if (now - lastFramingPushRef.current > 300) {
          setFramingHistory(h => [...h.slice(-30), framing]);
          setFramingFuture([]);
          lastFramingPushRef.current = now;
        }
      }
      setFraming(next);
    }
  };
  const lastFramingPushRef = useRef(0);

  /**
   * The framing the preview should show right now.
   *
   * While playing, this follows the animation so the eased move is visible. When
   * paused it shows the keyframe being edited, which is what dragging adjusts.
   */
  const activeFraming: Framing = useMemo(() => {
    const list = materialiseSegments(segments, duration, framing);

    if (previewTime != null) {
      /*
       * Preview time is on the hosted timeline. Segments are relative to the
       * clip's current start, which is what the timeline's axis measures.
       */
      const inClip = previewTime + hostedOffset - start;
      const idx = segmentAt(list, inClip);
      if (idx != null) return framingAt(list[idx], inClip);
    }

    if (selectedSegment != null && list[selectedSegment]) {
      const seg = list[selectedSegment];
      return isAnimated(seg) && editingKeyframe === "to"
        ? segmentTarget(seg)
        : framingAt(seg, seg.start);
    }
    return framing;
  }, [
    segments, duration, framing, previewTime, hostedOffset, start,
    selectedSegment, editingKeyframe,
  ]);

  /** Whether the section in view is shown whole on a blurred backdrop
   * instead of cropped. Follows the same section `activeFraming` does. */
  const activeFit = useMemo(() => {
    const list = materialiseSegments(segments, duration, framing);
    if (previewTime != null) {
      const idx = segmentAt(list, previewTime + hostedOffset - start);
      if (idx != null) return list[idx].fit;
    }
    return selectedSegment != null ? list[selectedSegment]?.fit : undefined;
  }, [segments, duration, framing, previewTime, hostedOffset, start, selectedSegment]);

  /**
   * What the preview plays: just the selected section, so its movement can be
   * watched on its own, otherwise the whole clip.
   */
  const previewSpan = useMemo(() => {
    const list = materialiseSegments(segments, duration, framing);
    if (selectedSegment != null && list[selectedSegment]) {
      const seg = list[selectedSegment];
      return { start: start + seg.start, end: start + seg.end };
    }
    return previewRange;
  }, [segments, duration, framing, selectedSegment, start, previewRange]);

  const saveAll = async () => {
    await update.mutateAsync({
      id: clip.id, title, startTime: start, endTime: end,
      ...framing, captionsEnabled: captionsOn,
      scale: videoScale, barColor,
      framingSegments: segments,
      textOverlays,
    });

    // Persist edited words back as absolute source times.
    const wordsChanged = !!timelineWords || Object.keys(captionPositions).length > 0;
    if (wordsChanged || captionLanguage !== savedCaptionLanguage) {
      await saveSubtitles.mutateAsync({
        clipId: clip.id,
        style: { ...captionStyle, captionLanguage },
        invalidateRender: true,
        words: wordsChanged ? effectiveWords.map((w, index) => ({
          ...w,
          start: w.start + clipStartAbs,
          end: w.end + clipStartAbs,
          ...captionPositions[index],
        })) : undefined,
      });
    }
  };

  const saveAndRender = async () => {
    try {
      await saveAll();
      await render.mutateAsync({ id: clip.id, ...framing, captionsEnabled: captionsOn });
    } catch { /* surfaced by the mutation handlers */ }
  };

  // Esc closes the editor.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const nudge = (which: "start" | "end", delta: number) => {
    if (which === "start") setStart(s => Math.max(0, s + delta));
    else setEnd(e => Math.max(1, e + delta));
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4" onClick={onClose}>
      <div className="absolute inset-0 bg-black/80 backdrop-blur-sm" />
      <div
        className="relative z-10 w-full max-w-5xl max-h-[94vh] overflow-y-auto animate-scale-in"
        onClick={e => e.stopPropagation()}
      >
        <div className="flex items-center justify-between mb-3">
          <h3 className="text-sm font-bold text-white truncate pr-4" style={{ fontFamily: "Montserrat, sans-serif" }}>
            {title}
          </h3>
          <div className="flex items-center gap-1 shrink-0">
            <button onClick={onDelete} title="Delete clip" aria-label="Delete clip"
              className="p-2 rounded-xl text-white/60 hover:text-white transition-colors"
              style={{ background: "rgba(229, 72, 77, 0.08)" }}>
              <Trash2 className="w-4 h-4" />
            </button>
            <button onClick={onClose} className="p-2 rounded-xl text-white/60 hover:text-white hover:bg-white/10 transition-colors">
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        <div className="grid gap-5 md:grid-cols-[320px_1fr]">
          {/* Live player — 9:16 */}
          <div className="mx-auto w-full" style={{ maxWidth: "320px" }}>
            {waitingForFraming ? (
              <div role="status" className="grid aspect-[9/16] place-content-center rounded-2xl bg-black text-center text-sm text-white">
                <Loader2 aria-hidden="true" className="mx-auto mb-2 size-5 motion-safe:animate-spin" />
                Checking clip framing…
              </div>
            ) : hostedStatus === "ready" && hostedUrl ? (
              <>
                {/* The exported result at full size. */}
                <CropView
                  key={hostedUrl}
                  src={hostedUrl}
                  onPreviewError={() => setFailedPreview(hostedUrl)}
                  framing={planSegment && !planSegment.dual ? framingAt(planSegment, playhead) : activeFraming}
                  fit={planSegment ? undefined : activeFit}
                  onChange={applyFraming}
                  startTime={previewSpan.start - hostedOffset}
                  endTime={previewSpan.end - hostedOffset}
                  className="w-full shadow-2xl"
                  scale={videoScale}
                  barColor={barColor}
                  skip={playerCuts}
                  look={look}
                  onTime={t => {
                    setPreviewTime(t);
                    setPlayhead(Math.max(0, t + hostedOffset - start));
                  }}
                  seekTo={seek}
                  onPlayingChange={setPlaying}
                >
                  {/* Mirror the toggle so the preview matches the export.
                      The overlay is draggable: each caption's position is
                      stored separately so different words can be placed
                      anywhere on the frame. */}
                  {captionsOn && visibleCaption && (() => {
                    const captionIdx = visibleCaption.wordIndex;
                    const word = effectiveWords[captionIdx];
                    const savedPosition = word?.posX != null && word.posY != null ? { posX: word.posX, posY: word.posY } : undefined;
                    const posOverride = captionPositions[captionIdx] ?? savedPosition;
                    return (
                      <SubtitleOverlay
                        words={visibleCaption.words}
                        activeIndex={visibleCaption.activeIndex}
                        /* Across the join while the picture is split. */
                        style={pair && shownCaptionStyle.posX == null && shownCaptionStyle.posY == null
                          ? { ...shownCaptionStyle, position: "center" } : shownCaptionStyle}
                        positionOverride={posOverride}
                        onPositionChange={pos => {
                          if (captionIdx >= 0) {
                            setCaptionPositions(prev => ({ ...prev, [captionIdx]: pos }));
                          }
                        }}
                      />
                    );
                  })()}
                  {/* Text overlays visible at current playhead */}
                  {textOverlays.filter(o => playhead >= o.start && playhead < o.end).map(o => (
                    <div
                      key={o.id}
                      className="absolute w-max max-w-[90%] -translate-x-1/2 -translate-y-1/2 pointer-events-none z-30"
                      style={{ left: `${o.posX * 100}%`, top: `${o.posY * 100}%` }}
                    >
                      <span
                        className="font-black text-center px-2"
                        style={{
                          fontSize: `${o.fontSize / 10.8}cqw`,
                          color: o.color,
                          textShadow: "0 2px 8px rgba(0,0,0,0.8), 0 0 2px rgba(0,0,0,0.9)",
                          fontFamily: "Montserrat, Inter, sans-serif",
                        }}
                      >
                        {o.text}
                      </span>
                    </div>
                  ))}
                </CropView>

                {/* Full frame, for choosing what the vertical crop keeps. */}
                <div className="mt-3">
                  <p className="text-[11px] font-semibold text-white/70 mb-1.5">
                    {selectedSegment != null
                      ? `Full frame — setting where section ${selectedSegment + 1} ${editingKeyframe === "to" ? "ends" : "starts"}`
                      : "Full frame — drag the box to reframe"}
                  </p>
                  <VideoFramer
                    src={hostedUrl}
                    framing={activeFraming}
                    onChange={applyFraming}
                    startTime={previewSpan.start - hostedOffset}
                    endTime={previewSpan.end - hostedOffset}
                    // previewTime is the raw video currentTime reported by CropView.
                    // Pass it directly so both players show the exact same frame.
                    followTime={previewTime}
                    followPlaying={playing}
                  />
                </div>
              </>
            ) : isRendered ? (
              /*
               * Not imported, but there is a finished MP4. Showing that is far
               * more useful than an empty "not imported" placeholder, and it
               * keeps the modal to one video instead of stacking two.
               */
              <ClipPreview
                url={clip.downloadUrl}
                className="rounded-2xl shadow-2xl w-full"
                style={{ aspectRatio: "9/16" }}
              />
            ) : (
              <ClipPreview
                url={hostedStatus === "error" ? null : (video?.sourceUrl ?? null)}
                hostingStatus={hostedStatus}
                hostingProgress={video?.hostProgress ?? 0}
                onHost={canImport ? importPreview : undefined}
                className="rounded-2xl shadow-2xl w-full"
                style={{ aspectRatio: "9/16" }}
              />
            )}

            <p className="mt-2 text-[11px] text-center text-white/50">
              {hostedStatus === "ready"
                ? rendering
                  ? "Rendering your MP4 — it will appear here when ready."
                  : isRendered
                    ? "Move the frame to reframe. Re-render to bake in changes."
                    : "Drag the frame to choose what stays in the vertical crop."
                : hostedStatus === "downloading"
                  ? `Importing the video… ${video?.hostProgress ?? 0}%`
                  : isRendered
                    ? "Your exported clip. Import the source again to reframe or re-render it."
                    : "Import the video to preview and edit it here."}
            </p>

            {/* Offer the import without an empty player taking up the space. */}
            {hostedStatus !== "downloading" && isRendered && canImport && !section && (
              <button
                onClick={importPreview}
                disabled={host.isPending}
                className="mt-2 w-full flex items-center justify-center gap-2 py-2 rounded-xl text-[11px] font-bold transition-colors disabled:opacity-40"
                style={{ background: "rgba(49, 94, 245, 0.08)", color: "var(--cobalt)" }}
              >
                {host.isPending
                  ? <><Loader2 className="w-3 h-3 animate-spin" /> Importing…</>
                  : <><Download className="w-3 h-3" /> Import source to edit</>}
              </button>
            )}

            {hostedUrl && failedPreview === hostedUrl && isRendered && (
              <div className="mt-3">
                <p className="mb-1 text-xs text-white/70">Last export</p>
                <ClipPreview url={clip.downloadUrl} style={{ aspectRatio: "9/16" }} />
              </div>
            )}

            {!section && !canImport && !sectionQuery.isPending && !isRendered && (
              <p className="mt-2 text-center text-xs text-white/70">The source file is unavailable. Upload the original video again to edit this range.</p>
            )}

            {hostedStatus === "error" && video?.hostError && (
              <p className="mt-2 text-[11px] text-center leading-relaxed" style={{ color: "oklch(0.72 0.19 45)" }}>
                {video.hostError}
              </p>
            )}

            {/* Captions need a transcript on the video row to burn in. */}
            {hostedStatus === "ready" && !video?.transcript && (
              <p className="mt-2 text-[11px] text-center leading-relaxed" style={{ color: "oklch(0.78 0.16 85)" }}>
                This video has no saved transcript, so the export will have no captions.
                Re-run it through Create to extract one.
              </p>
            )}

            {/* Be explicit about caption sync, since estimated timings drift. */}
            {hostedStatus === "ready" && video?.transcript && (
              <p className="mt-2 text-[11px] text-center leading-relaxed text-white/45">
                {video.transcriptWords
                  ? "Captions use real timings from the source track."
                  : "Captions have no source timings, so they are spread evenly and will drift from speech."}
              </p>
            )}

            {/*
              * The finished clip. Only worth a second player when the editing
              * preview is already occupying the first one — otherwise it is
              * shown above instead. Collapsed by default so the modal does not
              * become two full-height videos tall.
              */}
            {isRendered && hostedStatus === "ready" && (
              <div className="mt-3">
                <button
                  onClick={() => setShowRendered(v => !v)}
                  className="w-full flex items-center justify-between gap-2 text-[11px] font-semibold text-white/70 hover:text-white transition-colors"
                >
                  <span>Rendered result</span>
                  <ChevronDown
                    className={`w-3.5 h-3.5 transition-transform ${showRendered ? "rotate-180" : ""}`}
                  />
                </button>
                {showRendered && (
                  <ClipPreview
                    url={clip.downloadUrl}
                    className="rounded-xl w-full mt-1.5"
                    style={{ aspectRatio: "9/16" }}
                  />
                )}
              </div>
            )}
          </div>

          {/* Live edit controls */}
          <div className="space-y-4">
          <div className="glass rounded-2xl p-5 space-y-5">
            <div className="flex items-center gap-2">
              <Scissors className="w-4 h-4" style={{ color: "var(--cobalt)" }} />
              <span className="text-sm font-bold text-foreground">Live Edit</span>
            </div>

            <div className="space-y-2">
              <label className="text-xs font-medium text-muted-foreground">Title</label>
              <input
                value={title}
                onChange={e => setTitle(e.target.value)}
                className="w-full px-3 py-2 rounded-xl bg-input border border-border text-foreground text-sm focus:outline-none focus:ring-2 focus:ring-primary/50"
              />
            </div>

            {/* Start */}
            <TrimControl
              label="Start"
              value={start}
              max={Math.max(end + 300, 600)}
              onChange={setStart}
              onNudge={d => nudge("start", d)}
            />

            {/* End */}
            <TrimControl
              label="End"
              value={end}
              max={Math.max(end + 300, 600)}
              onChange={setEnd}
              onNudge={d => nudge("end", d)}
            />

            <div className="flex items-center justify-between text-xs">
              <span className="text-muted-foreground">Clip length</span>
              <span className={`font-bold ${valid ? "text-foreground" : "text-red-400"}`}>
                {valid ? `${Math.round(duration * 10) / 10}s` : "End must be after start"}
              </span>
            </div>

            {duration > 0 && (duration < 5 || duration > 180) && valid && (
              <p className="text-[11px] text-yellow-400/80">
                {duration < 5
                  ? "Very short clips rarely perform well. 15–60s is the sweet spot."
                  : "Long clips lose retention on short-form platforms."}
              </p>
            )}

            <div className="flex gap-2 pt-1">
              <button
                onClick={() => { void saveAll().then(() => toast.success("Clip saved")).catch(() => {}); }}
                disabled={!valid || update.isPending || saveSubtitles.isPending}
                className="flex-1 flex items-center justify-center gap-2 py-2.5 rounded-xl text-sm font-bold text-foreground bg-secondary/70 transition-all hover:opacity-90 disabled:opacity-40 disabled:cursor-not-allowed"
              >
                {update.isPending ? <Loader2 className="w-4 h-4 animate-spin" /> : <><Save className="w-4 h-4" /> Save</>}
              </button>
              <button
                onClick={() => {
                  setTitle(clip.title ?? `Clip #${clip.id}`);
                  setStart(Math.max(0, Math.round((clip.startTime ?? 0) * 100) / 100));
                  setEnd(Math.round((clip.endTime ?? (clip.startTime ?? 0) + 30) * 100) / 100);
                  setFraming({
                    zoom: clip.zoom ?? DEFAULT_FRAMING.zoom,
                    offsetX: clip.offsetX ?? DEFAULT_FRAMING.offsetX,
                    offsetY: clip.offsetY ?? DEFAULT_FRAMING.offsetY,
                  });
                  // Also discard timeline edits, so Reset is a true revert.
                  setSegments((clip.framingSegments as TimelineSegment[] | null) ?? []);
                  setVideoScale(clip.scale ?? 1);
                  setBarColor(clip.barColor ?? "#000000");
                  setTextOverlays((clip.textOverlays as TextOverlay[] | null) ?? []);
                  setSelectedSegment(null);
                  setTimelineWords(null);
                  setCaptionPositions({});
                }}
                className="px-4 py-2.5 rounded-xl text-sm font-semibold text-muted-foreground bg-secondary/60 hover:text-foreground transition-colors"
              >
                Reset
              </button>
              <button
                onClick={() => autoFrame.mutate({ id: clip.id })}
                disabled={hostedStatus !== "ready" || autoFrame.isPending}
                title={hostedStatus === "ready" ? "Follow the speaker's face automatically" : "Import the video first"}
                className="flex items-center gap-2 px-4 py-2.5 rounded-xl text-sm font-semibold text-white transition-opacity hover:opacity-90 disabled:opacity-40"
                style={{ background: "var(--cobalt)" }}
              >
                {autoFrame.isPending ? <Loader2 className="w-4 h-4 animate-spin" /> : <ScanFace className="w-4 h-4" />} AI reframe
              </button>
              <button
                onClick={() => tighten.mutate({ id: clip.id, enabled: cuts.length === 0 })}
                disabled={tighten.isPending}
                title={cuts.length ? "Put the removed pauses back" : "Cut pauses and filler sounds out of the export"}
                className="flex items-center gap-2 px-4 py-2.5 rounded-xl text-sm font-semibold text-white transition-opacity hover:opacity-90 disabled:opacity-40"
                style={{ background: cuts.length ? "var(--coral)" : "var(--cobalt)" }}
              >
                {tighten.isPending ? <Loader2 className="w-4 h-4 animate-spin" /> : <Scissors className="w-4 h-4" />}
                {cuts.length ? `Undo ${cuts.length} cut${cuts.length === 1 ? "" : "s"}` : "Tighten"}
              </button>
            </div>

            <div className="rounded-2xl border border-border p-4">
              <p className="text-sm font-semibold text-foreground mb-2">Video style</p>
              <VideoStylePicker value={layout} onChange={chooseLayout} excludeVideoId={video?.id} allowAuto />
            </div>

            {/* Undo / Redo */}
            <div className="flex items-center gap-1">
              <button
                onClick={undo}
                disabled={framingHistory.length === 0}
                title="Undo (Ctrl+Z)"
                className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-bold transition-all hover:bg-foreground/10 disabled:opacity-30 disabled:cursor-not-allowed"
              >
                <Undo2 className="w-3.5 h-3.5" /> Undo
              </button>
              <button
                onClick={redo}
                disabled={framingFuture.length === 0}
                title="Redo (Ctrl+Shift+Z)"
                className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-bold transition-all hover:bg-foreground/10 disabled:opacity-30 disabled:cursor-not-allowed"
              >
                <Redo2 className="w-3.5 h-3.5" /> Redo
              </button>
            </div>

            {/* Timeline: per-section zoom and subtitle word editing. */}
            <button
              onClick={() => setShowTimeline(v => !v)}
              disabled={hostedStatus !== "ready"}
              className="w-full flex items-center justify-center gap-2 py-2 rounded-xl text-xs font-bold transition-all hover:opacity-90 disabled:opacity-40"
              style={{ background: "var(--secondary)", color: "var(--foreground)" }}
            >
              <Clock className="w-3.5 h-3.5" />
              {showTimeline ? "Hide timeline" : "Timeline · zoom per section & edit words"}
              {segments.length > 1 && !showTimeline && (
                <span className="px-1.5 py-0.5 rounded text-[10px]"
                  style={{ background: "rgba(49, 94, 245, 0.12)", color: "var(--cobalt)" }}>
                  {segments.length} sections
                </span>
              )}
            </button>

            {/* Video scale — make the video smaller within the 9:16 frame */}
            <div className="space-y-2 py-1">
              <div className="flex items-center gap-2">
                <Maximize2 className="w-4 h-4 text-muted-foreground" />
                <div className="flex-1">
                  <p className="text-sm font-semibold text-foreground leading-tight">Video Size</p>
                  <p className="text-[11px] text-muted-foreground">
                    {videoScale >= 0.999 ? "Full frame" : `${Math.round(videoScale * 100)}% — bars visible`}
                  </p>
                </div>
                <span className="text-[11px] font-bold text-foreground tabular-nums w-10 text-right">
                  {Math.round(videoScale * 100)}%
                </span>
              </div>
              <input
                type="range"
                min={0.3}
                max={1}
                step={0.05}
                value={videoScale}
                onChange={e => setVideoScale(Number(e.target.value))}
                className="w-full accent-[var(--cobalt)]"
                aria-label="Video scale"
              />
              {videoScale < 0.999 && (
                <div className="flex items-center gap-2 pt-1">
                  <span className="text-[11px] text-muted-foreground">Bar colour</span>
                  <input
                    type="color"
                    value={barColor}
                    onChange={e => setBarColor(e.target.value)}
                    className="w-7 h-7 rounded-md border border-white/10 cursor-pointer"
                    style={{ padding: 1 }}
                    aria-label="Background bar colour"
                  />
                  <span className="text-[11px] font-mono text-muted-foreground">{barColor}</span>
                </div>
              )}
            </div>

            {/* Subtitles on/off for the export. */}
            <div className="flex items-center justify-between gap-3 py-1">
              <div className="flex items-center gap-2">
                <Captions className="w-4 h-4" style={{ color: captionsOn ? "var(--cobalt)" : "var(--muted-foreground)" }} />
                <div>
                  <p className="text-sm font-semibold text-foreground leading-tight">Burn in subtitles</p>
                  <p className="text-[11px] text-muted-foreground">
                    {captionsOn ? "Captions baked into the MP4" : "Clean clip, no text"}
                  </p>
                </div>
              </div>
              <button
                role="switch"
                aria-checked={captionsOn}
                aria-label="Burn subtitles into the exported clip"
                onClick={() => setCaptionsOn(v => !v)}
                className="w-11 h-6 rounded-full transition-colors relative shrink-0"
                style={{ background: captionsOn ? "var(--cobalt)" : "var(--secondary)" }}
              >
                <span
                  className="absolute top-0.5 w-5 h-5 rounded-full bg-white transition-all"
                  style={{ left: captionsOn ? "1.375rem" : "0.125rem" }}
                />
              </button>
            </div>

            {/* Speech-to-text on the clip's own audio: the only way to get
                captions that actually track the speech.

                `force` is set because pressing this button is an explicit
                request, which is also what re-enables subtitles for a video
                that was imported with them switched off. */}
            {captionsOn && <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <label className="text-xs font-semibold">
                Caption language
                <select aria-label="Caption language" value={captionLanguage} onChange={event => setCaptionLanguageOverride(event.target.value)}
                  className="mt-1 block w-full rounded-lg border border-border bg-background px-3 py-2 text-sm">
                  <option value="auto">Same as video</option>
                  {CAPTION_LANGUAGES.map(option => <option key={option.code} value={option.code}>{option.label}</option>)}
                </select>
              </label>
              <label className="text-xs font-semibold">
                Spoken language for re-transcription
                <select aria-label="Spoken language for re-transcription" value={spokenLanguage} onChange={event => setSpokenLanguage(event.target.value)}
                  className="mt-1 block w-full rounded-lg border border-border bg-background px-3 py-2 text-sm">
                  <option value="auto">Same as video</option>
                  {CAPTION_LANGUAGES.map(option => <option key={option.code} value={option.code}>{option.label}</option>)}
                </select>
              </label>
              {captionLanguage !== "auto" && <p className="text-xs text-muted-foreground sm:col-span-2">The preview shows the original captions. Translation is applied at export.</p>}
            </div>}
            {captionsOn && <button
              onClick={() => transcribeClip.mutate({ id: clip.id, force: true, language: spokenLanguage === "auto" ? undefined : spokenLanguage })}
              disabled={hostedStatus !== "ready" || transcribeClip.isPending}
              className="w-full flex items-center justify-center gap-2 py-2.5 rounded-xl text-sm font-bold transition-all hover:opacity-90 disabled:opacity-40 disabled:cursor-not-allowed"
              style={{ background: "rgba(221, 125, 113, 0.1)", color: "var(--coral)" }}
            >
              {transcribeClip.isPending
                ? <><Loader2 className="w-4 h-4 animate-spin" /> Transcribing audio…</>
                : subtitlesOffForVideo
                  ? <><Mic className="w-4 h-4" /> Generate Transcript Now</>
                  : <><Mic className="w-4 h-4" /> {savedSubtitle?.words ? "Re-transcribe captions" : "Transcribe captions (accurate)"}</>}
            </button>}

            {captionsOn && (subtitlesOffForVideo ? (
              <p className="text-[11px] text-center text-muted-foreground">
                This video was imported with subtitles off, so nothing has been
                transcribed yet and no AI credits were used. Generate a transcript
                to get captions for this clip.
              </p>
            ) : savedSubtitle?.words ? (
              <p className="text-[11px] text-center" style={{ color: "var(--mint)" }}>
                Captions transcribed from this clip's audio.
              </p>
            ) : (
              <p className="text-[11px] text-center text-muted-foreground">
                Transcribe for captions that match the speech. Otherwise the source
                caption track is used, which drifts.
              </p>
            ))}

            {/* Bakes the trim and framing into a real MP4 we host and play. */}
            <button
              onClick={saveAndRender}
              disabled={!canRender}
              className="w-full flex items-center justify-center gap-2 py-2.5 rounded-xl text-sm font-bold text-white transition-all hover:opacity-90 disabled:opacity-40 disabled:cursor-not-allowed"
              style={{ background: "linear-gradient(135deg, var(--cobalt), oklch(0.55 0.22 270))" }}
            >
              {rendering || render.isPending
                ? <><Loader2 className="w-4 h-4 animate-spin" /> Rendering…</>
                : <><Film className="w-4 h-4" /> {isRendered ? "Re-render MP4" : "Save & Render MP4"}</>}
            </button>

            {hostedStatus !== "ready" && (
              <p className="text-[11px] text-center text-muted-foreground">
                {hostedStatus === "downloading"
                  ? "Rendering unlocks once the import finishes."
                  : "Import the video first to render clips."}
              </p>
            )}

            {isRendered && clip.downloadUrl && (
              <a
                href={downloadUrl(clip.downloadUrl)}
                download
                onClick={downloadMedia(clip.downloadUrl)}
                className="w-full flex items-center justify-center gap-2 py-2.5 rounded-xl text-sm font-bold transition-all hover:opacity-90"
                style={{ background: "rgba(89, 164, 133, 0.1)", color: "var(--mint)" }}
              >
                <Download className="w-4 h-4" /> Download MP4
              </a>
            )}

            {clip.status === "done" && clip.downloadUrl && <a href={`/dashboard/publish?clip=${clip.id}`}
              className="flex w-full items-center justify-center rounded-xl bg-primary px-4 py-2.5 text-sm font-bold text-primary-foreground">Publish to social media</a>}

            {/* Attribution back to the original source. */}
            {sourceYtId && (
              <a
                href={youTubeWatchUrl(sourceYtId, start)}
                target="_blank"
                rel="noopener noreferrer"
                className="flex items-center justify-center gap-1.5 text-xs text-muted-foreground hover:text-foreground transition-colors"
              >
                <ExternalLink className="w-3.5 h-3.5" /> View original at {formatTime(start)}
              </a>
            )}
          </div>

          {/* The timeline sits below the controls so it can span the width. */}
          {/*
            * Not gated on the import: subtitle timings and zoom sections are
            * plain data and editing them needs no video. Only the preview above
            * does, so the timeline stays usable either way.
            */}
          {showTimeline && (
            <ClipTimeline
              duration={Math.max(1, end - start)}
              segments={segments}
              onSegmentsChange={setSegments}
              selectedSegment={selectedSegment}
              onSelectSegment={setSelectedSegment}
              words={effectiveWords}
              onWordsChange={setTimelineWords}
              playheadSeconds={playhead}
              cuts={cuts}
              onScrub={scrubTo}
              baseFraming={framing}
              editingKeyframe={editingKeyframe}
              onEditingKeyframeChange={setEditingKeyframe}
              music={music}
              onMusicChange={setMusic}
              textOverlays={textOverlays}
              onTextOverlaysChange={setTextOverlays}
            />
          )}
          </div>
        </div>
      </div>

      {/* Music player — invisible, synced to the clip playhead */}
      {music && (
        <MusicPlayer
          music={music}
          playing={playing}
          playheadSeconds={playhead}
        />
      )}
    </div>
  );
}

function TrimControl({
  label, value, max, onChange, onNudge,
}: {
  label: string;
  value: number;
  max: number;
  onChange: (v: number) => void;
  onNudge: (delta: number) => void;
}) {
  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between">
        <label className="text-xs font-medium text-muted-foreground">{label}</label>
        <div className="flex items-center gap-1">
          <button onClick={() => onNudge(-1)}
            className="px-2 py-0.5 rounded-md text-xs font-bold bg-secondary/60 text-muted-foreground hover:text-foreground transition-colors">
            −1s
          </button>
          <span className="min-w-[52px] text-center text-xs font-bold text-foreground tabular-nums">
            {formatTime(value)}
          </span>
          <button onClick={() => onNudge(1)}
            className="px-2 py-0.5 rounded-md text-xs font-bold bg-secondary/60 text-muted-foreground hover:text-foreground transition-colors">
            +1s
          </button>
        </div>
      </div>
      <input
        type="range"
        min={0}
        max={max}
        step={1}
        value={Math.min(value, max)}
        onChange={e => onChange(Number(e.target.value))}
        className="w-full accent-[var(--cobalt)]"
        aria-label={`${label} time in seconds`}
      />
    </div>
  );
}

// ─── Main page ────────────────────────────────────────────────────────────────
export default function ClipsPage() {
  // Poll so newly created clips appear live without a manual refresh.
  const { data: clips, isLoading } = trpc.clips.list.useQuery(undefined, {
    refetchInterval: 5000,
    refetchOnWindowFocus: true,
  });
  // Poll too, so an in-flight import flips the UI to ready on its own.
  const { data: videos } = trpc.videos.list.useQuery(undefined, { refetchInterval: 5000 });
  const utils = trpc.useUtils();
  const [editingId, setEditingId] = useState<number | null>(null);

  const render = trpc.clips.render.useMutation({
    onSuccess: async () => {
      await utils.clips.list.invalidate();
      toast.info("Rendering started. The clip will appear in our player when it is ready.");
    },
    onError: err => toast.error(err.message),
  });

  const host = trpc.videos.host.useMutation({
    onSuccess: async () => {
      await utils.videos.list.invalidate();
      toast.info("Importing the video to the server…");
    },
    onError: err => toast.error(err.message),
  });

  const remove = trpc.clips.delete.useMutation({
    onSuccess: async () => {
      await utils.clips.list.invalidate();
      toast.success("Clip deleted");
    },
    onError: err => toast.error(err.message),
  });

  const videoFor = (clip: { videoId: number }) =>
    videos?.find(v => v.id === clip.videoId) as VideoRow | undefined;

  const confirmDelete = (clip: ClipRow) => {
    const name = clip.title ?? `Clip #${clip.id}`;
    // Deleting also removes the rendered file, so confirm before doing it.
    if (!window.confirm(`Delete "${name}"? This also removes its rendered MP4 and cannot be undone.`)) return;
    if (editingId === clip.id) setEditingId(null);
    remove.mutate({ id: clip.id });
  };

  const handleRender = (id: number) => render.mutate({ id });

  // Read the clip fresh from polled data so the modal stays current.
  const editingClip = editingId != null
    ? (clips?.find(c => c.id === editingId) as ClipRow | undefined) ?? null
    : null;

  return (
    <AppLayout title="Clips">
      {editingClip && (
        <ClipEditorModal
          clip={editingClip}
          video={videoFor(editingClip)}
          onDelete={() => confirmDelete(editingClip)}
          onClose={() => setEditingId(null)}
        />
      )}

      <div className="mb-6 flex items-center justify-between flex-wrap gap-3">
        <div>
          <h2 className="text-xl font-bold text-foreground mb-1" style={{ fontFamily: "Montserrat, sans-serif" }}>Your Clips</h2>
          <p className="text-sm text-muted-foreground">Preview clips live, trim them in place, and export when you are happy.</p>
        </div>
        {clips && clips.length > 0 && (
          <div className="flex items-center gap-2 px-3 py-1.5 rounded-xl bg-secondary/60 text-xs text-muted-foreground">
            <Film className="w-3.5 h-3.5" /> {clips.length} clip{clips.length !== 1 ? "s" : ""}
          </div>
        )}
      </div>

      {isLoading ? (
        <div className="flex items-center justify-center py-20">
          <Loader2 className="w-6 h-6 animate-spin text-muted-foreground" />
        </div>
      ) : !clips?.length ? (
        <div className="flex flex-col items-center justify-center py-20 gap-4">
          <div className="w-16 h-16 rounded-2xl flex items-center justify-center" style={{ background: "var(--secondary)" }}>
            <Film className="w-8 h-8 text-muted-foreground" />
          </div>
          <div className="text-center">
            <p className="text-base font-semibold text-foreground mb-1">No clips yet</p>
            <p className="text-sm text-muted-foreground">Use the Create workflow or AI Highlights to generate clips.</p>
          </div>
          <a href="/dashboard/create">
            <button className="flex items-center gap-2 px-5 py-2.5 rounded-xl text-sm font-semibold text-white transition-all hover:opacity-90"
              style={{ background: "var(--cobalt)" }}>
              <Zap className="w-4 h-4" /> Start Creating
            </button>
          </a>
        </div>
      ) : (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
          {clips.map(clip => {
            const row = clip as ClipRow;
            const video = videoFor(clip);
            const hostedStatus = (video?.hostedStatus ?? "none") as "none" | "downloading" | "ready" | "error";
            const ytId = parseYouTubeId(video?.sourceUrl);
            const open = () => setEditingId(clip.id);

            return (
              <div key={clip.id} className="glass rounded-2xl overflow-hidden hover:border-primary/30 transition-colors group">
                {/* Thumbnail — real poster frame when we have one */}
                {/* Always a dark picture, so its badges use the dark palette in
                    either theme; the light one was dark text on a dark image. */}
                <div
                  className="dark relative cursor-pointer overflow-hidden"
                  /* A fixed height across the whole card. A 9:16 box capped at this
                   * height came out a third of the card wide, with a blank strip beside it. */
                  style={{ height: "200px", background: "linear-gradient(135deg, #0a0a1a, #1a0a2e)" }}
                  onClick={open}
                >
                  {ytId && (
                    <img
                      src={youTubeThumbnail(ytId)}
                      alt=""
                      className="absolute inset-0 w-full h-full object-cover"
                      loading="lazy"
                    />
                  )}
                  <div className="absolute inset-0 flex items-center justify-center">
                    <div className="w-12 h-12 rounded-full flex items-center justify-center transition-transform group-hover:scale-110"
                      style={{ background: "rgba(49, 94, 245, 0.18)", backdropFilter: "blur(4px)" }}>
                      <Play className="w-5 h-5 ml-0.5 text-white" />
                    </div>
                  </div>
                  <div className="absolute inset-0 flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity"
                    style={{ background: "rgba(0,0,0,0.4)" }}>
                    <div className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-bold text-white"
                      style={{ background: "var(--cobalt)" }}>
                      <Maximize2 className="w-3.5 h-3.5" /> Preview & Edit
                    </div>
                  </div>
                  <div className="absolute top-2 right-2"><StatusBadge status={clip.status} /></div>

                  {/* Delete — stopPropagation so it does not open the editor. */}
                  <button
                    onClick={e => { e.stopPropagation(); confirmDelete(row); }}
                    disabled={remove.isPending}
                    aria-label={`Delete ${clip.title ?? `clip ${clip.id}`}`}
                    title="Delete clip"
                    className="absolute top-2 left-2 p-1.5 rounded-lg text-white/70 hover:text-white transition-colors disabled:opacity-40"
                    style={{ background: "rgba(0,0,0,0.55)", backdropFilter: "blur(4px)" }}
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                  {clip.engagementScore != null && (
                    <div className="absolute bottom-2 left-2 flex items-center gap-1 px-2 py-0.5 rounded-lg text-xs font-bold"
                      style={{ background: "rgba(89, 164, 133, 0.12)", color: "var(--mint)" }}>
                      <TrendingUp className="w-3 h-3" /> {clip.engagementScore}
                    </div>
                  )}
                </div>

                {/* Info */}
                <div className="p-4">
                  <h3 className="text-sm font-bold text-foreground mb-2 truncate" style={{ fontFamily: "Montserrat, sans-serif" }}>
                    {clip.title ?? `Clip #${clip.id}`}
                  </h3>
                  <div className="flex items-center gap-3 text-xs text-muted-foreground mb-3">
                    <span className="flex items-center gap-1">
                      <Clock className="w-3 h-3" />{formatTime(clip.startTime)}–{formatTime(clip.endTime)}
                    </span>
                    {clip.startTime != null && clip.endTime != null && (
                      <span>{Math.round(clip.endTime - clip.startTime)}s</span>
                    )}
                    <FramingBadge framing={{
                      zoom: row.zoom ?? 1,
                      offsetX: row.offsetX ?? 0,
                      offsetY: row.offsetY ?? 0,
                    }} />
                  </div>

                  {/* Failures state their reason so they are not a dead end. */}
                  {hostedStatus === "error" && video?.hostError ? (
                    <p className="text-[11px] mb-3 leading-relaxed" style={{ color: "oklch(0.72 0.19 45)" }}>
                      {video.hostError}
                    </p>
                  ) : clip.status === "error" && row.errorMessage ? (
                    <p className="text-[11px] mb-3 leading-relaxed" style={{ color: "oklch(0.72 0.19 45)" }}>
                      {row.errorMessage}
                    </p>
                  ) : null}

                  <div className="flex gap-2">
                    <button onClick={open}
                      className="flex-1 flex items-center justify-center gap-1.5 py-2 rounded-lg text-xs font-semibold transition-all hover:opacity-80"
                      style={{ background: "rgba(49, 94, 245, 0.08)", color: "var(--cobalt)" }}>
                      <Play className="w-3.5 h-3.5" /> Preview
                    </button>

                    {/* Importing the video is the gate for everything else. */}
                    {hostedStatus === "none" && video && (
                      <button onClick={() => host.mutate({ id: video.id, startTime: clip.startTime ?? undefined, endTime: clip.endTime ?? undefined })} disabled={host.isPending}
                        className="flex-1 flex items-center justify-center gap-1.5 py-2 rounded-lg text-xs font-semibold text-white transition-all hover:opacity-80 disabled:opacity-50"
                        style={{ background: "var(--cobalt)" }}>
                        <CloudDownload className="w-3.5 h-3.5" /> Import
                      </button>
                    )}
                    {hostedStatus === "downloading" && (
                      <div className="flex-1 flex items-center justify-center gap-1.5 py-2 rounded-lg text-xs font-semibold text-muted-foreground bg-secondary/60">
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        {video?.hostProgress ? `${video.hostProgress}%` : "Importing…"}
                      </div>
                    )}

                    {hostedStatus === "ready" && clip.status === "rendering" && (
                      <div className="flex-1 flex items-center justify-center gap-1.5 py-2 rounded-lg text-xs font-semibold text-muted-foreground bg-secondary/60">
                        <Loader2 className="w-3.5 h-3.5 animate-spin" /> Rendering…
                      </div>
                    )}
                    {hostedStatus === "ready" && clip.status !== "rendering" && (
                      clip.downloadUrl && clip.downloadUrl !== "#" ? (
                        <a href={downloadUrl(clip.downloadUrl)} download onClick={downloadMedia(clip.downloadUrl)}
                          className="flex-1 flex items-center justify-center gap-1.5 py-2 rounded-lg text-xs font-semibold transition-all hover:opacity-80"
                          style={{ background: "rgba(89, 164, 133, 0.1)", color: "var(--mint)" }}>
                          <Download className="w-3.5 h-3.5" /> Download
                        </a>
                      ) : (
                        <button onClick={() => handleRender(clip.id)} disabled={render.isPending}
                          className="flex-1 flex items-center justify-center gap-1.5 py-2 rounded-lg text-xs font-semibold text-white transition-all hover:opacity-80 disabled:opacity-50"
                          style={{ background: "var(--cobalt)" }}>
                          <Zap className="w-3.5 h-3.5" /> Render MP4
                        </button>
                      )
                    )}
                    {clip.status === "done" && clip.downloadUrl && <a href={`/dashboard/publish?clip=${clip.id}`} className="flex-1 rounded-lg bg-primary px-3 py-2 text-center text-xs font-semibold text-primary-foreground">Publish</a>}
                    {/* A failed import is retried on the video, not the clip. */}
                    {hostedStatus === "error" && video && (
                      <button onClick={() => host.mutate({ id: video.id, startTime: clip.startTime ?? undefined, endTime: clip.endTime ?? undefined })}
                        className="flex-1 flex items-center justify-center gap-1.5 py-2 rounded-lg text-xs font-semibold transition-all hover:opacity-80"
                        style={{ background: "rgba(229, 72, 77, 0.08)", color: "oklch(0.62 0.22 25)" }}>
                        Retry import
                      </button>
                    )}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </AppLayout>
  );
}
