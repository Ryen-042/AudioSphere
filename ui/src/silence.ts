/**
 * Finding silence from the waveform overview, and the plan to cut it out.
 *
 * The overview (a min and max per 10 ms of every file) is already in the UI, so
 * the proposal is instant and can follow a slider while it is dragged. Nothing is
 * decided here: the plan is shown on the waveform and played before it is applied.
 */
import { clipDuration, clipStarts, fitFades, type NewId } from "./edit.ts";
import type { Clip } from "./types.ts";
import { PEAK_RATE } from "./waveform.ts";

export interface SilenceParams {
  /** Quieter than this (dB, after the clip's volume) counts as silence. */
  thresholdDb: number;
  /** Seconds: a quiet stretch must last this long to be touched. */
  minSilence: number;
  /** Seconds of each cut stretch that stay (half before, half after); 0 removes it all. */
  keep: number;
}

export interface Span {
  start: number;
  end: number;
}

export interface TrimPlan {
  /** What is left of each affected clip (by clip id), in source seconds. */
  pieces: Record<string, Span[]>;
  /** What is removed, in timeline seconds of the timeline as it is now. */
  cuts: Span[];
  removed: number;
  total: number;
}

const MIN_CUT = 0.02; // a cut shorter than this is not worth making
const MIN_KEPT = 0.02; // nor is a leftover this short
const FLOOR_DB = -90;

const toDb = (amplitude: number): number => (amplitude > 0 ? Math.max(20 * Math.log10(amplitude), FLOOR_DB) : FLOOR_DB);

/** Peak level (0..1) of every 10 ms step touching source time [start, end). */
function levels(peaks: Float32Array, start: number, end: number): { first: number; amp: Float32Array } {
  const first = Math.max(0, Math.floor(start * PEAK_RATE + 1e-9));
  const last = Math.min(peaks.length >> 1, Math.ceil(end * PEAK_RATE - 1e-9));
  const amp = new Float32Array(Math.max(0, last - first));
  for (let i = 0; i < amp.length; i++) {
    amp[i] = Math.max(-peaks[2 * (first + i)]!, peaks[2 * (first + i) + 1]!);
  }
  return { first, amp };
}

/**
 * A threshold that suits these clips: a little above their noise floor (the quiet
 * tenth of the recording), and further up the louder the speech is.
 */
export function autoThresholdDb(clips: readonly Clip[], peaks: Readonly<Record<string, Float32Array | undefined>>): number {
  const all: number[] = [];
  for (const clip of clips) {
    const overview = peaks[clip.source];
    if (!overview) continue;
    for (const a of levels(overview, clip.start, clip.end).amp) all.push(toDb(a) + clip.gainDb);
  }
  if (all.length === 0) return -40;
  all.sort((x, y) => x - y);
  const at = (q: number) => all[Math.min(all.length - 1, Math.floor(q * all.length))]!;
  const floor = at(0.1);
  const speech = at(0.95);
  return Math.min(-20, Math.max(-65, Math.round(floor + Math.max(6, 0.2 * (speech - floor)))));
}

/** The stretches of a clip to remove, in source seconds. */
export function findCuts(clip: Clip, overview: Float32Array, p: SilenceParams): Span[] {
  const { first, amp } = levels(overview, clip.start, clip.end);
  const limit = 10 ** ((p.thresholdDb - clip.gainDb) / 20);
  const cuts: Span[] = [];
  let i = 0;
  while (i < amp.length) {
    if (amp[i]! >= limit) {
      i++;
      continue;
    }
    let j = i;
    while (j < amp.length && amp[j]! < limit) j++;
    const a = Math.max(clip.start, (first + i) / PEAK_RATE);
    const b = Math.min(clip.end, (first + j) / PEAK_RATE);
    i = j;
    if (b - a < p.minSilence) continue;
    const atStart = a <= clip.start + 1e-9;
    const atEnd = b >= clip.end - 1e-9;
    if (atStart && atEnd) continue; // quiet from end to end: leave it alone
    const from = atStart ? a : a + p.keep / 2; // the kept part sits next to the speech
    const to = atEnd ? b : b - p.keep / 2;
    if (to - from >= MIN_CUT) cuts.push({ start: from, end: to });
  }
  return cuts;
}

function keptPieces(clip: Clip, cuts: readonly Span[]): Span[] {
  const kept: Span[] = [];
  let at = clip.start;
  for (const cut of cuts) {
    if (cut.start - at >= MIN_KEPT) kept.push({ start: at, end: cut.start });
    at = cut.end;
  }
  if (clip.end - at >= MIN_KEPT) kept.push({ start: at, end: clip.end });
  return kept;
}

/** What trimming would do to the clips in `scope` (all clips if it is empty). */
export function planTrim(
  clips: readonly Clip[],
  scope: ReadonlySet<string>,
  peaks: Readonly<Record<string, Float32Array | undefined>>,
  p: SilenceParams,
): TrimPlan {
  const starts = clipStarts(clips);
  const pieces: Record<string, Span[]> = {};
  const cuts: Span[] = [];
  clips.forEach((clip, index) => {
    const overview = peaks[clip.source];
    if (!overview || !(scope.size === 0 || scope.has(clip.id))) return;
    const found = findCuts(clip, overview, p);
    if (found.length === 0) return;
    pieces[clip.id] = keptPieces(clip, found);
    for (const cut of found) {
      cuts.push({ start: starts[index]! + (cut.start - clip.start), end: starts[index]! + (cut.end - clip.start) });
    }
  });
  const removed = cuts.reduce((sum, c) => sum + (c.end - c.start), 0);
  return { pieces, cuts, removed, total: clips.reduce((sum, c) => sum + clipDuration(c), 0) };
}

/** The clip list with each affected clip replaced by what is left of it. */
export function applyPlan(clips: readonly Clip[], pieces: Readonly<Record<string, readonly Span[]>>, newId: NewId): Clip[] {
  return clips.flatMap((clip) => {
    const kept = pieces[clip.id];
    if (!kept) return [clip];
    // the clip's own fades stay at its first and last piece; the cuts between pieces are not fades
    return kept.map((span, k) =>
      fitFades({
        ...clip,
        id: newId(),
        start: span.start,
        end: span.end,
        ...(k > 0 && clip.fadeIn ? { fadeIn: 0 } : {}),
        ...(k < kept.length - 1 && clip.fadeOut ? { fadeOut: 0 } : {}),
      }),
    );
  });
}

/** A position on the timeline as it is now -> the same moment on the trimmed one. */
export function toResultTime(t: number, cuts: readonly Span[]): number {
  let removed = 0;
  for (const cut of cuts) {
    if (t >= cut.end) removed += cut.end - cut.start;
    else if (t > cut.start) return cut.start - removed;
    else break;
  }
  return t - removed;
}

/** A position on the trimmed timeline -> the same moment on the timeline as it is now. */
export function fromResultTime(r: number, cuts: readonly Span[]): number {
  let t = r;
  for (const cut of cuts) {
    if (t >= cut.start) t += cut.end - cut.start;
    else break;
  }
  return t;
}
