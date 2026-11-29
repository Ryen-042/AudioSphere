import { actionFor, bindings, changes, comboOf, problem, showCombo } from "./shortcuts.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  clipStarts,
  deleteClips,
  insertAt,
  insertMany,
  mergeRun,
  runOf,
  splitAtTimes,
  moveClip,
  nearestBoundary,
  replaceSource,
  setGain,
  setWet,
  splitAt,
  splitRange,
  timelineDuration,
  trimClip,
} from "./edit.ts";
import { parseTimestamps, estimateBytes, formatBytes, formatDuration, formatEta, formatOfName, formatTime, plainDuration, stepSpeed, tickInterval, tickLabel } from "./format.ts";
import { continues, fitFades, setFades } from "./edit.ts";
import { applyPlan } from "./silence.ts";
import { DEFAULT_EXPORT, edited, exportOptions, formatLufs, prefsFromSettings, settingsFromPrefs, withPreset } from "./exportSettings.ts";
import { LAYER_COLORS, defaultOffset, layerAxis, nextLayerColor } from "./waveform.ts";
import { canRedo, canUndo, commit, createHistory, MAX_UNDO, redo, undo } from "./history.ts";
import { canGroup, initialState, materializeRange, reducer, clipsOf, removeBlocker, targetClips } from "./state.ts";
import type { Action, State } from "./state.ts";
import type { Clip, Source } from "./types.ts";
import { peakRange } from "./waveform.ts";

const clip = (id: string, start: number, end: number, source = "s1", gainDb = 0): Clip => ({
  id,
  source,
  start,
  end,
  gainDb,
  wet: 1,
});
const ids = () => {
  let n = 100;
  return () => `n${n++}`;
};
const src = (id: string, duration: number): Source => ({
  id,
  name: `${id}.wav`,
  duration,
  sampleRate: 48000,
  channels: 1,
  origin: null,
  generated: false,
});
const run = (state: State, ...actions: Action[]) => actions.reduce(reducer, state);

test("split cuts the clip under the playhead and keeps total length", () => {
  const clips = [clip("a", 0, 10), clip("b", 0, 5, "s2")];
  const result = splitAt(clips, 4, ids())!;
  assert.deepEqual(
    result.clips.map((c) => [c.source, c.start, c.end]),
    [["s1", 0, 4], ["s1", 4, 10], ["s2", 0, 5]],
  );
  assert.equal(timelineDuration(result.clips), 15);
  assert.equal(result.clips[0]!.id, "a");
  assert.notEqual(result.clips[1]!.id, "a");
});

test("split is refused on boundaries, outside, and for slivers", () => {
  const clips = [clip("a", 0, 10), clip("b", 0, 5)];
  assert.equal(splitAt(clips, 0, ids()), null);
  assert.equal(splitAt(clips, 10, ids()), null); // exact boundary
  assert.equal(splitAt(clips, 15, ids()), null); // end
  assert.equal(splitAt(clips, 99, ids()), null);
  assert.equal(splitAt(clips, 0.0005, ids()), null);
  assert.equal(splitAt(clips, 9.9995, ids()), null);
});

test("split keeps gain and offsets into the source", () => {
  const clips = [clip("a", 2, 8, "s1", -6)];
  const [left, right] = splitAt(clips, 1, ids())!.clips;
  assert.deepEqual([left!.start, left!.end, left!.gainDb], [2, 3, -6]);
  assert.deepEqual([right!.start, right!.end, right!.gainDb], [3, 8, -6]);
});

test("insert splits the clip underneath and places the new clip between", () => {
  const clips = [clip("a", 0, 10)];
  const { clips: next, index } = insertAt(clips, 4, clip("x", 0, 2, "s2"), ids());
  assert.equal(index, 1);
  assert.deepEqual(
    next.map((c) => [c.source, c.start, c.end]),
    [["s1", 0, 4], ["s2", 0, 2], ["s1", 4, 10]],
  );
});

test("insert at a boundary, at the start and at the end does not split", () => {
  const clips = [clip("a", 0, 10), clip("b", 0, 5)];
  assert.deepEqual(insertAt(clips, 10, clip("x", 0, 1), ids()).clips.map((c) => c.id), ["a", "x", "b"]);
  assert.deepEqual(insertAt(clips, 0, clip("x", 0, 1), ids()).clips.map((c) => c.id), ["x", "a", "b"]);
  assert.deepEqual(insertAt(clips, 15, clip("x", 0, 1), ids()).clips.map((c) => c.id), ["a", "b", "x"]);
  assert.deepEqual(insertAt([], 0, clip("x", 0, 1), ids()).clips.map((c) => c.id), ["x"]);
});

test("nearest boundary snaps a sliver-away time to the edge", () => {
  const clips = [clip("a", 0, 10), clip("b", 0, 5)];
  assert.equal(nearestBoundary(clips, 10.0004), 1);
  assert.equal(nearestBoundary(clips, 12), 1);
  assert.equal(nearestBoundary(clips, 13), 2);
});

test("delete removes clips and closes the gap", () => {
  const clips = [clip("a", 0, 4), clip("b", 0, 3), clip("c", 0, 2)];
  const next = deleteClips(clips, ["b"]);
  assert.deepEqual(next.map((c) => c.id), ["a", "c"]);
  assert.deepEqual(clipStarts(next), [0, 4]);
  assert.deepEqual(deleteClips(clips, ["a", "c"]).map((c) => c.id), ["b"]);
  assert.deepEqual(deleteClips(clips, []).map((c) => c.id), ["a", "b", "c"]);
});

test("move places a clip at the target index of the resulting list", () => {
  const clips = [clip("a", 0, 1), clip("b", 0, 1), clip("c", 0, 1), clip("d", 0, 1)];
  const order = (cs: Clip[]) => cs.map((c) => c.id).join("");
  assert.equal(order(moveClip(clips, "a", 2)), "bcad");
  assert.equal(order(moveClip(clips, "d", 0)), "dabc");
  assert.equal(order(moveClip(clips, "b", 3)), "acdb");
  assert.equal(order(moveClip(clips, "b", 99)), "acdb");
  assert.equal(order(moveClip(clips, "b", -5)), "bacd");
  assert.equal(order(moveClip(clips, "zzz", 1)), "abcd");
});

test("gain is clamped to the engine's range and only touches the targets", () => {
  const clips = [clip("a", 0, 1), clip("b", 0, 1)];
  assert.deepEqual(setGain(clips, ["a"], -3).map((c) => c.gainDb), [-3, 0]);
  assert.equal(setGain(clips, ["a"], 99)[0]!.gainDb, 24);
  assert.equal(setGain(clips, ["a"], -999)[0]!.gainDb, -60);
});

test("replaceSource swaps only matching clips and keeps ranges", () => {
  const clips = [clip("a", 1, 2, "s1"), clip("b", 0, 3, "s2")];
  assert.deepEqual(
    replaceSource(clips, "s1", "s9").map((c) => [c.source, c.start, c.end]),
    [["s9", 1, 2], ["s2", 0, 3]],
  );
});

test("history: commit, undo, redo, and new edits drop the redo branch", () => {
  let h = createHistory(1);
  assert.equal(commit(h, 1), h); // same value: no entry
  h = commit(commit(h, 2), 3);
  assert.deepEqual([h.present, canUndo(h), canRedo(h)], [3, true, false]);
  h = undo(undo(h));
  assert.deepEqual([h.present, canUndo(h), canRedo(h)], [1, false, true]);
  assert.equal(undo(h), h);
  h = redo(h);
  assert.equal(h.present, 2);
  h = commit(h, 9);
  assert.equal(canRedo(h), false);
  assert.equal(redo(h), h);
});

test("history is capped", () => {
  let h = createHistory(0);
  for (let i = 1; i <= MAX_UNDO + 50; i++) h = commit(h, i);
  assert.equal(h.past.length, MAX_UNDO);
});

test("reducer: insert, split, select, delete, undo end to end", () => {
  let s = run(initialState, { type: "sourcesAdded", sources: [src("s1", 10), src("s2", 4)] });
  s = run(s, { type: "insert", sourceId: "s1" });
  assert.equal(clipsOf(s).length, 1);
  assert.equal(s.playhead, 10); // parked after the new clip

  s = run(s, { type: "insert", sourceId: "s2" }); // appends
  assert.deepEqual(clipsOf(s).map((c) => c.source), ["s1", "s2"]);
  assert.equal(s.playhead, 14);

  s = run(s, { type: "seek", t: 3 }, { type: "split" }, { type: "seek", t: 6 }, { type: "split" });
  assert.deepEqual(clipsOf(s).map((c) => [c.start, c.end]), [[0, 3], [3, 6], [6, 10], [0, 4]]);

  const middle = clipsOf(s)[1]!.id;
  s = run(s, { type: "select", id: middle, toggle: false }, { type: "delete" });
  assert.equal(timelineDuration(clipsOf(s)), 11);
  assert.deepEqual(s.selected, []);

  s = run(s, { type: "undo" });
  assert.equal(timelineDuration(clipsOf(s)), 14);
  s = run(s, { type: "redo" });
  assert.equal(timelineDuration(clipsOf(s)), 11);
});

test("reducer: clip ids stay unique across splits and undo", () => {
  let s = run(initialState, { type: "sourcesAdded", sources: [src("s1", 10)] }, { type: "insert", sourceId: "s1" });
  s = run(s, { type: "seek", t: 5 }, { type: "split" }, { type: "undo" }, { type: "split" });
  const all = clipsOf(s).map((c) => c.id);
  assert.equal(new Set(all).size, all.length);
});

test("reducer: nudge reorders the single selected clip within bounds", () => {
  let s = run(initialState, { type: "sourcesAdded", sources: [src("s1", 1), src("s2", 1), src("s3", 1)] });
  s = run(s, { type: "insert", sourceId: "s1" }, { type: "insert", sourceId: "s2" }, { type: "insert", sourceId: "s3" });
  const last = clipsOf(s)[2]!.id;
  s = run(s, { type: "select", id: last, toggle: false }, { type: "nudge", delta: -1 });
  assert.deepEqual(clipsOf(s).map((c) => c.source), ["s1", "s3", "s2"]);
  s = run(s, { type: "nudge", delta: -1 }, { type: "nudge", delta: -1 });
  assert.deepEqual(clipsOf(s).map((c) => c.source), ["s3", "s1", "s2"]); // stops at the edge
});

test("reducer: selection toggle and playhead clamping after delete", () => {
  let s = run(initialState, { type: "sourcesAdded", sources: [src("s1", 10)] }, { type: "insert", sourceId: "s1" });
  const id = clipsOf(s)[0]!.id;
  assert.deepEqual(s.selected, [id]); // a freshly inserted clip is selected
  s = run(s, { type: "clearSelection" }, { type: "select", id, toggle: true });
  assert.deepEqual(s.selected, [id]);
  s = run(s, { type: "select", id, toggle: true });
  assert.deepEqual(s.selected, []);
  s = run(s, { type: "select", id, toggle: false }, { type: "delete" });
  assert.equal(s.playhead, 0);
  assert.equal(run(s, { type: "seek", t: 5 }).playhead, 0);
});

test("reducer: useIsolated swaps the source as one undoable step", () => {
  let s = run(initialState, { type: "sourcesAdded", sources: [src("s1", 10)] }, { type: "insert", sourceId: "s1" });
  s = run(s, { type: "useIsolated", from: "s1", voice: src("s2", 10), background: src("s3", 10) });
  assert.deepEqual(clipsOf(s).map((c) => c.source), ["s2"]);
  assert.deepEqual(s.sourceOrder, ["s1", "s2", "s3"]);
  s = run(s, { type: "undo" });
  assert.deepEqual(clipsOf(s).map((c) => c.source), ["s1"]);
  assert.ok("s2" in s.sources); // the files stay available in the library
});

test("voice mix: setWet clamps, and the reducer only mixes isolated voices", () => {
  const clips = [clip("a", 0, 1), clip("b", 0, 1)];
  assert.deepEqual(setWet(clips, ["a"], 0.4).map((c) => c.wet), [0.4, 1]);
  assert.equal(setWet(clips, ["a"], 7)[0]!.wet, 1);
  assert.equal(setWet(clips, ["a"], -1)[0]!.wet, 0);

  let s = run(initialState, { type: "sourcesAdded", sources: [src("s1", 10)] }, { type: "insert", sourceId: "s1" });
  const before = s;
  assert.equal(run(s, { type: "wet", wet: 0.5 }), before); // not a voice: nothing to blend with
  s = run(s, { type: "useIsolated", from: "s1", voice: { ...src("s2", 10), origin: "s1" }, background: src("s3", 10) });
  s = run(s, { type: "select", id: clipsOf(s)[0]!.id, toggle: false }, { type: "wet", wet: 0.5 });
  assert.equal(clipsOf(s)[0]!.wet, 0.5);
  s = run(s, { type: "undo" });
  assert.equal(clipsOf(s)[0]!.wet, 1);
});

test("trimClip keeps edges inside the source and the clip non-empty", () => {
  const clips = [clip("a", 2, 5), clip("b", 0, 1)];
  assert.deepEqual(trimClip(clips, "a", "start", 3, 10).map((c) => [c.start, c.end]), [[3, 5], [0, 1]]);
  assert.equal(trimClip(clips, "a", "start", -4, 10)[0]!.start, 0); // out to the file start
  assert.equal(trimClip(clips, "a", "start", 9, 10)[0]!.start, 5 - 0.001); // never past the other edge
  assert.equal(trimClip(clips, "a", "end", 99, 10)[0]!.end, 10); // out to the file end
  assert.equal(trimClip(clips, "a", "end", 0, 10)[0]!.end, 2 + 0.001);
  assert.equal(trimClip(clips, "zzz", "end", 4, 10)[0], clips[0]); // unknown id changes nothing
});

test("reducer: trim is one undoable step, clamps to the source, and ignores no-ops", () => {
  let s = run(initialState, { type: "sourcesAdded", sources: [src("s1", 10)] }, { type: "insert", sourceId: "s1" });
  const id = clipsOf(s)[0]!.id;
  s = run(s, { type: "trim", id, edge: "start", value: 2 }, { type: "trim", id, edge: "end", value: 99 });
  assert.deepEqual([clipsOf(s)[0]!.start, clipsOf(s)[0]!.end], [2, 10]);
  const before = s;
  assert.equal(run(s, { type: "trim", id, edge: "end", value: 10 }), before); // nothing moved: no history entry
  assert.equal(run(s, { type: "trim", id: "nope", edge: "end", value: 3 }), before);
  s = run(s, { type: "trim", id, edge: "end", value: 6 }, { type: "undo" });
  assert.equal(clipsOf(s)[0]!.end, 10);
  // trimming out then in again restores the audio: nothing was destroyed
  s = run(s, { type: "trim", id, edge: "start", value: 0 });
  assert.equal(clipsOf(s)[0]!.start, 0);
});

test("splitRange cuts at both edges and reports the clips inside", () => {
  const clips = [clip("a", 0, 10)];
  const made = splitRange(clips, 2, 5, ids());
  assert.deepEqual(made.clips.map((c) => [c.start, c.end]), [[0, 2], [2, 5], [5, 10]]);
  assert.deepEqual(made.inside, [made.clips[1]!.id]);
  // edges that already sit on joins need no cut
  const again = splitRange(made.clips, 2, 5, ids());
  assert.equal(again.clips.length, 3);
  assert.deepEqual(again.inside, made.inside);
  // a range spanning several clips selects all it covers
  const many = splitRange([clip("a", 0, 4), clip("b", 0, 4, "s2")], 3, 6, ids());
  assert.equal(many.inside.length, 2);
  assert.deepEqual(many.clips.map((c) => c.source), ["s1", "s1", "s2", "s2"]);
});

test("range: dragging selects, edits cut it out as one undo step", () => {
  let s = run(initialState, { type: "sourcesAdded", sources: [src("s1", 10)] }, { type: "insert", sourceId: "s1" });
  s = run(s, { type: "setRange", start: 6, end: 2 }); // order does not matter
  assert.deepEqual(s.range, { start: 2, end: 6 });
  assert.equal(clipsOf(s).length, 1); // nothing is cut yet
  assert.equal(s.playhead, 2);
  assert.equal(run(s, { type: "setRange", start: 3, end: 3.001 }).range, null); // too small
  assert.deepEqual(run(s, { type: "setRange", start: -5, end: 99 }).range, { start: 0, end: 10 });

  const deleted = run(s, { type: "delete" });
  assert.deepEqual(clipsOf(deleted).map((c) => [c.start, c.end]), [[0, 2], [6, 10]]);
  assert.equal(deleted.range, null);
  const undone = run(deleted, { type: "undo" }); // ONE step puts it all back, uncut
  assert.deepEqual(clipsOf(undone).map((c) => [c.start, c.end]), [[0, 10]]);

  const louder = run(s, { type: "gain", db: 6 });
  assert.deepEqual(clipsOf(louder).map((c) => c.gainDb), [0, 6, 0]);
  assert.deepEqual(clipsOf(run(louder, { type: "undo" })).map((c) => c.gainDb), [0]);

  const ready = materializeRange(s);
  assert.equal(ready.selected.length, 1);
  assert.equal(clipsOf(ready).length, 3);
  assert.equal(ready.range, null);
  // selecting a clip, or editing the timeline, drops a highlighted range
  assert.equal(run(s, { type: "select", id: clipsOf(s)[0]!.id, toggle: false }).range, null);
  assert.equal(run(s, { type: "clearSelection" }).range, null);
  assert.equal(run(s, { type: "seek", t: 1 }).range !== null, true); // moving the playhead keeps it
});

test("reducer: isolated parts replace exactly the clips they were made from", () => {
  let s = run(initialState, { type: "sourcesAdded", sources: [src("s1", 10)] }, { type: "insert", sourceId: "s1" });
  s = run(s, { type: "setRange", start: 2, end: 6 });
  const ready = materializeRange(s);
  const target = clipsOf(ready).filter((c) => ready.selected.includes(c.id));
  const part = { voice: { ...src("s2", 4), origin: "s1" }, background: src("s3", 4) };
  s = run(ready, { type: "gain", db: -3 }, { type: "useIsolatedParts", targets: target, parts: [part] });
  assert.deepEqual(clipsOf(s).map((c) => [c.source, c.start, c.end]), [["s1", 0, 2], ["s2", 0, 4], ["s1", 6, 10]]);
  assert.equal(clipsOf(s)[1]!.gainDb, -3); // settings carry over
  assert.deepEqual(s.sourceOrder, ["s1", "s2", "s3"]);
  // if the clip was removed while the job ran, nothing else is touched
  const gone = run(ready, { type: "delete" }, { type: "useIsolatedParts", targets: target, parts: [part] });
  assert.deepEqual(clipsOf(gone).map((c) => c.source), ["s1", "s1"]);
  // a clip that was trimmed (or cut) while the job ran is not replaced, and nothing is added to the undo history
  const trimmed = run(ready, { type: "trim", id: target[0]!.id, edge: "end", value: 5 });
  const after = run(trimmed, { type: "useIsolatedParts", targets: target, parts: [part] });
  assert.deepEqual(clipsOf(after).map((c) => c.source), ["s1", "s1", "s1"]);
  assert.equal(after.history, trimmed.history);
  assert.deepEqual(after.sourceOrder, ["s1", "s2", "s3"]); // the results are in the library all the same
});

test("parseTimestamps reads seconds and clock times, and reports bad entries", () => {
  assert.deepEqual(parseTimestamps("90.5, 1:30  0:00:05\n2:00;1:30").times, [5, 90, 90.5, 120]);
  assert.deepEqual(parseTimestamps("").times, []);
  const bad = parseTimestamps("12 abc -3 1:2:3:4 1.5:20 7");
  assert.deepEqual(bad.times, [7, 12]);
  assert.equal(bad.errors.length, 4);
  assert.equal(parseTimestamps("0:01:01.250").times[0], 61.25);
});

test("splitAtTimes cuts at every valid time and skips the rest", () => {
  const made = splitAtTimes([clip("a", 0, 10)], [2, 2.0004, 5, 99], ids());
  assert.equal(made.made, 2); // 2.0004 is a sliver away from an existing join; 99 is past the end
  assert.deepEqual(made.clips.map((c) => [c.start, c.end]), [[0, 2], [2, 5], [5, 10]]);
  const reducerState = run(
    run(initialState, { type: "sourcesAdded", sources: [src("s1", 10)] }, { type: "insert", sourceId: "s1" }),
    { type: "splitAtTimes", times: [1, 4, 7] },
  );
  assert.equal(clipsOf(reducerState).length, 4);
  assert.equal(canUndo(reducerState.history), true);
  assert.equal(clipsOf(run(reducerState, { type: "undo" })).length, 1); // one undo step for all points
  assert.equal(run(reducerState, { type: "splitAtTimes", times: [50] }), reducerState); // nothing to do
});

test("copy, cut and paste work on clips and on a highlighted range", () => {
  let s = run(initialState, { type: "sourcesAdded", sources: [src("s1", 10)] }, { type: "insert", sourceId: "s1" });
  s = run(s, { type: "setRange", start: 2, end: 5 }, { type: "copy" });
  assert.deepEqual(s.clipboard.map((c) => [c.start, c.end]), [[2, 5]]);
  assert.equal(clipsOf(s).length, 1); // copying changes nothing
  assert.deepEqual(s.range, { start: 2, end: 5 });

  let p = run(s, { type: "seek", t: 8 }, { type: "paste" });
  assert.deepEqual(clipsOf(p).map((c) => [c.start, c.end]), [[0, 8], [2, 5], [8, 10]]);
  assert.deepEqual(p.selected, [clipsOf(p)[1]!.id]);
  assert.equal(p.playhead, 11);
  assert.equal(new Set(clipsOf(p).map((c) => c.id)).size, 3);
  assert.equal(clipsOf(run(p, { type: "undo" })).length, 1);
  p = run(p, { type: "paste" }); // pastes again, wherever the playhead now is
  assert.equal(clipsOf(p).length >= 4, true);

  const cut = run(s, { type: "cut" });
  assert.deepEqual(clipsOf(cut).map((c) => [c.start, c.end]), [[0, 2], [5, 10]]);
  assert.equal(cut.clipboard.length, 1);
  assert.equal(clipsOf(run(cut, { type: "undo" })).length, 1); // cut is one undo step
  assert.equal(run(initialState, { type: "paste" }), initialState); // empty clipboard
  assert.deepEqual(targetClips(initialState), []);
});

test("insertMany keeps order and splits the clip it lands in", () => {
  const list = insertMany([clip("a", 0, 10)], 4, [clip("x", 0, 1, "s2"), clip("y", 0, 2, "s2")], ids());
  assert.deepEqual(list.map((c) => [c.source, c.start, c.end]), [["s1", 0, 4], ["s2", 0, 1], ["s2", 0, 2], ["s1", 4, 10]]);
});

test("combine: pieces of one stretch merge back; other runs need a bounce", () => {
  const pieces = [clip("a", 0, 3), clip("b", 3, 6), clip("c", 6, 10), clip("d", 0, 4, "s2")];
  assert.deepEqual(runOf(pieces, ["a", "b", "c"]), [0, 1, 2]);
  assert.equal(runOf(pieces, ["a", "c"]), null); // not next to each other
  assert.equal(runOf(pieces, []), null);
  assert.deepEqual(mergeRun(pieces, [0, 1, 2])!.map((c) => [c.source, c.start, c.end]), [["s1", 0, 10], ["s2", 0, 4]]);
  assert.equal(mergeRun(pieces, [2, 3]), null); // different files
  assert.equal(mergeRun([clip("a", 0, 3), { ...clip("b", 3, 6), gainDb: -3 }], [0, 1]), null); // different settings

  let s = run(initialState, { type: "sourcesAdded", sources: [src("s1", 10)] }, { type: "insert", sourceId: "s1" });
  s = run(s, { type: "splitAtTimes", times: [3, 6] }, { type: "setRange", start: 0, end: 6 }, { type: "mergePieces" });
  assert.deepEqual(clipsOf(s).map((c) => [c.start, c.end]), [[0, 6], [6, 10]]);
  const combined = { ...src("s9", 6), generated: true };
  let t = run(initialState, { type: "sourcesAdded", sources: [src("s1", 10), src("s2", 5)] }, { type: "insert", sourceId: "s1" }, { type: "insert", sourceId: "s2" });
  const both = clipsOf(t);
  t = run(t, { type: "useCombined", picked: both, source: combined });
  assert.deepEqual(clipsOf(t).map((c) => [c.source, c.start, c.end]), [["s9", 0, 6]]);
  assert.equal(clipsOf(run(t, { type: "undo" })).length, 2);
  assert.equal(clipsOf(run(t, { type: "useCombined", picked: both, source: combined })).length, 1); // stale clips: untouched
  const changed = run(run(initialState, { type: "sourcesAdded", sources: [src("s1", 10), src("s2", 5)] }, { type: "insert", sourceId: "s1" }, { type: "insert", sourceId: "s2" }), { type: "trim", id: both[0]!.id, edge: "end", value: 4 });
  assert.equal(clipsOf(run(changed, { type: "useCombined", picked: both, source: combined })).length, 2); // trimmed meanwhile: kept
});

test("reducer: load replaces everything and restarts ids past the loaded clips", () => {
  let s = run(initialState, { type: "sourcesAdded", sources: [src("s1", 10)] }, { type: "insert", sourceId: "s1" });
  s = run(s, {
    type: "load",
    sources: [src("s7", 5)],
    clips: [{ source: "s7", start: 0, end: 2, gainDb: -3, wet: 1 }, { source: "s7", start: 3, end: 5, gainDb: 0, wet: 0.25 }],
  });
  assert.deepEqual(Object.keys(s.sources), ["s7"]);
  assert.equal(clipsOf(s).length, 2);
  assert.equal(canUndo(s.history), false);
  assert.deepEqual(clipsOf(s).map((c) => c.wet), [1, 0.25]);
  s = run(s, { type: "seek", t: 1 }, { type: "split" });
  const all = clipsOf(s).map((c) => c.id);
  assert.equal(new Set(all).size, all.length);
});

test("peakRange aggregates buckets and tolerates ranges outside the data", () => {
  // 3 buckets; values exactly representable in float32
  const peaks = Float32Array.from([-0.125, 0.25, -0.5, 0.125, -0.25, 0.75]);
  assert.deepEqual(peakRange(peaks, 0, 0.03), [-0.5, 0.75]);
  assert.deepEqual(peakRange(peaks, 0.01, 0.02), [-0.5, 0.125]);
  assert.deepEqual(peakRange(peaks, 5, 6), [0, 0]); // past the end
  assert.deepEqual(peakRange(peaks, 0.0201, 0.0201), [-0.25, 0.75]); // zero-width range still reads one bucket
});

test("export size estimate and the natural format of an import", () => {
  // the reported case: 45 s of stereo 44.1 kHz as WAV is ~7.9 MB, as MP3 about 1 MB
  assert.equal(formatBytes(estimateBytes("wav", 45, 44100, 2)), "7.9 MB");
  assert.equal(formatBytes(estimateBytes("mp3", 45, 44100, 2)), "1.1 MB");
  assert.equal(formatBytes(500), "1 KB");
  assert.equal(formatOfName("interview.MP3"), "mp3");
  assert.equal(formatOfName("talk.wav (voice)"), "wav");
  assert.equal(formatOfName("clip.aac"), "m4a");
  assert.equal(formatOfName("movie.mkv"), null);
  assert.equal(formatOfName("no extension"), null);
});

test("formatting", () => {
  assert.equal(formatTime(0), "0:00.000");
  assert.equal(formatTime(65.5), "1:05.500");
  assert.equal(formatTime(3725.007), "1:02:05.007");
  assert.equal(formatTime(0.9996), "0:01.000"); // rounding carries into seconds
  assert.equal(formatTime(59.9999), "1:00.000");
  assert.equal(formatDuration(65.4), "1:05");
  assert.equal(formatEta(null), "estimating…");
  assert.equal(formatEta(4), "a few seconds left");
  assert.equal(formatEta(600), "about 10 min left");
  assert.equal(tickLabel(65, 5), "1:05");
  assert.equal(tickLabel(1.5, 0.5), "0:01.5");
  assert.equal(tickLabel(61.25, 0.05), "1:01.25");
  assert.equal(tickLabel(0.3, 0.1), "0:00.3");
  assert.equal(tickLabel(1.99999, 0.01), "0:02.00"); // rounding carries into seconds
  assert.ok(tickInterval(100) * 100 >= 90);
  assert.ok(tickInterval(1) >= 60);
});

test("plainDuration says time in words", () => {
  assert.equal(plainDuration(0.2), "1 second");
  assert.equal(plainDuration(29.6), "30 seconds");
  assert.equal(plainDuration(90), "1 min 30 s");
  assert.equal(plainDuration(120), "2 min");
  assert.equal(plainDuration(750), "13 min");
  assert.equal(plainDuration(3600), "1 h");
  assert.equal(plainDuration(3900), "1 h 5 min");
});

test("stepSpeed moves through the speeds and stops at the ends", () => {
  assert.equal(stepSpeed(1, 1), 1.25);
  assert.equal(stepSpeed(1, -1), 0.75);
  assert.equal(stepSpeed(2, 1), 2.5);
  assert.equal(stepSpeed(3, 1), 3);
  assert.equal(stepSpeed(0.5, -1), 0.5);
  assert.equal(stepSpeed(1.1, 1), 1.25); // from a value between steps
  assert.equal(stepSpeed(1.1, -1), 1);
});

test("a new waveform layer takes the first colour not in use", () => {
  assert.equal(nextLayerColor([]), 0);
  assert.equal(nextLayerColor([0, 1]), 2);
  assert.equal(nextLayerColor([1, 2]), 0); // a colour freed by hiding a layer is reused
  assert.equal(new Set(LAYER_COLORS).size, LAYER_COLORS.length);
});

test("layers share an axis as long as the latest-ending one; a part sits where it was cut from", () => {
  assert.equal(layerAxis([{ duration: 10, offset: 0 }, { duration: 4, offset: 8 }]), 12);
  assert.equal(layerAxis([]), 0.01);
  const part = { origin: "s1", originOffset: 2.5 };
  assert.equal(defaultOffset(part, ["s1", "s2"]), 2.5);
  assert.equal(defaultOffset(part, ["s2"]), 0); // its original is not shown
  assert.equal(defaultOffset({ origin: null }, ["s1"]), 0);
  assert.equal(defaultOffset({ origin: "s1" }, ["s1"]), 0); // a whole-file isolation starts with its original
});

test("removing a library file needs it unused, and undo never brings its clips back", () => {
  let s = run(
    initialState,
    { type: "sourcesAdded", sources: [src("s1", 4), src("s2", 4), { ...src("s3", 4), origin: "s2" }] },
    { type: "insert", sourceId: "s1" },
    { type: "insert", sourceId: "s2" },
  );
  assert.equal(removeBlocker(s, "s1") !== null, true); // on the timeline
  assert.equal(removeBlocker(s, "s2") !== null, true);
  assert.equal(run(s, { type: "removeSource", id: "s1" }).sources.s1 !== undefined, true); // refused
  s = run(s, { type: "select", id: clipsOf(s)[0]!.id, toggle: false }, { type: "delete" }); // s1 off the timeline
  assert.equal(removeBlocker(s, "s1"), null);
  s = run(s, { type: "removeSource", id: "s1" });
  assert.deepEqual(s.sourceOrder, ["s2", "s3"]);
  s = run(s, { type: "undo" }, { type: "undo" });
  assert.equal(clipsOf(s).some((c) => c.source === "s1"), false);
  assert.equal(removeBlocker(s, "s2") !== null, true); // s3 was made from s2
});

test("files can be grouped and ungrouped, never under their own members, and a removed group frees its members", () => {
  let s = run(initialState, { type: "sourcesAdded", sources: [src("s1", 4), src("s2", 4), src("s3", 4)] });
  s = run(s, { type: "setGroup", id: "s2", parent: "s1" }, { type: "setGroup", id: "s3", parent: "s2" });
  assert.equal(s.sources.s2!.madeFrom, "s1");
  assert.equal(canGroup(s, "s1", "s3"), false); // s3 is inside s1's group
  assert.equal(canGroup(s, "s1", "s1"), false);
  assert.equal(canGroup(s, "s3", "s1"), true);
  assert.equal(run(s, { type: "setGroup", id: "s1", parent: "s3" }).sources.s1!.madeFrom ?? null, null); // refused
  s = run(s, { type: "setGroup", id: "s2", parent: null });
  assert.equal(s.sources.s2!.madeFrom, null);
  s = run(s, { type: "setGroup", id: "s2", parent: "s1" }, { type: "removeSource", id: "s1" });
  assert.equal(s.sources.s2!.madeFrom, null); // its group is gone
  assert.equal(s.sources.s3!.madeFrom, "s2"); // the rest of the tree is kept
});

test("fades stay with the right edge when a clip is split, trimmed, merged or cut by silence trimming", () => {
  const faded: Clip = { ...clip("a", 0, 10), fadeIn: 2, fadeOut: 3 };
  const split = splitAt([faded], 4, ids())!.clips;
  assert.deepEqual(split.map((c) => [c.fadeIn ?? 0, c.fadeOut ?? 0]), [[2, 0], [0, 3]]);
  assert.equal(continues(split[0]!, split[1]!), true); // no fade at the seam: still one stretch
  assert.deepEqual(mergeRun(split, [0, 1])!.map((c) => [c.start, c.end, c.fadeIn ?? 0, c.fadeOut ?? 0]), [[0, 10, 2, 3]]);
  const seam = [{ ...split[0]!, fadeOut: 0.5 }, { ...split[1]! }];
  assert.equal(continues(seam[0]!, seam[1]!), false); // a fade at the seam makes it a real join
  // trimming shortens fades that no longer fit (the fade out first)
  const trimmed = trimClip([faded], "a", "end", 4, 10)[0]!;
  assert.deepEqual([trimmed.fadeIn, trimmed.fadeOut], [2, 2]);
  // silence trimming: the first piece keeps the fade in, the last the fade out
  const pieces = applyPlan([faded], { a: [{ start: 0, end: 3 }, { start: 4, end: 6 }, { start: 7, end: 10 }] }, ids());
  assert.deepEqual(pieces.map((c) => [c.fadeIn ?? 0, c.fadeOut ?? 0]), [[2, 0], [0, 0], [0, 3]]);
});

test("setting a fade is clamped, makes room by shortening the other fade, and reports no change as the same list", () => {
  const list = [{ ...clip("a", 0, 10), fadeIn: 2, fadeOut: 3 }, clip("b", 10, 12)];
  const longer = setFades(list, ["a"], "in", 9);
  assert.deepEqual([longer[0]!.fadeIn, longer[0]!.fadeOut], [9, 1]); // the fade out gave way
  assert.deepEqual([setFades(list, ["a"], "out", 99)[0]!.fadeIn, setFades(list, ["a"], "out", 99)[0]!.fadeOut], [0, 10]);
  assert.equal(setFades(list, ["a"], "in", -5)[0]!.fadeIn, 0);
  assert.equal(setFades(list, ["a"], "in", 2), list); // unchanged: the same list
  assert.equal(fitFades(list[1]!), list[1]); // nothing to fit
  let s = run(initialState, { type: "sourcesAdded", sources: [src("s1", 10)] }, { type: "insert", sourceId: "s1" });
  const id = clipsOf(s)[0]!.id;
  s = run(s, { type: "select", id, toggle: false }, { type: "fade", edge: "in", seconds: 1.5 });
  assert.equal(clipsOf(s)[0]!.fadeIn, 1.5);
  assert.equal(run(s, { type: "fade", edge: "in", seconds: 1.5 }).history, s.history); // no new undo step
  assert.equal(clipsOf(run(s, { type: "undo" }))[0]!.fadeIn, undefined);
  assert.equal(clipsOf(run(s, { type: "fadeClip", id, edge: "out", seconds: 2 }))[0]!.fadeOut, 2);
});

test("export settings: a preset fills in the choices, a change by hand makes them custom, a bitrate only counts when lossy", () => {
  const voice = { id: "voice", name: "Voice", description: "", format: "mp3" as const, loudness: -16, mono: true, bitrate: "64k" };
  const s = withPreset({ ...DEFAULT_EXPORT, speed: 1.5 }, voice);
  assert.deepEqual([s.preset, s.format, s.loudness, s.mono, s.bitrate, s.speed], ["voice", "mp3", -16, true, "64k", 1.5]); // speed is kept
  assert.equal(edited(s, { mono: false }).preset, "custom");
  assert.deepEqual(exportOptions(s), { loudness: -16, mono: true, bitrate: "64k", details: true });
  assert.equal(exportOptions({ ...s, details: false }).details, false);
  assert.equal(exportOptions({ ...s, format: "flac" }).bitrate, null); // a lossless format has none
  const prefs = { ...prefsFromSettings(s), autosave: true, historyLimit: 20, libraryWidth: 320, libraryHidden: false, trackHeight: null };
  assert.deepEqual(settingsFromPrefs(prefs as Parameters<typeof settingsFromPrefs>[0]), s); // what is saved is what comes back
  assert.equal(formatLufs(-19.44), "−19.4 LUFS");
  assert.equal(formatLufs(null), "silence");
});

test("estimateBytes: a chosen bitrate sets the size of a lossy file and means nothing for a lossless one", () => {
  assert.equal(estimateBytes("mp3", 80, 44100, 2, "64k"), 640_000);
  assert.equal(estimateBytes("flac", 80, 44100, 2, "64k"), estimateBytes("flac", 80, 44100, 2));
  assert.equal(estimateBytes("mp3", 80, 44100, 1), estimateBytes("mp3", 80, 44100, 2)); // lossy VBR estimate ignores channels
});

test("shortcuts: combinations, conflicts and what is saved", () => {
  const press = (key: string, extra: object = {}) => comboOf({ key, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...extra });
  assert.equal(press("s"), "S");
  assert.equal(press(" "), "Space");
  assert.equal(press("z", { ctrlKey: true, shiftKey: true }), "Ctrl+Shift+Z");
  assert.equal(press("Shift", { shiftKey: true }), null); // a modifier alone is not a shortcut
  assert.equal(showCombo("Alt+ArrowLeft"), "Alt+←");

  const keys = bindings({ split: "K", nope: "X" });
  assert.equal(keys.split, "K");
  assert.equal(keys.undo, "Ctrl+Z");
  assert.deepEqual(changes(keys), { split: "K" }); // only differences are saved
  assert.equal(actionFor(keys, "K"), "split");
  assert.equal(actionFor(keys, "S"), null); // the old key no longer splits
  assert.equal(actionFor(keys, "Backspace"), "remove");
  assert.equal(actionFor(keys, "Ctrl+Shift+Z"), "redo");

  assert.match(problem(keys, "copy", "Ctrl+X") ?? "", /Cut/);
  assert.equal(problem(keys, "copy", "Ctrl+C"), null);
  assert.ok(problem(keys, "copy", "Escape"));
});

test("reducer: a clip's own name is set, trimmed, cleared, undone and kept by a split", () => {
  let s = run(initialState, { type: "sourcesAdded", sources: [src("s1", 10)] }, { type: "insert", sourceId: "s1" });
  const id = clipsOf(s)[0]!.id;
  s = run(s, { type: "rename", id, name: "  Intro  " });
  assert.equal(clipsOf(s)[0]!.name, "Intro");
  s = run(s, { type: "seek", t: 4 }, { type: "split" });
  assert.deepEqual(clipsOf(s).map((c) => c.name), ["Intro", "Intro"]);
  s = run(s, { type: "undo" }, { type: "rename", id, name: "" });
  assert.equal("name" in clipsOf(s)[0]!, false); // empty goes back to the file's name
  s = run(s, { type: "undo" });
  assert.equal(clipsOf(s)[0]!.name, "Intro");
});
