/* An hour: a long stream's best stretch rarely fits in 15 minutes. Longer
 * parts get a smaller copy for visual analysis through the download worker
 * (its uploads are capped at 28 MiB; see scripts/youtube-worker.mjs). */
export const MAX_ANALYSIS_RANGE_SECONDS = 60 * 60;
/* "Full video" has no length limit of its own. What a long video costs is
 * time: the server's allowance for an import grows with its length
 * (`importBudgetMs`). From this length on the page says so before it starts. */
export const LONG_VIDEO_SECONDS = 60 * 60;

export function parseAnalysisTime(value) {
  const parts = value.trim().split(":");
  if (parts.length > 3 || parts.some(part => !/^\d+$/.test(part))) return null;
  if (parts.slice(1).some(part => Number(part) >= 60)) return null;
  const seconds = parts.reduce((total, part) => total * 60 + Number(part), 0);
  return Number.isSafeInteger(seconds) ? seconds : null;
}

export function wordsWithinRange(words, { start, end }) {
  return words.flatMap(word => {
    const wordEnd = word.end ?? word.start + 0.3;
    if (word.start >= end || wordEnd <= start) return [];
    return [{ ...word, start: Math.max(word.start, start), end: Math.min(wordEnd, end) }];
  });
}
