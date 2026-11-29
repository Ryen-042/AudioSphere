import assert from "node:assert/strict";
import { test } from "node:test";
import { applyPlan, autoThresholdDb, findCuts, fromResultTime, planTrim, toResultTime } from "./silence.ts";
import type { Clip } from "./types.ts";

/** An overview from (seconds, level) stretches: 100 steps per second, level 0..1. */
function overview(...stretches: [number, number][]): Float32Array {
  const out: number[] = [];
  for (const [seconds, level] of stretches) {
    for (let i = 0; i < Math.round(seconds * 100); i++) out.push(-level, level);
  }
  return Float32Array.from(out);
}

const clip = (end: number, extra: Partial<Clip> = {}): Clip => ({ id: "c1", source: "s1", start: 0, end, gainDb: 0, wet: 1, ...extra });
const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-6, `${a} != ${b}`);

// 1 s speech, 1 s silence, 1 s speech
const song = overview([1, 0.5], [1, 0.001], [1, 0.5]);
const params = { thresholdDb: -40, minSilence: 0.4, keep: 0 };

test("a long silence between speech is cut out, a tight cut with keep = 0", () => {
  const cuts = findCuts(clip(3), song, params);
  assert.equal(cuts.length, 1);
  near(cuts[0]!.start, 1);
  near(cuts[0]!.end, 2);
});

test("keep leaves part of the pause, half on each side", () => {
  const cuts = findCuts(clip(3), song, { ...params, keep: 0.2 });
  near(cuts[0]!.start, 1.1);
  near(cuts[0]!.end, 1.9);
});

test("a pause shorter than the minimum, or no longer than what is kept, is left alone", () => {
  assert.equal(findCuts(clip(3), song, { ...params, minSilence: 1.5 }).length, 0);
  assert.equal(findCuts(clip(3), song, { ...params, keep: 1 }).length, 0);
});

test("silence at the start and end of a clip is trimmed, keeping a pause only next to speech", () => {
  const edges = overview([0.8, 0.001], [1, 0.5], [0.8, 0.001]);
  const cuts = findCuts(clip(2.6), edges, { ...params, keep: 0.2 });
  assert.equal(cuts.length, 2);
  near(cuts[0]!.start, 0);
  near(cuts[0]!.end, 0.7); // 0.1 s stays before the speech
  near(cuts[1]!.start, 1.9);
  near(cuts[1]!.end, 2.6);
});

test("a clip that is quiet from end to end is not touched", () => {
  assert.equal(findCuts(clip(2), overview([2, 0.001]), params).length, 0);
});

test("the clip's volume moves the threshold with it", () => {
  const quiet = overview([1, 0.05], [1, 0.001], [1, 0.05]); // speech at about -26 dB
  assert.equal(findCuts(clip(3), quiet, { ...params, thresholdDb: -20 }).length, 0); // speech counts as silent: all quiet
  assert.equal(findCuts(clip(3, { gainDb: 0 }), quiet, { ...params, thresholdDb: -40 }).length, 1);
  // 12 dB louder: the pause (-60 dB) now sits at -48, still under -40
  assert.equal(findCuts(clip(3, { gainDb: 12 }), quiet, { ...params, thresholdDb: -40 }).length, 1);
  // 30 dB louder: the pause is at -30, above the threshold, so it is not silence
  assert.equal(findCuts(clip(3, { gainDb: 30 }), quiet, { ...params, thresholdDb: -40 }).length, 0);
});

test("the automatic threshold sits between the noise floor and the speech", () => {
  const noisy = overview([1, 0.5], [1, 0.01], [1, 0.5], [1, 0.01]); // floor -40 dB, speech -6 dB
  const db = autoThresholdDb([clip(4)], { s1: noisy });
  assert.ok(db > -40 && db < -6, `${db}`);
  assert.equal(autoThresholdDb([clip(4)], {}), -40); // nothing to go on
  assert.equal(findCuts(clip(4), noisy, { thresholdDb: db, minSilence: 0.4, keep: 0 }).length, 2);
});

test("a plan lists the cuts on the timeline and what is left of each clip", () => {
  const clips = [clip(3), clip(3, { id: "c2", start: 0 })];
  const plan = planTrim(clips, new Set(["c2"]), { s1: song }, params);
  assert.deepEqual(Object.keys(plan.pieces), ["c2"]);
  assert.deepEqual(plan.cuts, [{ start: 4, end: 5 }]); // the second clip starts at 3
  near(plan.removed, 1);
  near(plan.total, 6);
  assert.deepEqual(plan.pieces["c2"], [{ start: 0, end: 1 }, { start: 2, end: 3 }]);
});

test("applying a plan splits the clip, keeps its settings and gives each piece a new id", () => {
  const clips = [clip(3, { gainDb: -3 })];
  const plan = planTrim(clips, new Set(["c1"]), { s1: song }, params);
  let n = 0;
  const result = applyPlan(clips, plan.pieces, () => `n${++n}`);
  assert.deepEqual(result.map((c) => [c.id, c.start, c.end, c.gainDb]), [["n1", 0, 1, -3], ["n2", 2, 3, -3]]);
  assert.equal(applyPlan(clips, {}, () => "x")[0], clips[0]); // untouched clips are the same objects
});

test("positions map between the timeline and its trimmed version and back", () => {
  const cuts = [{ start: 1, end: 2 }, { start: 3, end: 4 }];
  assert.equal(toResultTime(0.5, cuts), 0.5);
  assert.equal(toResultTime(2.5, cuts), 1.5);
  assert.equal(toResultTime(4.5, cuts), 2.5);
  assert.equal(toResultTime(1.5, cuts), 1); // inside a cut: where the cut starts
  assert.equal(fromResultTime(0.5, cuts), 0.5);
  assert.equal(fromResultTime(1, cuts), 2);
  assert.equal(fromResultTime(2.5, cuts), 4.5);
  for (const t of [0, 0.7, 2, 2.9, 4, 5]) assert.equal(fromResultTime(toResultTime(t, cuts), cuts), t);
});

import { canUndoState, clipsOf, initialState, reducer, type Action, type State } from "./state.ts";

test("reducer: trimming replaces the clip by its pieces in one undoable step", () => {
  const run = (state: State, ...actions: Action[]) => actions.reduce(reducer, state);
  const source = { id: "s1", name: "a.wav", duration: 3, sampleRate: 44100, channels: 1, origin: null, generated: false };
  let s = run(initialState, { type: "sourcesAdded", sources: [source] }, { type: "insert", sourceId: "s1" }, { type: "gain", db: -3 });
  s = { ...s, selected: [clipsOf(s)[0]!.id] };
  const plan = planTrim(clipsOf(s), new Set(), { s1: song }, params);
  s = run(s, { type: "trimSilence", pieces: plan.pieces });
  assert.deepEqual(clipsOf(s).map((c) => [c.start, c.end, c.gainDb]), [[0, 1, -3], [2, 3, -3]]);
  assert.equal(new Set(clipsOf(s).map((c) => c.id)).size, 2);
  assert.deepEqual(s.selected, []);
  s = run(s, { type: "undo" });
  assert.deepEqual(clipsOf(s).map((c) => [c.start, c.end]), [[0, 3]]); // one Ctrl+Z puts it all back
  assert.equal(canUndoState(s), true);
});
