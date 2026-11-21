/**
 * What each video style does to a render: caption overrides, picture filters
 * and split-screen geometry. Pure functions; the ffmpeg graph is assembled in
 * the renderer.
 *
 * Split-screen styles stack two 1080x960 panels. The speaker panel reuses the
 * normal crop pipeline at that height, so framing offsets made for the 9:16
 * frame are converted to keep the same point of the source centred.
 */
import { VIDEO_STYLES } from "../shared/video-styles.mjs";
import { montageCaptionStyle, punchIns } from "../shared/video-styles.mjs";

export const PANEL_W = 1080;
export const PANEL_H = 960;

const clamp = (v, lo = -1, hi = 1) => Math.min(hi, Math.max(lo, v));

export function splitKind(styleId) {
  return VIDEO_STYLES[styleId]?.split ?? null;
}

export { montageCaptionStyle, punchIns };

const zoomPan = (z, fps, anchorY) =>
  `zoompan=z='${z}':x='(iw-iw/zoom)/2':y='(ih-ih/zoom)*${anchorY}':d=1:s=${PANEL_W}x1920:fps=${fps}`;

/** ffmpeg filters applied to the finished 1080x1920 picture, before captions. */
export function montageFilters(styleId, { words, duration, fps }) {
  switch (styleId) {
    case "dynamic": {
      const ranges = punchIns(words, duration);
      if (!ranges.length) return [];
      const lit = ranges.map(([a, b]) => `between(it\\,${a.toFixed(2)}\\,${b.toFixed(2)})`).join("+");
      return [zoomPan(`1+0.16*(${lit})`, fps, 0.3)];
    }
    case "cinematic":
      return [
        "eq=contrast=1.1:brightness=-0.04:saturation=0.85",
        "colorbalance=rs=-0.05:bs=0.06:rh=0.05:bh=-0.05",
        "vignette=angle=PI/5",
        /* Zoom on a 2x canvas: zoompan rounds to whole pixels, which shows
         * as a shimmer on a slow move at native size. */
        "scale=2160:3840:flags=bicubic",
        zoomPan(`1+0.08*min(1\\,it/${Math.max(1, duration).toFixed(2)})`, fps, 0.35),
      ];
    case "podcast":
      return ["eq=contrast=1.04:saturation=1.05"];
    default:
      return [];
  }
}

/** Crop (zoom, offsets) that centres a face in a 1080x960 panel. */
function faceCrop(person, srcW, srcH, facePixels, maxZoom) {
  const cover = Math.max(PANEL_W / srcW, PANEL_H / srcH);
  const scaledW = srcW * cover, scaledH = srcH * cover;
  const zoom = clamp(facePixels / Math.max(1, person.w * scaledW), 1, maxZoom);
  const freeX = 1 - PANEL_W / (zoom * scaledW), freeY = 1 - PANEL_H / (zoom * scaledH);
  return {
    zoom: Math.round(zoom * 100) / 100,
    offsetX: freeX > 0.001 ? clamp((person.cx - 0.5) / (freeX / 2)) : 0,
    /* Aim a little below the face centre so the chin and shoulders show. */
    offsetY: freeY > 0.001 ? clamp((person.cy + 0.04 - 0.5) / (freeY / 2)) : 0,
  };
}

/** Crop that fills one half of the frame with one person of a two-person shot. */
export function facePanelCrop(person, srcW, srcH) {
  return faceCrop(person, srcW, srcH, 260, 2.2);
}

/** Largest crop of the given height that fits the panel and stays inside bounds. */
function framePanel(bounds, ratio, cx, cy, height = Infinity) {
  const h = Math.min(height, bounds.h, bounds.w / ratio);
  const w = h * ratio;
  return {
    x: clamp(cx - w / 2, bounds.x, bounds.x + bounds.w - w),
    y: clamp(cy - h / 2, bounds.y, bounds.y + bounds.h - h),
    w, h,
  };
}

function validRegion(region) {
  return region && region.w > 0.008 && region.h > 0.008 && region.x >= 0 && region.y >= 0
    && region.x + region.w <= 1.001 && region.y + region.h <= 1.001;
}

/** Stable faces near an edge are more likely to be a streamer's facecam. */
export function gamingSplitPlan(people, srcW, srcH, { minShare = 0.45, picture } = {}) {
  if (!(srcW > 0 && srcH > 0)) return null;
  const edge = p => Math.min(p.cx, 1 - p.cx, p.cy, 1 - p.cy);
  const face = people.filter(p => p.share >= minShare && p.w > 0 && p.w <= 0.24 && p.h > 0 && p.h <= 0.4 && edge(p) <= 0.27)
    .sort((a, b) => (b.share - edge(b)) - (a.share - edge(a)))[0];
  if (!face) return null;

  const ratio = (PANEL_W / PANEL_H) * srcH / srcW;
  const source = validRegion(picture) ? picture : { x: 0, y: 0, w: 1, h: 1 };
  const peopleInCamera = face.companion ? [face, face.companion] : [face];
  // Zoom around both heads and leave a little space for shoulders.
  const left = Math.min(...peopleInCamera.map(p => p.cx - 0.95 * p.w));
  const right = Math.max(...peopleInCamera.map(p => p.cx + 0.95 * p.w));
  const above = Math.min(...peopleInCamera.map(p => p.cy - 0.92 * p.h));
  const below = Math.max(...peopleInCamera.map(p => p.cy + 1.48 * p.h));
  const cx = (left + right) / 2, cy = (above + below) / 2;
  const height = Math.max((right - left) / ratio, below - above, 0.08);
  const box = validRegion(face.box) ? face.box : null;
  const inset = box && {
    x: Math.max(source.x, box.x), y: Math.max(source.y, box.y),
    w: Math.min(source.x + source.w, box.x + box.w) - Math.max(source.x, box.x),
    h: Math.min(source.y + source.h, box.y + box.h) - Math.max(source.y, box.y),
  };
  const tight = validRegion(inset) ? framePanel(inset, ratio, cx, cy, height) : null;
  const keepsHeads = tight && peopleInCamera.every(p =>
    tight.x <= p.cx - 0.62 * p.w && p.cx + 0.62 * p.w <= tight.x + tight.w
    && tight.y <= p.cy - 0.68 * p.h && p.cy + 0.58 * p.h <= tight.y + tight.h);
  const top = keepsHeads ? tight : framePanel(source, ratio, cx, cy, height);

  // Fill the gameplay panel near centre. Shift away from the camera if the
  // game can still be framed at nearly the same width and height.
  const gameX = source.x + source.w / 2, gameY = source.y + source.h / 2;
  const center = framePanel(source, ratio, gameX, gameY);
  const camera = validRegion(inset) ? inset : top;
  const strips = [
    { ...source, x: camera.x + camera.w, w: source.x + source.w - camera.x - camera.w },
    { ...source, w: camera.x - source.x },
    { ...source, y: camera.y + camera.h, h: source.y + source.h - camera.y - camera.h },
    { ...source, h: camera.y - source.y },
  ];
  const nearest = strips.filter(validRegion).map(strip => framePanel(strip, ratio, gameX, gameY))
    .filter(region => region.h >= center.h * 0.94)
    .sort((a, b) => a.h === b.h
      ? Math.hypot(a.x + a.w / 2 - gameX, a.y + a.h / 2 - gameY) - Math.hypot(b.x + b.w / 2 - gameX, b.y + b.h / 2 - gameY)
      : b.h - a.h)[0];
  return { top, bottom: nearest ?? center };
}

export function gamingPanelFilter(region, srcW, srcH) {
  const even = n => Math.floor(n / 2) * 2;
  // Round the origin inward so the crop does not include a row of the border.
  const x = Math.min(even(srcW - 2), Math.ceil((region.x * srcW - 1e-6) / 2) * 2);
  const y = Math.min(even(srcH - 2), Math.ceil((region.y * srcH - 1e-6) / 2) * 2);
  const w = Math.max(2, even(Math.min(region.w * srcW, srcW - x)));
  const h = Math.max(2, even(Math.min(region.h * srcH, srcH - y)));
  return `crop=${w}:${h}:${x}:${y},scale=${PANEL_W}:${PANEL_H}:force_original_aspect_ratio=increase:force_divisible_by=2:flags=lanczos,crop=${PANEL_W}:${PANEL_H},setsar=1,format=yuv420p`;
}

/**
 * Geometry for a split-screen render.
 * Returns `{ crop, segments, bottom }` for the top panel and what goes below:
 * `{ type: "background" }` or `{ type: "source", crop }`. Null means the
 * style cannot be built from what was found (not enough faces).
 */
export function planSplit({ kind, people = [], gaming, srcW, srcH, crop, segments }) {
  if (!(srcW > 0 && srcH > 0)) return null;
  if (kind === "background") {
    /* Keep the same source point centred in the wider panel. */
    const aspect = srcW / srcH;
    const keptTall = (9 / 16) / aspect, keptPanel = (PANEL_W / PANEL_H) / aspect;
    const factor = keptPanel < 0.999 && keptTall < 0.999 ? (1 - keptTall) / (1 - keptPanel) : 0;
    const shift = (c) => ({ ...c, offsetX: clamp((c.offsetX ?? 0) * factor) });
    return {
      crop: shift(crop),
      segments: Array.isArray(segments) ? segments.map((s) => ({ ...shift(s), ...(s.to ? { to: shift(s.to) } : {}) })) : segments,
      bottom: { type: "background" },
    };
  }
  if (kind === "reaction") {
    if (people.length < 1) return null;
    return { crop: { ...crop, ...faceCrop(people[0], srcW, srcH, 320, 3.5) }, segments: [], bottom: { type: "source", crop: { ...crop, zoom: 1, offsetX: 0, offsetY: 0 } } };
  }
  if (kind === "gaming" && gaming) {
    return { crop, segments: [], bottom: { type: "gameplay", region: gaming.bottom } };
  }
  return null;
}
