/**
 * Pure editing operations on the single-track clip list. The UI owns editing;
 * the engine only renders the resulting list. Times are seconds.
 */
import type { Clip } from "./types.ts";

/** Pieces shorter than this are never created by a split. */
export const MIN_PIECE = 0.001;
export const GAIN_MIN_DB = -60;
export const GAIN_MAX_DB = 24;

export type NewId = () => string;

export const clipDuration = (clip: Clip): number => clip.end - clip.start;

/** A clip's fades, shortened (the fade out first) so that together they fit its length. */
export function fitFades(clip: Clip): Clip {
  const length = clipDuration(clip);
  const fadeIn = Math.min(clip.fadeIn ?? 0, length);
  const fadeOut = Math.min(clip.fadeOut ?? 0, Math.max(length - fadeIn, 0));
  if (fadeIn === (clip.fadeIn ?? 0) && fadeOut === (clip.fadeOut ?? 0)) return clip;
  return { ...clip, fadeIn, fadeOut };
}

/**
 * Sets one fade of the given clips to `seconds` (kept between 0 and the clip's length). The other
 * fade gives way if the two would no longer fit. The same list comes back if nothing changed.
 */
export function setFades(clips: readonly Clip[], ids: readonly string[], edge: "in" | "out", seconds: number): Clip[] {
  const target = new Set(ids);
  let changed = false;
  const next = clips.map((clip) => {
    if (!target.has(clip.id)) return clip;
    const length = clipDuration(clip);
    const value = Math.round(Math.min(Math.max(seconds, 0), length) * 1000) / 1000;
    const other = Math.min((edge === "in" ? clip.fadeOut : clip.fadeIn) ?? 0, length - value);
    const updated: Clip = edge === "in" ? { ...clip, fadeIn: value, fadeOut: other } : { ...clip, fadeOut: value, fadeIn: other };
    if ((updated.fadeIn ?? 0) === (clip.fadeIn ?? 0) && (updated.fadeOut ?? 0) === (clip.fadeOut ?? 0)) return clip;
    changed = true;
    return updated;
  });
  return changed ? next : (clips as Clip[]);
}

/** Timeline start time of every clip. */
export function clipStarts(clips: readonly Clip[]): number[] {
  const starts: number[] = [];
  let at = 0;
  for (const clip of clips) {
    starts.push(at);
    at += clipDuration(clip);
  }
  return starts;
}

export function timelineDuration(clips: readonly Clip[]): number {
  return clips.reduce((sum, clip) => sum + clipDuration(clip), 0);
}

/**
 * Splits the clip under timeline time `t` into two. Returns null when `t` is
 * not strictly inside a clip (or would leave a sliver shorter than MIN_PIECE).
 */
export function splitAt(
  clips: readonly Clip[],
  t: number,
  newId: NewId,
): { clips: Clip[]; leftIndex: number } | null {
  const starts = clipStarts(clips);
  for (let i = 0; i < clips.length; i++) {
    const clip = clips[i]!;
    const offset = t - starts[i]!;
    if (offset > MIN_PIECE && clipDuration(clip) - offset > MIN_PIECE) {
      const cut = clip.start + offset;
      // the fade out stays with the right piece, the fade in with the left
      const left: Clip = fitFades({ ...clip, end: cut, ...(clip.fadeOut ? { fadeOut: 0 } : {}) });
      const right: Clip = fitFades({ ...clip, id: newId(), start: cut, ...(clip.fadeIn ? { fadeIn: 0 } : {}) });
      return {
        clips: [...clips.slice(0, i), left, right, ...clips.slice(i + 1)],
        leftIndex: i,
      };
    }
  }
  return null;
}

/** Index (0..n) of the clip boundary nearest to timeline time `t`. */
export function nearestBoundary(clips: readonly Clip[], t: number): number {
  const edges = [...clipStarts(clips), timelineDuration(clips)];
  let best = 0;
  for (let i = 1; i < edges.length; i++) {
    if (Math.abs(edges[i]! - t) < Math.abs(edges[best]! - t)) best = i;
  }
  return best;
}

/**
 * Inserts `clip` at timeline time `t`, splitting the clip underneath if `t`
 * falls inside it. Returns the new list and the inserted clip's index.
 */
export function insertAt(
  clips: readonly Clip[],
  t: number,
  clip: Clip,
  newId: NewId,
): { clips: Clip[]; index: number } {
  const base = splitAt(clips, t, newId)?.clips ?? [...clips];
  const index = nearestBoundary(base, t);
  return {
    clips: [...base.slice(0, index), clip, ...base.slice(index)],
    index,
  };
}

export function deleteClips(clips: readonly Clip[], ids: readonly string[]): Clip[] {
  const gone = new Set(ids);
  return clips.filter((clip) => !gone.has(clip.id));
}

/** Moves a clip so that it ends up at `toIndex` of the resulting list. */
export function moveClip(clips: readonly Clip[], id: string, toIndex: number): Clip[] {
  const from = clips.findIndex((clip) => clip.id === id);
  if (from < 0) return [...clips];
  const rest = clips.filter((_, i) => i !== from);
  const to = Math.min(Math.max(toIndex, 0), rest.length);
  return [...rest.slice(0, to), clips[from]!, ...rest.slice(to)];
}

export const clampGain = (db: number): number =>
  Math.min(Math.max(db, GAIN_MIN_DB), GAIN_MAX_DB);

export function setGain(clips: readonly Clip[], ids: readonly string[], db: number): Clip[] {
  const target = new Set(ids);
  const gainDb = clampGain(db);
  return clips.map((clip) => (target.has(clip.id) ? { ...clip, gainDb } : clip));
}

/**
 * Cuts the timeline at both edges of a range (timeline seconds) and returns
 * the clips that now lie inside it. Edges that already sit on a join (or
 * within a sliver of one) need no cut.
 */
export function splitRange(
  clips: readonly Clip[],
  start: number,
  end: number,
  newId: NewId,
): { clips: Clip[]; inside: string[] } {
  let list = [...clips];
  for (const t of [end, start]) list = splitAt(list, t, newId)?.clips ?? list;
  const starts = clipStarts(list);
  const slack = MIN_PIECE * 1.5;
  const inside = list
    .filter((clip, i) => starts[i]! >= start - slack && starts[i]! + clipDuration(clip) <= end + slack)
    .map((clip) => clip.id);
  return { clips: list, inside };
}

/** Clips that overlap a range (timeline seconds) by more than a sliver. */
export function clipsInRange(clips: readonly Clip[], range: { start: number; end: number }): Clip[] {
  const starts = clipStarts(clips);
  return clips.filter(
    (clip, i) => starts[i]! < range.end - MIN_PIECE && starts[i]! + clipDuration(clip) > range.start + MIN_PIECE,
  );
}

/** Splits at every given timeline time; times outside a clip, or on an existing join, are skipped. */
export function splitAtTimes(
  clips: readonly Clip[],
  times: readonly number[],
  newId: NewId,
): { clips: Clip[]; made: number } {
  let list = [...clips];
  let made = 0;
  for (const t of times) {
    const result = splitAt(list, t, newId);
    if (result) {
      list = result.clips;
      made++;
    }
  }
  return { clips: list, made };
}

/** Puts several clips, in order, at timeline time `t` (cutting the clip underneath if needed). */
export function insertMany(
  clips: readonly Clip[],
  t: number,
  items: readonly Clip[],
  newId: NewId,
): Clip[] {
  const base = splitAt(clips, t, newId)?.clips ?? [...clips];
  const index = nearestBoundary(base, t);
  return [...base.slice(0, index), ...items, ...base.slice(index)];
}

/** True when `second` carries on exactly where `first` stops, with the same settings. */
export function continues(first: Clip, second: Clip): boolean {
  return (
    first.source === second.source &&
    first.gainDb === second.gainDb &&
    first.wet === second.wet &&
    !first.fadeOut && // a fade at the seam makes it a real join
    !second.fadeIn &&
    Math.abs(first.end - second.start) < 1e-6
  );
}

/** Indexes of `ids` in the list if they form one unbroken run, else null. */
export function runOf(clips: readonly Clip[], ids: readonly string[]): number[] | null {
  const wanted = new Set(ids);
  const indexes = clips.flatMap((c, i) => (wanted.has(c.id) ? [i] : []));
  const unbroken = indexes.every((index, k) => k === 0 || index === indexes[k - 1]! + 1);
  return indexes.length > 0 && unbroken ? indexes : null;
}

/** Joins a run of clips that were one continuous stretch of a file back into one clip. */
export function mergeRun(clips: readonly Clip[], run: readonly number[]): Clip[] | null {
  const first = clips[run[0]!]!;
  const last = clips[run[run.length - 1]!]!;
  for (let k = 1; k < run.length; k++) {
    if (!continues(clips[run[k - 1]!]!, clips[run[k]!]!)) return null;
  }
  const fadeOut = last.fadeOut ?? 0;
  const merged: Clip = fitFades({ ...first, end: last.end, ...(fadeOut || first.fadeOut ? { fadeOut } : {}) });
  return [...clips.slice(0, run[0]!), merged, ...clips.slice(run[run.length - 1]! + 1)];
}

export type TrimEdge = "start" | "end";

/**
 * Moves one edge of a clip to source time `value`, kept inside the source and
 * at least MIN_PIECE long. Trimming is non-destructive: the audio beyond the
 * edge stays in the source, so the edge can be dragged back out.
 */
export function trimClip(
  clips: readonly Clip[],
  id: string,
  edge: TrimEdge,
  value: number,
  sourceDuration: number,
): Clip[] {
  return clips.map((clip) => {
    if (clip.id !== id) return clip;
    return fitFades(
      edge === "start"
        ? { ...clip, start: Math.min(Math.max(value, 0), clip.end - MIN_PIECE) }
        : { ...clip, end: Math.max(Math.min(value, sourceDuration), clip.start + MIN_PIECE) },
    );
  });
}

export const clampWet = (wet: number): number => Math.min(Math.max(wet, 0), 1);

export function setWet(clips: readonly Clip[], ids: readonly string[], wet: number): Clip[] {
  const target = new Set(ids);
  const value = clampWet(wet);
  return clips.map((clip) => (target.has(clip.id) ? { ...clip, wet: value } : clip));
}

/** Points every clip of source `from` at source `to` (same time ranges). */
export function replaceSource(clips: readonly Clip[], from: string, to: string): Clip[] {
  return clips.map((clip) => (clip.source === from ? { ...clip, source: to } : clip));
}
