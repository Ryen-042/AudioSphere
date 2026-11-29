/** App state and its reducer: library, clip list with history, selection. */
import {
  deleteClips,
  insertAt,
  moveClip,
  replaceSource,
  insertMany,
  mergeRun,
  runOf,
  splitAtTimes,
  splitRange,
  setFades,
  setGain,
  setWet,
  splitAt,
  trimClip,
  timelineDuration,
} from "./edit.ts";
import { canRedo, canUndo, commit, createHistory, redo, undo } from "./history.ts";
import type { History } from "./history.ts";
import type { TrimEdge } from "./edit.ts";
import { applyPlan, type Span } from "./silence.ts";
import type { Clip, ClipDto, IsolateResult, Range, Source } from "./types.ts";

export interface State {
  sources: Record<string, Source>;
  sourceOrder: string[];
  history: History<Clip[]>;
  selected: string[];
  /** A highlighted part of the timeline; edits turn it into selected clips. */
  range: Range | null;
  /** Copied clips (references into the files, no audio), ready to paste. */
  clipboard: Omit<Clip, "id">[];
  /** Timeline position in seconds. */
  playhead: number;
  nextClip: number;
}

export type Action =
  | { type: "sourcesAdded"; sources: Source[] }
  | { type: "removeSource"; id: string }
  | { type: "setGroup"; id: string; parent: string | null }
  | { type: "insert"; sourceId: string }
  | { type: "split" }
  | { type: "delete" }
  | { type: "move"; id: string; toIndex: number }
  | { type: "nudge"; delta: -1 | 1 }
  | { type: "rename"; id: string; name: string }
  | { type: "gain"; db: number }
  | { type: "fade"; edge: "in" | "out"; seconds: number }
  | { type: "fadeClip"; id: string; edge: "in" | "out"; seconds: number }
  | { type: "wet"; wet: number }
  | { type: "trim"; id: string; edge: TrimEdge; value: number }
  | { type: "select"; id: string; toggle: boolean }
  | { type: "clearSelection" }
  | { type: "materializeRange" }
  | { type: "splitAtTimes"; times: number[] }
  | { type: "copy" }
  | { type: "cut" }
  | { type: "paste" }
  | { type: "mergePieces" }
  | { type: "useCombined"; picked: Clip[]; source: Source }
  | { type: "setRange"; start: number; end: number }
  | { type: "useIsolatedParts"; targets: Pick<Clip, "id" | "source" | "start" | "end">[]; parts: IsolateResult[] }
  | { type: "trimSilence"; pieces: Record<string, Span[]> }
  | { type: "seek"; t: number }
  | { type: "undo" }
  | { type: "redo" }
  | { type: "useIsolated"; from: string; voice: Source; background: Source }
  | { type: "load"; sources: Source[]; clips: ClipDto[] };

export const initialState: State = {
  sources: {},
  sourceOrder: [],
  history: createHistory<Clip[]>([]),
  selected: [],
  range: null,
  clipboard: [],
  playhead: 0,
  nextClip: 1,
};

export const clipsOf = (state: State): Clip[] => state.history.present;
export const canUndoState = (state: State): boolean => canUndo(state.history);
export const canRedoState = (state: State): boolean => canRedo(state.history);

function addSources(state: State, added: readonly Source[]): State {
  const sources = { ...state.sources };
  const sourceOrder = [...state.sourceOrder];
  for (const source of added) {
    if (!(source.id in sources)) sourceOrder.push(source.id);
    sources[source.id] = source;
  }
  return { ...state, sources, sourceOrder };
}

/** Whether a clip is still the stretch of a file a task was started for (volume and mix may have changed since). */
export const sameClip = (clip: Clip, then: Pick<Clip, "id" | "source" | "start" | "end">): boolean =>
  clip.id === then.id && clip.source === then.source && clip.start === then.start && clip.end === then.end;

/** Whether the clips at `run` are still exactly the ones a task combined. */
export const intactRun = (clips: readonly Clip[], run: readonly number[], picked: readonly Clip[]): boolean =>
  run.length === picked.length &&
  run.every((index, k) => {
    const clip = clips[index]!;
    const then = picked[k]!;
    return sameClip(clip, then) && clip.gainDb === then.gainDb && clip.wet === then.wet;
  });

/** Why a library file cannot be removed (null if it can). */
export function removeBlocker(state: State, id: string): string | null {
  if (clipsOf(state).some((c) => c.source === id)) return "It is used on the timeline. Delete its clips first.";
  const derived = Object.values(state.sources).find((s) => s.origin === id);
  if (derived) return `"${derived.name}" was made from it. Remove that file first.`;
  return null;
}

/** Whether `id` may be put under `parent`: not under itself or one of its own members. */
export function canGroup(state: State, id: string, parent: string): boolean {
  if (!(parent in state.sources) || !(id in state.sources)) return false;
  for (let at: string | null | undefined = parent, hops = 0; at && hops < 1000; hops++) {
    if (at === id) return false;
    const source: Source | undefined = state.sources[at];
    at = source?.madeFrom ?? null;
  }
  return true;
}

const canRemoveSource = (state: State, id: string) => id in state.sources && removeBlocker(state, id) === null;

/** Keeps selection and playhead valid after the clip list changed. */
function settle(state: State, history: History<Clip[]>): State {
  const clips = history.present;
  const alive = new Set(clips.map((c) => c.id));
  return {
    ...state,
    history,
    selected: state.selected.filter((id) => alive.has(id)),
    range: null, // any edit invalidates a highlighted range
    playhead: Math.min(state.playhead, timelineDuration(clips)),
  };
}

function idMaker(state: State): { newId: () => string; used: () => number } {
  let next = state.nextClip;
  return { newId: () => `c${next++}`, used: () => next };
}

/**
 * Turns the highlighted range into real clips: the timeline is cut at its
 * edges and the clips inside become the selection. Everything that acts on
 * "the selection" therefore works on a range with no extra code.
 */
export function materializeRange(state: State): State {
  if (!state.range) return state;
  const ids = idMaker(state);
  const before = clipsOf(state);
  const { clips: next, inside } = splitRange(before, state.range.start, state.range.end, ids.newId);
  const history = next.length === before.length ? state.history : commit(state.history, next);
  return { ...settle(state, history), nextClip: ids.used(), selected: inside };
}

const ACTS_ON_SELECTION = new Set<Action["type"]>(["delete", "gain", "fade", "wet", "mergePieces"]);

/** The clips the clipboard commands work on: the highlighted range, else the selection (timeline order). */
export function targetClips(state: State): Clip[] {
  const clips = clipsOf(state);
  if (state.range) {
    let n = 0; // throwaway ids: the temporary cut is never stored
    const { clips: cut, inside } = splitRange(clips, state.range.start, state.range.end, () => `tmp${n++}`);
    return cut.filter((c) => inside.includes(c.id));
  }
  return clips.filter((c) => state.selected.includes(c.id));
}

export function reducer(state: State, action: Action): State {
  if (action.type === "cut") {
    // Copy what is selected, then delete it: one undo step.
    return reducer(reducer(state, { type: "copy" }), { type: "delete" });
  }
  if (state.range && ACTS_ON_SELECTION.has(action.type)) {
    // Cutting the range out and the edit itself are one undo step.
    const prepared = materializeRange(state);
    const next = step(prepared, action);
    if (next.history === prepared.history || prepared.history === state.history) return next;
    return { ...next, history: commit(state.history, clipsOf(next)) };
  }
  return step(state, action);
}

function step(state: State, action: Action): State {
  const clips = clipsOf(state);
  switch (action.type) {
    case "sourcesAdded":
      return addSources(state, action.sources);

    case "removeSource": {
      // only a file nothing uses: not on the timeline, not the original of another file
      if (!canRemoveSource(state, action.id)) return state;
      const { [action.id]: _removed, ...rest } = state.sources;
      // its group is gone: the files that were in it stand alone
      const sources = Object.fromEntries(
        Object.entries(rest).map(([id, s]) => [id, s.madeFrom === action.id ? { ...s, madeFrom: null } : s]),
      );
      const without = (list: readonly Clip[]) => list.filter((c) => c.source !== action.id);
      return {
        ...state,
        sources,
        sourceOrder: state.sourceOrder.filter((id) => id !== action.id),
        // undo and paste must never bring back clips of a file that is gone
        history: {
          ...state.history,
          past: state.history.past.map(without),
          future: state.history.future.map(without),
        },
        clipboard: state.clipboard.filter((c) => c.source !== action.id),
      };
    }

    case "setGroup": {
      const source = state.sources[action.id];
      if (!source || source.madeFrom === action.parent) return state;
      if (action.parent !== null && !canGroup(state, action.id, action.parent)) return state;
      return { ...state, sources: { ...state.sources, [action.id]: { ...source, madeFrom: action.parent } } };
    }

    case "insert": {
      const source = state.sources[action.sourceId];
      if (!source) return state;
      const ids = idMaker(state);
      const clip: Clip = {
        id: ids.newId(),
        source: source.id,
        start: 0,
        end: source.duration,
        gainDb: 0,
        wet: 1,
      };
      const { clips: next } = insertAt(clips, state.playhead, clip, ids.newId);
      return {
        ...settle(state, commit(state.history, next)),
        nextClip: ids.used(),
        selected: [clip.id],
        // Park the playhead after the new clip so repeated inserts append.
        playhead: nextPlayhead(next, clip.id),
      };
    }

    case "split": {
      const ids = idMaker(state);
      const result = splitAt(clips, state.playhead, ids.newId);
      if (!result) return state;
      return {
        ...settle(state, commit(state.history, result.clips)),
        nextClip: ids.used(),
        selected: [],
      };
    }

    case "delete": {
      if (state.selected.length === 0) return state;
      return settle(state, commit(state.history, deleteClips(clips, state.selected)));
    }

    case "move":
      return settle(state, commit(state.history, moveClip(clips, action.id, action.toIndex)));

    case "nudge": {
      const [id] = state.selected;
      if (state.selected.length !== 1 || id === undefined) return state;
      const from = clips.findIndex((c) => c.id === id);
      const to = from + action.delta;
      if (from < 0 || to < 0 || to >= clips.length) return state;
      return settle(state, commit(state.history, moveClip(clips, id, to)));
    }

    case "gain": {
      if (state.selected.length === 0) return state;
      return settle(state, commit(state.history, setGain(clips, state.selected, action.db)));
    }

    case "fade": {
      if (state.selected.length === 0) return state;
      const next = setFades(clips, state.selected, action.edge, action.seconds);
      return next === clips ? state : settle(state, commit(state.history, next));
    }

    case "fadeClip": {
      const next = setFades(clips, [action.id], action.edge, action.seconds);
      return next === clips ? state : settle(state, commit(state.history, next));
    }

    case "rename": {
      const target = clips.find((c) => c.id === action.id);
      const name = action.name.trim().slice(0, 80);
      if (!target || (target.name ?? "") === name) return state;
      return settle(state, commit(state.history, clips.map((c) => (c.id === action.id ? (name ? { ...c, name } : withoutName(c)) : c))));
    }

    case "wet": {
      // Only isolated voices have an original to blend with.
      const ids = state.selected.filter((id) => {
        const clip = clips.find((c) => c.id === id);
        return clip !== undefined && state.sources[clip.source]?.origin;
      });
      if (ids.length === 0) return state;
      return settle(state, commit(state.history, setWet(clips, ids, action.wet)));
    }

    case "trim": {
      const target = clips.find((c) => c.id === action.id);
      const source = target && state.sources[target.source];
      if (!target || !source) return state;
      const next = trimClip(clips, action.id, action.edge, action.value, source.duration);
      const moved = next.find((c) => c.id === action.id)!;
      if (moved.start === target.start && moved.end === target.end) return state;
      return settle(state, commit(state.history, next));
    }

    case "select": {
      const selected = action.toggle
        ? state.selected.includes(action.id)
          ? state.selected.filter((id) => id !== action.id)
          : [...state.selected, action.id]
        : [action.id];
      return { ...state, selected, range: null };
    }

    case "materializeRange":
      return materializeRange(state);

    case "clearSelection":
      return { ...state, selected: [], range: null };

    case "splitAtTimes": {
      const ids = idMaker(state);
      const { clips: next, made } = splitAtTimes(clips, action.times, ids.newId);
      if (made === 0) return state;
      return { ...settle(state, commit(state.history, next)), nextClip: ids.used(), selected: [] };
    }

    case "cut": // handled by reducer(): a copy followed by a delete
      return state;

    case "copy": {
      const target = targetClips(state);
      if (target.length === 0) return state;
      return { ...state, clipboard: target.map(({ id: _id, ...rest }) => rest) };
    }

    case "paste": {
      if (state.clipboard.length === 0) return state;
      const ids = idMaker(state);
      const items = state.clipboard.map((c) => ({ ...c, id: ids.newId() }));
      const next = insertMany(clips, state.playhead, items, ids.newId);
      const end = state.playhead + items.reduce((sum, c) => sum + (c.end - c.start), 0);
      return {
        ...settle(state, commit(state.history, next)),
        nextClip: ids.used(),
        selected: items.map((c) => c.id),
        playhead: end,
      };
    }

    case "mergePieces": {
      const run = runOf(clips, state.selected);
      const merged = run && run.length > 1 ? mergeRun(clips, run) : null;
      if (!merged) return state;
      const first = clips[run![0]!]!;
      return { ...settle(state, commit(state.history, merged)), selected: [first.id] };
    }

    case "useCombined": {
      const withSource = addSources(state, [action.source]);
      const run = runOf(clips, action.picked.map((c) => c.id));
      // only if those clips are still next to each other and unchanged; else it just joins the library
      if (!run || !intactRun(clips, run, action.picked)) return withSource;
      const first = clips[run[0]!]!;
      const combined: Clip = { id: first.id, source: action.source.id, start: 0, end: action.source.duration, gainDb: 0, wet: 1 };
      const next = [...clips.slice(0, run[0]!), combined, ...clips.slice(run[run.length - 1]! + 1)];
      return { ...settle(withSource, commit(withSource.history, next)), selected: [first.id] };
    }

    case "setRange": {
      const total = timelineDuration(clips);
      const start = Math.max(0, Math.min(action.start, action.end));
      const end = Math.min(total, Math.max(action.start, action.end));
      if (end - start < 0.01) return { ...state, range: null };
      return { ...state, selected: [], range: { start, end }, playhead: start };
    }

    case "trimSilence": {
      const ids = idMaker(state);
      const next = applyPlan(clips, action.pieces, ids.newId);
      return { ...settle(state, commit(state.history, next)), nextClip: ids.used(), selected: [] };
    }

    case "useIsolatedParts": {
      let next = state;
      for (const part of action.parts) next = addSources(next, [part.voice, part.background]);
      // a clip that was cut, moved or replaced while the job ran is left alone (its voice is in the library)
      const replaced = clips.map((clip) => {
        const part = action.parts[action.targets.findIndex((t) => sameClip(clip, t))];
        return part ? { ...clip, source: part.voice.id, start: 0, end: part.voice.duration } : clip;
      });
      return replaced.every((clip, i) => clip === clips[i]) ? next : settle(next, commit(next.history, replaced));
    }

    case "seek":
      return {
        ...state,
        playhead: Math.min(Math.max(action.t, 0), timelineDuration(clips)),
      };

    case "undo":
      return settle(state, undo(state.history));

    case "redo":
      return settle(state, redo(state.history));

    case "useIsolated": {
      const withSources = addSources(state, [action.voice, action.background]);
      const next = replaceSource(clips, action.from, action.voice.id);
      return settle(withSources, commit(withSources.history, next));
    }

    case "load": {
      let n = 1;
      const loaded: Clip[] = action.clips.map((c) => ({ ...c, wet: c.wet ?? 1, id: `c${n++}` }));
      return {
        ...addSources(initialState, action.sources),
        history: createHistory(loaded),
        nextClip: n,
      };
    }
  }
}

const withoutName = ({ name: _name, ...rest }: Clip): Clip => rest;

function nextPlayhead(clips: readonly Clip[], id: string): number {
  let at = 0;
  for (const clip of clips) {
    at += clip.end - clip.start;
    if (clip.id === id) return at;
  }
  return at;
}
