import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";
import { errorMessage, getApi } from "./api.ts";
import type { Api, HistoryEntry, Prefs } from "./api.ts";
import { clipDuration, clipStarts, clipsInRange, mergeRun, runOf, timelineDuration } from "./edit.ts";
import { estimateBytes, formatBytes, formatDuration, formatOfName, formatTime, stepSpeed } from "./format.ts";
import { Icon } from "./icons.tsx";
import { TasksBar } from "./TasksBar.tsx";
import { taskBlocker, useTasks } from "./tasks.ts";
import { DetailsDialog, TakeFrom } from "./DetailsDialog.tsx";
import { FileDetails } from "./FileDetails.tsx";
import { ExportDialog, type ExportScope } from "./ExportDialog.tsx";
import { DEFAULT_EXPORT, LOSSY, exportOptions, prefsFromSettings, settingsFromPrefs } from "./exportSettings.ts";
import { Library } from "./Library.tsx";
import { useAudition } from "./audition.ts";
import { usePlayer } from "./player.ts";
import { RecoveryDialog } from "./RecoveryDialog.tsx";
import { Relink } from "./Relink.tsx";
import { WaveViewer, type Layout, type Transport } from "./WaveViewer.tsx";
import { useLayerPlayer } from "./layerPlayer.ts";
import { LAYER_COLORS, defaultOffset, layerAxis, nextLayerColor } from "./waveform.ts";
import { IsolateDialog } from "./IsolateDialog.tsx";
import { ModelsDialog } from "./ModelsDialog.tsx";
import { OptionsDialog } from "./OptionsDialog.tsx";
import { RenameDialog } from "./RenameDialog.tsx";
import { watchDialogs } from "./modalFocus.ts";
import { actionFor, bindings, comboOf, showCombo } from "./shortcuts.ts";
import type { ShortcutId } from "./shortcuts.ts";
import { SilenceBar, DEFAULT_SILENCE, type SilenceSettings } from "./SilenceBar.tsx";
import { applyPlan, autoThresholdDb, fromResultTime, planTrim, toResultTime } from "./silence.ts";
import { SplitDialog } from "./SplitDialog.tsx";
import { canGroup, intactRun, sameClip, canRedoState, canUndoState, clipsOf, initialState, materializeRange, reducer, removeBlocker } from "./state.ts";
import { MAX_PPS, MIN_PPS, Timeline, TrackResizer } from "./Timeline.tsx";
import { Toolbar } from "./Toolbar.tsx";
import type {
  Clip,
  ClipDto,
  Format,
  Hardware,
  IsolationMethod,
  CombineResult,
  BenchmarkResult,
  IsolatePartsResult,
  IsolateResult,
  DropDetail,
  MissingFile,
  OpenResult,
  ExportPreset,
  ExportSettings,
  LoudnessReading,
  Marker,
  Metadata,
  PreviewMode,
  Source,
} from "./types.ts";

interface Notice {
  kind: "error" | "info";
  text: string;
}

const NO_METADATA: Metadata = {
  fields: { title: "", artist: "", album: "", albumArtist: "", year: "", track: "", genre: "", comment: "" },
  cover: null,
  from: null,
};

const toDto = (clips: Clip[]): ClipDto[] =>
  clips.map(({ source, start, end, gainDb, wet, fadeIn, fadeOut, name }) => ({
    source, start, end, gainDb, wet, ...(fadeIn ? { fadeIn } : {}), ...(fadeOut ? { fadeOut } : {}), ...(name ? { name } : {}),
  }));

const clampPps = (value: number) => Math.min(MAX_PPS, Math.max(MIN_PPS, value));

export function App() {
  const [state, dispatch] = useReducer(reducer, initialState);
  const [api, setApi] = useState<Api | null>(null);
  const [hardware, setHardware] = useState<Hardware | null>(null);
  const [methods, setMethods] = useState<IsolationMethod[]>([]);
  const [modelsOpen, setModelsOpen] = useState(false); // the dialog for the person's own models
  const [optionsOpen, setOptionsOpen] = useState(false);
  const [silence, setSilence] = useState<SilenceSettings | null>(null); // the silence trimmer, when open
  // The isolation dialog: what is about to be processed, and what to do once a method is chosen.
  const [choosing, setChoosing] = useState<{ target: string; seconds: number; run(method: string): void; compare?(methodIds: string[]): void } | null>(null);
  const [peaks, setPeaks] = useState<Record<string, Float32Array>>({});
  const [notice, setNotice] = useState<Notice | null>(null);
  // Files a project being opened could not find (it loads once all are located).
  const [splitDialog, setSplitDialog] = useState(false);
  const [markers, setMarkers] = useState<Marker[]>([]);
  const [markerEdit, setMarkerEdit] = useState<number | null>(null); // the marker whose name is open
  const [renaming, setRenaming] = useState<string | null>(null); // a clip whose name is being changed
  // The library file whose waveform is shown below the timeline.
  const [views, setViews] = useState<{ id: string; color: number }[]>([]);
  const [layout, setLayout] = useState<Layout>("overlay");
  const [sync, setSync] = useState(false); // the waveforms share one playhead
  const [heardIds, setHeardIds] = useState<string[]>([]); // which of them are heard while synced
  const [offsets, setOffsets] = useState<Record<string, number>>({}); // start offsets set by hand
  const [showOriginal, setShowOriginal] = useState(false);
  // Work found from a session that closed with unsaved edits (offered at start-up).
  const [recovery, setRecovery] = useState<HistoryEntry | null>(null);
  const [history, setHistory] = useState<HistoryEntry[]>([]);
  // The timeline as last saved or opened; anything else on it is unsaved work.
  const [savedClips, setSavedClips] = useState<Clip[]>([]);
  const [loadToken, setLoadToken] = useState<{ n: number; saved: boolean }>({ n: 0, saved: true });
  const [prefs, setPrefs] = useState<Prefs>({
    autosave: true, historyLimit: 20, libraryWidth: 320, libraryHidden: false, trackHeight: null,
    exportPreset: "custom", exportFormat: "wav", exportSpeed: 1, exportLoudness: null, exportMono: false, exportBitrate: null, exportDetails: true,
    theme: "system", isolateMethod: "", silenceMin: 0.4, silenceKeep: 0.15, shortcuts: {},
  });
  // the colours: the person's choice, or what the system uses now
  useLayoutEffect(() => {
    const system = window.matchMedia("(prefers-color-scheme: light)");
    const apply = () => {
      document.documentElement.dataset.theme = prefs.theme === "system" ? (system.matches ? "light" : "dark") : prefs.theme;
    };
    apply();
    system.addEventListener("change", apply);
    return () => system.removeEventListener("change", apply);
  }, [prefs.theme]);
  useEffect(watchDialogs, []);
  const keys = useMemo(() => bindings(prefs.shortcuts), [prefs.shortcuts]);
  // sizes while a divider is being dragged (saved when it is let go)
  const [liveWidth, setLiveWidth] = useState<number | null>(null);
  const [liveTrack, setLiveTrack] = useState<number | null>(null);
  const [missing, setMissing] = useState<MissingFile[] | null>(null);
  const [exportSettings, setExportSettings] = useState<ExportSettings>(DEFAULT_EXPORT);
  const formatChosen = useRef(false); // once the user picks one, imports stop choosing for them
  const [exportOpen, setExportOpen] = useState(false);
  const [metadata, setMetadata] = useState<Metadata>(NO_METADATA);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [fileDetailsFor, setFileDetailsFor] = useState<string | null>(null); // an imported file whose own details are open
  const [metaDirty, setMetaDirty] = useState(false); // the details were edited since the project was saved or opened
  const [exportPresets, setExportPresets] = useState<ExportPreset[]>([]);
  const [reading, setReading] = useState<{ clips: Clip[]; value: LoudnessReading } | null>(null);
  const [pxPerSec, setPxPerSec] = useState(40);
  const [fitToken, setFitToken] = useState(0);
  const [compareMode, setCompareMode] = useState<PreviewMode>("processed");
  const [speed, setSpeed] = useState(1); // playback

  const clips = clipsOf(state);
  // The tools act on a highlighted range if there is one, else on the chosen clips.
  const selectedClips = state.range
    ? clipsInRange(clips, state.range)
    : clips.filter((c) => state.selected.includes(c.id));
  const hasTarget = selectedClips.length > 0;
  const clipDtos = useMemo(() => toDto(clips), [clips]);

  // The silence trimmer's proposal: worked out from the waveforms, not applied.
  const trim = useMemo(() => {
    if (!silence) return null;
    const target = state.range ? clipsInRange(clips, state.range) : clips.filter((c) => state.selected.includes(c.id));
    const scopeClips = target.length > 0 ? target : clips;
    const ready = scopeClips.every((c) => peaks[c.source] !== undefined);
    const auto = autoThresholdDb(scopeClips, peaks);
    const thresholdDb = silence.thresholdDb ?? auto;
    const plan = planTrim(clips, new Set(scopeClips.map((c) => c.id)), peaks, {
      thresholdDb,
      minSilence: silence.minSilence,
      keep: silence.keep,
    });
    const scope =
      target.length > 0 ? `${target.length} selected ${target.length === 1 ? "clip" : "clips"}` : `all ${clips.length} ${clips.length === 1 ? "clip" : "clips"}`;
    return { ready, thresholdDb, plan, scope };
  }, [silence, clips, state.range, state.selected, peaks]);
  // While the trimmer is open, playing plays what trimming would leave.
  const hearing = trim !== null && silence !== null && silence.hear && trim.ready && trim.plan.cuts.length > 0;
  const cuts = trim?.plan.cuts ?? [];
  const previewDtos = useMemo(() => {
    if (!hearing || !trim) return clipDtos;
    let n = 0;
    return toDto(applyPlan(clips, trim.plan.pieces, () => `p${n++}`));
  }, [hearing, trim, clips, clipDtos]);
  // A/B only means something when an isolated voice is on the timeline.
  const canCompare = clips.some((c) => state.sources[c.source]?.origin);
  const mode: PreviewMode = canCompare ? compareMode : "processed";
  const stateRef = useRef(state);
  stateRef.current = state;
  const peakGeneration = useRef(0);
  const peakRequested = useRef(new Set<string>());

  const notify = useCallback((kind: Notice["kind"], text: string) => setNotice({ kind, text }), []);

  // Model jobs (isolation) wait their turn in the engine; the tasks are followed here.
  const reportTaskError = useCallback((message: string) => notify("error", message), [notify]);
  const { tasks, add: trackJob, cancel: cancelTask } = useTasks(api, reportTaskError);
  const hasTasks = tasks.length > 0;
  const downloadTask = tasks.find((t) => t.kind === "download") ?? null;
  const benchmarkTask = tasks.find((t) => t.kind === "benchmark") ?? null;
  // clips waiting to be replaced by a task's result
  const processing = useMemo(() => {
    const ids = new Set(tasks.filter((t) => !t.compare).flatMap((t) => t.clipIds));
    const whole = new Set(tasks.filter((t) => t.kind === "isolate" && t.clipIds.length === 0 && !t.compare).flatMap((t) => t.sourceIds));
    for (const clip of clips) if (whole.has(clip.source)) ids.add(clip.id);
    return ids;
  }, [tasks, clips]);

  // Repeat: the highlighted part, else the selected clips, else everything
  const [looping, setLooping] = useState(false);
  const loopRegion = useMemo(() => {
    if (!looping) return null;
    const all = timelineDuration(clips);
    let region = { start: 0, end: all };
    if (state.range) region = state.range;
    else if (state.selected.length > 0) {
      const at = clipStarts(clips);
      const picked = clips.map((c, i) => ({ from: at[i]!, to: at[i]! + clipDuration(c), id: c.id })).filter((c) => state.selected.includes(c.id));
      if (picked.length > 0) region = { start: Math.min(...picked.map((c) => c.from)), end: Math.max(...picked.map((c) => c.to)) };
    }
    if (region.end - region.start < 0.05) return null;
    return hearing ? { start: toResultTime(region.start, cuts), end: toResultTime(region.end, cuts) } : region;
  }, [looping, clips, state.range, state.selected, hearing, cuts]);

  const player = usePlayer({
    api,
    clips: previewDtos,
    mode,
    speed,
    duration: hearing && trim ? trim.plan.total - trim.plan.removed : timelineDuration(clips),
    loop: loopRegion,
    onTime: (t) => dispatch({ type: "seek", t: hearing ? fromResultTime(t, cuts) : t }),
    onError: (message) => notify("error", message),
  });

  const audition = useAudition(api, (message) => notify("error", message), speed);

  // The waveforms below the timeline, on one shared time axis.
  const shown = views.flatMap((v) => (state.sources[v.id] ? [{ source: state.sources[v.id]!, color: v.color }] : []));
  const layerList = shown.map((l) => ({
    ...l,
    offset: offsets[l.source.id] ?? defaultOffset(l.source, shown.map((s) => s.source.id)),
  }));
  const syncOn = sync && layerList.length >= 2;
  const heardNow = layerList.filter((l) => heardIds.includes(l.source.id)).map((l) => l.source.id);
  if (heardNow.length === 0 && layerList.length > 0) heardNow.push(layerList[0]!.source.id);
  const axis = layerAxis(layerList.map((l) => ({ duration: l.source.duration, offset: l.offset })));
  const layerPlayer = useLayerPlayer({
    api,
    layers: syncOn
      ? layerList.filter((l) => heardNow.includes(l.source.id)).map((l) => ({ source: l.source.id, offset: l.offset }))
      : [],
    duration: axis,
    speed,
    onError: (message) => notify("error", message),
  });
  const loadedLayer = layerList.find((l) => l.source.id === audition.loadedId);
  const transport: Transport | null = syncOn
    ? { playing: layerPlayer.playing, getTime: layerPlayer.getTime, seek: layerPlayer.seek, limit: axis, offset: 0 }
    : loadedLayer
      ? {
          playing: audition.playingId !== null && audition.playingId === audition.loadedId,
          getTime: audition.getTime,
          seek: audition.seek,
          limit: loadedLayer.source.duration,
          offset: loadedLayer.offset,
        }
      : null;

  const auditionSource = (id: string) => {
    player.pause(); // never two things at once
    layerPlayer.pause();
    // playing a file shows its waveform (but leaves alone a comparison of several)
    if (audition.playingId !== id && views.length <= 1 && !views.some((v) => v.id === id)) {
      setViews([{ id, color: views[0]?.color ?? 0 }]);
    }
    audition.toggle(id);
  };
  const toggleSync = () => {
    if (syncOn) {
      layerPlayer.pause();
      return setSync(false);
    }
    player.pause();
    audition.stop();
    if (!heardNow.length || !layerList.some((l) => heardIds.includes(l.source.id))) {
      const loaded = layerList.find((l) => l.source.id === audition.loadedId);
      setHeardIds([(loaded ?? layerList[0]!).source.id]);
    }
    setSync(true);
  };
  const setHear = (id: string, hear: boolean) => {
    const next = hear ? [...new Set([...heardNow, id])] : heardNow.filter((x) => x !== id);
    if (next.length > 0) setHeardIds(next); // at least one is always heard
  };
  const playSynced = () => {
    player.pause();
    audition.stop();
    layerPlayer.toggle();
  };
  const toggleView = (id: string) => {
    if (views.some((v) => v.id === id)) {
      const rest = views.filter((v) => v.id !== id);
      if (rest.length < 2) setSync(false);
      return setViews(rest);
    }
    if (views.length >= LAYER_COLORS.length) {
      return notify("info", `At most ${LAYER_COLORS.length} waveforms can be shown at once.`);
    }
    setViews([...views, { id, color: nextLayerColor(views.map((v) => v.color)) }]);
  };

  useEffect(() => {
    let alive = true;
    getApi().then((a) => {
      if (!alive) return;
      setApi(a);
      a.recovery_info().then((r) => alive && setRecovery(r)).catch(() => {});
      a.get_prefs().then((p) => {
        if (!alive) return;
        setPrefs(p);
        setExportSettings(settingsFromPrefs(p));
      }).catch(() => {});
      a.get_metadata().then((m) => alive && setMetadata(m)).catch(() => {});
      a.export_presets().then((list) => alive && setExportPresets(list)).catch(() => {});
      a.hardware().then((h) => alive && setHardware(h)).catch(() => {});
      a.isolation_methods().then((m) => alive && setMethods(m)).catch(() => {});
    });
    return () => {
      alive = false;
    };
  }, []);

  // Info notices dismiss themselves; errors stay until dismissed.
  useEffect(() => {
    if (notice?.kind !== "info") return;
    const timer = window.setTimeout(() => setNotice(null), 7000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  // Fetch the waveform overview for every source we do not have one for.
  useEffect(() => {
    if (!api) return;
    const generation = peakGeneration.current;
    for (const id of state.sourceOrder) {
      if (peaks[id] || peakRequested.current.has(id)) continue;
      peakRequested.current.add(id);
      api
        .get_peaks(id)
        .then((data) => {
          // Ignore answers that belong to a project we have since replaced.
          if (generation === peakGeneration.current) {
            setPeaks((p) => ({ ...p, [id]: Float32Array.from(data) }));
          }
        })
        .catch((error) => notify("error", errorMessage(error)));
    }
  }, [api, state.sourceOrder, peaks, notify]);

  const attempt = useCallback(
    async (work: () => Promise<void>) => {
      try {
        await work();
      } catch (error) {
        notify("error", errorMessage(error));
      }
    },
    [notify],
  );

  const addImported = (result: { sources: Source[]; errors: string[] }) => {
    const wasEmpty = clipsOf(stateRef.current).length === 0;
    if (result.sources.length > 0) {
      dispatch({ type: "sourcesAdded", sources: result.sources });
      void api?.get_metadata().then(setMetadata).catch(() => {}); // the first file's title and cover are taken over
      // Export in the format the audio came in (a compressed MP3 exported as WAV
      // is several times bigger), unless the user has picked one.
      const natural = formatOfName(result.sources[0]!.name);
      if (wasEmpty && natural && !formatChosen.current) {
        // nothing remembered or chosen yet: export in the format the audio came in
        setExportSettings((s) => (s.preset === "custom" && s.format === "wav" ? { ...s, format: natural as Format } : s));
      }
      if (wasEmpty) {
        for (const source of result.sources) dispatch({ type: "insert", sourceId: source.id });
        setFitToken((t) => t + 1);
      }
    }
    if (result.errors.length > 0) notify("error", result.errors.join("\n"));
  };

  const importAudio = () =>
    attempt(async () => {
      if (api) addImported(await api.import_audio());
    });

  const removeSource = (id: string) =>
    attempt(async () => {
      if (!api) return;
      const blocker = taskBlocker(tasks, id) ?? removeBlocker(stateRef.current, id);
      if (blocker !== null) return notify("info", blocker);
      await api.remove_source(id);
      if (audition.loadedId === id) audition.stop();
      const rest = views.filter((v) => v.id !== id);
      if (rest.length !== views.length) {
        if (rest.length < 2) setSync(false);
        setViews(rest);
      }
      setHeardIds((ids) => ids.filter((x) => x !== id));
      dispatch({ type: "removeSource", id });
    });

  const insertSource = (sourceId: string) => {
    const wasEmpty = clipsOf(stateRef.current).length === 0;
    dispatch({ type: "insert", sourceId });
    if (wasEmpty) setFitToken((t) => t + 1);
  };

  const exportSource = (sourceId: string) =>
    runExport((api) => api.export_source(sourceId, exportSettings.format, exportSettings.speed, exportOptions(exportSettings)));

  const runExport = (start: (api: Api) => Promise<string | null>) =>
    attempt(async () => {
      if (!api) return;
      const id = await start(api);
      if (id === null) return; // save dialog dismissed
      trackJob(id, "export", { label: "Exporting", sourceIds: [], clipIds: [] }, (done) => {
        if (done.status === "done") {
          const path = (done.result as { path: string } | null)?.path ?? "";
          notify("info", `Exported to ${path}`);
        } else if (done.status === "error") {
          notify("error", done.error ?? "Export failed.");
        } else {
          notify("info", "Export cancelled.");
        }
      });
    });

  const methodNamed = (methodId: string) => methods.find((m) => m.id === methodId);

  // The dialog opens on the method used last (kept in the saved settings).
  const lastMethod = () => prefs.isolateMethod;
  // Read the list again: a model may have been copied into the models folder.
  const refreshMethods = () => {
    api?.isolation_methods().then(setMethods).catch(() => {});
  };

  const installGpu = () =>
    attempt(async () => {
      if (!api) return;
      const id = await api.gpu_install();
      trackJob(id, "download", { label: "Downloading the GPU files", sourceIds: [], clipIds: [] }, (done) => {
        if (done.status === "done") {
          const found = (done.result as { found: { cuda?: boolean } }).found;
          notify(
            "info",
            found.cuda
              ? "GPU components installed. Restart AudioSphere to use the GPU."
              : "Installed, but PyTorch cannot see a GPU here. Check the NVIDIA driver.",
          );
        } else if (done.status === "error") {
          notify("error", done.error ?? "The GPU install failed.");
        } else {
          notify("info", "GPU install cancelled (what was downloaded is kept).");
        }
      });
    });

  const testModel = (sourceId: string, methodId: string) =>
    attempt(async () => {
      if (!api) return;
      const id = await api.benchmark_model(sourceId, methodId);
      trackJob(id, "benchmark", { label: "Testing a model", sourceIds: [sourceId], clipIds: [] }, (done) => {
        if (done.status === "done") {
          const list = (done.result as BenchmarkResult).methods;
          setMethods(list);
          const speed = list.find((m) => m.id === methodId)?.cpuSecondsPerSecond;
          notify("info", speed ? `Tested: about ${speed} seconds of processing per second of audio.` : "Tested.");
        } else if (done.status === "error") {
          notify("error", done.error ?? "The test failed.");
        } else {
          notify("info", "Test cancelled.");
        }
      });
    });

  const choose = (target: string, seconds: number, run: (methodId: string) => void, compare?: (methodIds: string[]) => void) => {
    refreshMethods();
    setChoosing({
      target,
      seconds,
      run: (methodId) => {
        updatePrefs({ isolateMethod: methodId });
        setChoosing(null);
        run(methodId);
      },
      compare: compare && ((methodIds) => {
        setChoosing(null);
        compare(methodIds);
      }),
    });
  };

  const askIsolate = (sourceId: string) => {
    const source = stateRef.current.sources[sourceId];
    if (source) choose(`“${source.name}”`, source.duration, (methodId) => isolate(sourceId, methodId), (ids) => compareFile(sourceId, ids));
  };

  const askIsolateSelection = () => {
    const seconds = selectedClips.reduce((sum, c) => sum + (c.end - c.start), 0);
    if (seconds <= 0) {
      notify("info", "Drag on the waveform to select the part to isolate.");
      return;
    }
    // comparing works on one part: the clips under the highlight or selection must be a single piece
    choose("the selected part", seconds, isolateSelection, selectedClips.length === 1 ? compareSelection : undefined);
  };

  const isolate = (sourceId: string, methodId: string) =>
    attempt(async () => {
      if (!api) return;
      const method = methodNamed(methodId);
      if (tasks.some((t) => t.kind === "isolate" && !t.compare && t.clipIds.length === 0 && t.method === methodId && t.sourceIds.includes(sourceId))) {
        return notify("info", "That file is already being isolated with this method.");
      }
      const name = stateRef.current.sources[sourceId]?.name ?? "audio";
      const id = await api.isolate(sourceId, methodId);
      trackJob(id, "isolate", { label: `Isolate “${name}”`, sourceIds: [sourceId], clipIds: [], method: methodId }, (done) => {
        if (done.status === "done") {
          const result = done.result as IsolateResult;
          const used = clipsOf(stateRef.current).some((c) => c.source === sourceId);
          dispatch({ type: "useIsolated", from: sourceId, voice: result.voice, background: result.background });
          const [kept, removed] = method?.outputs ?? ["voice", "background"];
          notify(
            "info",
            used
              ? `Done. The timeline now uses the ${kept} (Ctrl+Z reverts); the ${removed} is in the library.`
              : `Done. The ${kept} and the ${removed} are in the library.`,
          );
        } else if (done.status === "error") {
          notify("error", done.error ?? "Voice isolation failed.");
        } else {
          notify("info", "Voice isolation cancelled.");
        }
      });
    });

  // Isolate whatever part is selected (a highlighted range or chosen clips): the
  // timeline is cut at its edges, only that part goes through the model, and the
  // clean voice replaces it in place.
  const isolateSelection = (methodId: string) =>
    attempt(async () => {
      if (!api) return;
      const method = methodNamed(methodId);
      const prepared = materializeRange(stateRef.current);
      const chosen = clipsOf(prepared).filter((c) => prepared.selected.includes(c.id));
      if (chosen.length === 0) {
        notify("info", "Drag on the waveform to select the part to isolate.");
        return;
      }
      // a part another task is already working on is not sent again
      const taken = new Set(tasks.flatMap((t) => t.clipIds));
      const targets = chosen.filter((c) => !taken.has(c.id));
      if (targets.length === 0) {
        notify("info", "That part is already being processed.");
        return;
      }
      dispatch({ type: "materializeRange" });
      const id = await api.isolate_parts(
        targets.map(({ source, start, end }) => ({ source, start, end })),
        methodId,
      );
      const label = `Isolate ${targets.length === 1 ? "a selected part" : `${targets.length} selected parts`}`;
      trackJob(id, "isolate", { label, sourceIds: [...new Set(targets.map((c) => c.source))], clipIds: targets.map((c) => c.id), method: methodId }, (done) => {
        if (done.status === "done") {
          const result = done.result as IsolatePartsResult;
          // clips cut, moved or deleted while it ran are left as they are; their results are in the library
          const now = clipsOf(stateRef.current);
          const replaced = targets.filter((t) => now.some((c) => sameClip(c, t))).length;
          dispatch({ type: "useIsolatedParts", targets, parts: result.parts });
          const [kept, removed] = method?.outputs ?? ["voice", "background"];
          notify(
            "info",
            replaced === targets.length
              ? `Done. The selected part now uses the ${kept} (Ctrl+Z reverts); the ${removed} is in the library.`
              : replaced === 0
                ? `Done, but the timeline changed meanwhile, so nothing was replaced. The ${kept} and the ${removed} are in the library.`
                : `Done. ${replaced} of ${targets.length} parts now use the ${kept}; the rest changed meanwhile and were left alone. The ${removed} is in the library.`,
          );
        } else if (done.status === "error") {
          notify("error", done.error ?? "Voice isolation failed.");
        } else {
          notify("info", "Voice isolation cancelled.");
        }
      });
    });

  /**
   * Runs several methods on the same audio (one file, or one part of it) for comparing. The timeline is not
   * touched: the results go to the library, and when the last one is done the original and each result open
   * side by side in the waveform viewer, ready to listen to in turn.
   */
  const startCompare = (
    original: string,
    methodIds: string[],
    run: (api: Api, methodId: string) => Promise<string>,
    sourceIds: string[],
  ) =>
    attempt(async () => {
      if (!api) return;
      const found: Source[] = [];
      let waiting = methodIds.length;
      const settled = () => {
        waiting -= 1;
        if (waiting > 0) return;
        if (found.length === 0) return notify("info", "Nothing to compare: none of the methods finished.");
        const layers = [original, ...found.map((s) => s.id)].slice(0, LAYER_COLORS.length);
        player.pause();
        audition.stop();
        setViews(layers.map((id, color) => ({ id, color })));
        setHeardIds([found[0]!.id]);
        setSync(true);
        notify("info", `Compare ready: the original and ${found.length} result${found.length === 1 ? "" : "s"} are open side by side. Tick "hear" to listen to each. The timeline was not changed.`);
      };
      for (const methodId of methodIds) {
        const method = methodNamed(methodId);
        const id = await run(api, methodId);
        const label = `Compare: ${method?.short ?? method?.name ?? methodId}`;
        trackJob(id, "isolate", { label, sourceIds, clipIds: [], method: methodId, compare: true }, (done) => {
          if (done.status === "done") {
            const result = done.result as IsolateResult | IsolatePartsResult;
            const made = "parts" in result ? result.parts[0]! : result;
            dispatch({ type: "sourcesAdded", sources: [made.voice, made.background] });
            found.push(made.voice);
          } else if (done.status === "error") {
            notify("error", done.error ?? "Voice isolation failed.");
          }
          settled();
        });
      }
    });

  const compareFile = (sourceId: string, methodIds: string[]) =>
    startCompare(sourceId, methodIds, (api, methodId) => api.isolate(sourceId, methodId, true), [sourceId]);

  const compareSelection = (methodIds: string[]) => {
    const prepared = materializeRange(stateRef.current);
    const targets = clipsOf(prepared).filter((c) => prepared.selected.includes(c.id));
    if (targets.length !== 1) return notify("info", "Select a single part of the timeline to compare methods on it.");
    const part = { source: targets[0]!.source, start: targets[0]!.start, end: targets[0]!.end };
    dispatch({ type: "materializeRange" });
    return startCompare(part.source, methodIds, (api, methodId) => api.isolate_parts([part], methodId, true), [part.source]);
  };

  // Join the selected clips (they must be next to each other). Pieces that were
  // one stretch of a file simply merge back; anything else is rendered into one
  // new file, which is exactly what the clips sound like together.
  const combineSelection = () =>
    attempt(async () => {
      if (!api) return;
      const prepared = materializeRange(stateRef.current);
      const list = clipsOf(prepared);
      const run = runOf(list, prepared.selected);
      if (!run || run.length < 2) {
        notify("info", "Select two or more clips that are next to each other to combine them.");
        return;
      }
      if (mergeRun(list, run)) {
        dispatch({ type: "mergePieces" });
        return;
      }
      const picked = run.map((i) => list[i]!);
      dispatch({ type: "materializeRange" });
      const id = await api.combine_clips(toDto(picked));
      const info = { label: `Combine ${picked.length} clips`, sourceIds: [...new Set(picked.map((c) => c.source))], clipIds: picked.map((c) => c.id) };
      trackJob(id, "combine", info, (done) => {
        if (done.status === "done") {
          const now = clipsOf(stateRef.current);
          const run = runOf(now, picked.map((c) => c.id));
          const intact = run !== null && intactRun(now, run, picked);
          dispatch({ type: "useCombined", picked, source: (done.result as CombineResult).source });
          notify(
            "info",
            intact
              ? "Clips combined into one new file (Ctrl+Z reverts); it is also in the library."
              : "The clips changed while they were combined, so the timeline was left as it is. The combined file is in the library.",
          );
        } else if (done.status === "error") {
          notify("error", done.error ?? "Combining failed.");
        } else {
          notify("info", "Combine cancelled.");
        }
      });
    });

  const saveProject = () =>
    attempt(async () => {
      if (!api || clips.length === 0) return;
      const path = await api.save_project(toDto(clips));
      if (path) {
        setSavedClips(clips);
        setMetaDirty(false);
        notify("info", `Project saved to ${path}`);
      }
    });

  const openProject = () =>
    attempt(async () => {
      if (!api) return;
      await flushAutosave();
      const opened = await api.open_project();
      if (opened) showOpened(opened);
    });

  const showOpened = (opened: OpenResult) => {
    if ("missing" in opened) {
      setMissing(opened.missing.length > 0 ? opened.missing : null);
      return;
    }
    setMissing(null);
    setViews([]);
    peakGeneration.current += 1; // answers for the old project are now stale
    peakRequested.current.clear();
    setPeaks({});
    dispatch({ type: "load", sources: opened.sources, clips: opened.clips });
    // what is in the opened project's file is saved; edits that were only autosaved are not
    setLoadToken((t) => ({ n: t.n + 1, saved: opened.dirty !== true }));
    setFitToken((t) => t + 1);
    if (opened.note) notify("info", opened.note);
  };

  // A project that was just opened is what is saved (a restored copy is not).
  useEffect(() => {
    if (loadToken.n > 0) {
      setSavedClips(loadToken.saved ? clipsOf(stateRef.current) : []);
      setMetaDirty(false);
      void api?.get_metadata().then(setMetadata).catch(() => {}); // a project brings its own details
      void api?.get_markers().then(setMarkers).catch(() => {});
    }
  }, [loadToken, api]);

  const dirty = clips.length > 0 && (clips !== savedClips || metaDirty);
  // A moment after the last edit the project's entry in the history is updated.
  const autosaveTimer = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (!api) return;
    void api.set_dirty(dirty).catch(() => {});
    if (!dirty || !prefs.autosave) return;
    autosaveTimer.current = window.setTimeout(() => void api.autosave(toDto(clips)).catch(() => {}), 1000);
    return () => window.clearTimeout(autosaveTimer.current);
  }, [api, dirty, clips, prefs.autosave, metadata]);
  /** Writes pending edits now: before another project is opened, so they go to the right entry. */
  const flushAutosave = async () => {
    window.clearTimeout(autosaveTimer.current);
    if (api && dirty && prefs.autosave) await api.autosave(toDto(clips));
  };

  const restoreRecovery = () =>
    attempt(async () => {
      setRecovery(null);
      if (!api || !recovery) return;
      const opened = await api.open_history(recovery.id);
      if (opened) showOpened(opened);
    });
  const refreshMenus = () => void api?.history().then(setHistory).catch(() => {});
  const openHistory = (id: string) =>
    attempt(async () => {
      if (!api) return;
      await flushAutosave();
      const opened = await api.open_history(id);
      if (opened) showOpened(opened);
    });
  const deleteHistory = (id: string) =>
    attempt(async () => {
      if (!api) return;
      await api.delete_history(id);
      setHistory(await api.history());
    });
  const newProject = () =>
    attempt(async () => {
      if (!api) return;
      await flushAutosave();
      if (await api.new_project()) showOpened({ sources: [], clips: [] });
    });
  const restartApp = () =>
    attempt(async () => {
      if (!api) return;
      await flushAutosave(); // the project carries on in its entry
      await api.restart_app();
    });

  /** Changes preferences at once and saves them (the engine checks the values). */
  const updatePrefs = (changes: Partial<Prefs>) => {
    setPrefs((p) => ({ ...p, ...changes }));
    void api?.set_prefs(changes).then(setPrefs).catch((error) => {
      notify("error", errorMessage(error));
      void api?.get_prefs().then(setPrefs).catch(() => {});
    });
  };
  const toggleLibrary = () => updatePrefs({ libraryHidden: !prefs.libraryHidden });

  /** Starts the export the dialog describes, and remembers the choices for next time. */
  const startExport = (scope: ExportScope) => {
    const s = exportSettings;
    updatePrefs(prefsFromSettings(s));
    setExportOpen(false);
    const options = exportOptions(s);
    if (scope === "timeline") return runExport((api) => api.export_audio(toDto(clips), s.format, s.speed, { ...options, chapters: markers.length > 0 }));
    return attempt(async () => {
      if (!api) return;
      const ids = state.sourceOrder;
      const id = await api.export_library(ids, s.format, s.speed, options);
      if (id === null) return; // folder dialog dismissed
      trackJob(id, "export", { label: `Exporting ${ids.length} ${ids.length === 1 ? "file" : "files"}`, sourceIds: ids, clipIds: [] }, (done) => {
        if (done.status === "done") {
          const result = done.result as { folder: string; done: number; failed: { name: string; error: string }[] };
          if (result.failed.length === 0) notify("info", `Exported ${result.done} ${result.done === 1 ? "file" : "files"} to ${result.folder}`);
          else notify("error", `Exported ${result.done}; ${result.failed.length} failed: ${result.failed.map((f) => `${f.name} (${f.error})`).join("; ")}`);
        } else if (done.status === "error") {
          notify("error", done.error ?? "Export failed.");
        } else {
          notify("info", "Export cancelled.");
        }
      });
    });
  };

  /** Markers are named points on the timeline; they stay at their time when the clips change. */
  const changeMarkers = (next: Marker[]) => {
    setMarkers([...next].sort((a, b) => a.time - b.time));
    setMetaDirty(true);
    void api?.set_markers(next).then(setMarkers).catch((error) => notify("error", errorMessage(error)));
  };
  const addMarker = () => {
    const at = Math.round(stateRef.current.playhead * 1000) / 1000;
    if (timelineDuration(clipsOf(stateRef.current)) <= 0) return;
    if (markers.some((m) => Math.abs(m.time - at) < 0.05)) return notify("info", "There is already a marker here.");
    changeMarkers([...markers, { time: at, name: `Marker ${markers.length + 1}` }]);
    setMarkerEdit(markers.filter((m) => m.time < at).length); // its name can be changed right away
  };

  const closeDetails = useCallback(() => setDetailsOpen(false), []);
  const closeFileDetails = useCallback(() => setFileDetailsFor(null), []);

  /** Runs a change of the details and shows the result; the project then has unsaved changes. */
  const changeDetails = (change: (api: Api) => Promise<Metadata>) =>
    attempt(async () => {
      if (!api) return;
      setMetadata(await change(api));
      setMetaDirty(true);
    });

  const measureLoudness = () =>
    attempt(async () => {
      if (!api || clips.length === 0) return;
      const snapshot = clips;
      const id = await api.measure_loudness(toDto(snapshot), exportSettings.speed, { mono: exportSettings.mono });
      trackJob(id, "measure", { label: "Measuring loudness", sourceIds: [...new Set(snapshot.map((c) => c.source))], clipIds: [] }, (done) => {
        if (done.status === "done") setReading({ clips: snapshot, value: done.result as LoudnessReading });
        else if (done.status === "error") notify("error", done.error ?? "Could not measure the loudness.");
      });
    });

  const locateMissing = (id: string) =>
    attempt(async () => {
      if (api) showOpened(await api.relink(id));
    });

  // Files dropped on the window are read by the engine, which reports back here.
  const dropRef = useRef<(detail: DropDetail) => void>(() => undefined);
  dropRef.current = (detail) => {
    if (detail.error) notify("error", detail.error);
    else if (detail.imported) addImported(detail.imported);
    else if (detail.opened) showOpened(detail.opened);
  };
  const [dragging, setDragging] = useState(false);
  useEffect(() => {
    const hasFiles = (e: DragEvent) => e.dataTransfer?.types.includes("Files") ?? false;
    let depth = 0;
    const enter = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      depth++;
      setDragging(true);
    };
    const over = (e: DragEvent) => {
      if (hasFiles(e)) e.preventDefault(); // allows the drop
    };
    const leave = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      depth = Math.max(0, depth - 1);
      if (depth === 0) setDragging(false);
    };
    const drop = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth = 0;
      setDragging(false);
    };
    const dropped = (e: Event) => dropRef.current((e as CustomEvent<DropDetail>).detail);
    window.addEventListener("dragenter", enter);
    window.addEventListener("dragover", over);
    window.addEventListener("dragleave", leave);
    window.addEventListener("drop", drop);
    window.addEventListener("audiosphere:drop", dropped);
    return () => {
      window.removeEventListener("dragenter", enter);
      window.removeEventListener("dragover", over);
      window.removeEventListener("dragleave", leave);
      window.removeEventListener("drop", drop);
      window.removeEventListener("audiosphere:drop", dropped);
    };
  }, []);

  const zoom = (factor: number) => setPxPerSec((p) => clampPps(p * factor));

  // One window-level key handler that always sees the latest actions.
  const actions = {
    split: () => dispatch({ type: "split" }),
    copy: () => dispatch({ type: "copy" }),
    cut: () => dispatch({ type: "cut" }),
    paste: () => dispatch({ type: "paste" }),
    remove: () => dispatch({ type: "delete" }),
    undo: () => dispatch({ type: "undo" }),
    redo: () => dispatch({ type: "redo" }),
    nudge: (delta: -1 | 1) => dispatch({ type: "nudge", delta }),
    clear: () => dispatch({ type: "clearSelection" }),
    save: saveProject,
    open: () => (hasTasks ? notify("info", "Wait for the running tasks, or cancel them, before opening a project.") : openProject()),
    faster: (up: boolean) => setSpeed((s) => stepSpeed(s, up ? 1 : -1)),
    // Space plays whatever the person is working with: the synced waveforms, else the timeline
    toggleLibrary,
    loop: () => setLooping((on) => !on),
    marker: () => addMarker(),
    rename: () => {
      const [only] = stateRef.current.selected;
      if (only && stateRef.current.selected.length === 1) setRenaming(only);
      else notify("info", "Select one clip to rename it.");
    },
    space: () => (syncOn ? playSynced() : actionsRef.current.play()),
    play: () => {
      audition.stop();
      layerPlayer.pause();
      const at = stateRef.current.playhead;
      player.toggle(hearing ? toResultTime(at, cuts) : at);
    },
  };
  const actionsRef = useRef(actions);
  actionsRef.current = actions;

  const keysRef = useRef(keys);
  keysRef.current = keys;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const a = actionsRef.current;
      if (e.key === "Escape") return a.clear();
      const combo = comboOf(e);
      const id = combo === null ? null : actionFor(keysRef.current, combo);
      if (id === null) return;
      // in a text box the keys are for typing; in a drop-down only the speed keys still work
      if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) return;
      if (target instanceof HTMLSelectElement && id !== "slower" && id !== "faster") return;
      e.preventDefault();
      // A focused button would also "click" on Space release: drop its focus.
      if (id === "play" && target instanceof HTMLButtonElement) target.blur();
      const run: Record<ShortcutId, () => void> = {
        play: a.space, slower: () => a.faster(false), faster: () => a.faster(true), split: a.split, remove: a.remove,
        copy: a.copy, cut: a.cut, paste: a.paste, undo: a.undo, redo: a.redo, save: a.save, open: a.open,
        toggleLibrary: a.toggleLibrary, loop: a.loop, rename: a.rename, marker: a.marker, nudgeLeft: () => a.nudge(-1), nudgeRight: () => a.nudge(1),
      };
      run[id]();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const used = clips.map((c) => state.sources[c.source]).filter((s) => s !== undefined);
  const exportEstimate =
    used.length === 0
      ? ""
      : `≈ ${formatBytes(
          estimateBytes(
            exportSettings.format,
            timelineDuration(clips) / exportSettings.speed,
            Math.max(...used.map((s) => s.sampleRate)),
            exportSettings.mono || used.every((s) => s.channels === 1) ? 1 : 2,
            LOSSY.includes(exportSettings.format) ? exportSettings.bitrate : null,
          ),
        )}`;
  const sharedGain =
    selectedClips.length > 0 && selectedClips.every((c) => c.gainDb === selectedClips[0]!.gainDb)
      ? selectedClips[0]!.gainDb
      : null;
  const sharedFade = (pick: (c: Clip) => number) =>
    selectedClips.length > 0 && selectedClips.every((c) => pick(c) === pick(selectedClips[0]!)) ? pick(selectedClips[0]!) : null;
  const voiceClips = selectedClips.filter((c) => state.sources[c.source]?.origin);
  const sharedMix =
    voiceClips.length > 0 && voiceClips.every((c) => c.wet === voiceClips[0]!.wet)
      ? Math.round(voiceClips[0]!.wet * 100)
      : null;
  const duration = useMemo(() => timelineDuration(clips), [clips]);
  const sourceList = state.sourceOrder.map((id) => state.sources[id]!);

  return (
    <div
      className="app"
      style={{ gridTemplateColumns: prefs.libraryHidden ? "0 1fr" : `${liveWidth ?? prefs.libraryWidth}px 1fr` }}
    >
      <Toolbar
        playing={player.playing}
        canPlay={clips.length > 0}
        onPlay={actions.play}
        mode={mode}
        canCompare={canCompare}
        onMode={setCompareMode}
        showOriginal={showOriginal}
        onShowOriginal={setShowOriginal}
        playhead={state.playhead}
        duration={duration}
        canSplit={clips.length > 0}
        hasSelection={hasTarget}
        canIsolate={hasTarget}
        canUndo={canUndoState(state)}
        canRedo={canRedoState(state)}
        canFade={hasTarget}
        fadeIn={sharedFade((c) => c.fadeIn ?? 0)}
        fadeOut={sharedFade((c) => c.fadeOut ?? 0)}
        onFade={(edge, seconds) => dispatch({ type: "fade", edge, seconds })}
        gainDb={sharedGain}
        canMix={voiceClips.length > 0}
        mixPercent={sharedMix}
        onMix={(percent) => dispatch({ type: "wet", wet: percent / 100 })}
        locked={hasTasks}
        hasClips={clips.length > 0}
        hasLibrary={state.sourceOrder.length > 0}
        speed={speed}
        onSpeed={setSpeed}
        onSplit={actions.split}
        onDelete={actions.remove}
        onIsolate={askIsolateSelection}
        onSplitAt={() => setSplitDialog(true)}
        canPaste={state.clipboard.length > 0}
        canCombine={selectedClips.length >= 2}
        onCopy={actions.copy}
        onCut={actions.cut}
        onPaste={actions.paste}
        onCombine={combineSelection}
        onUndo={actions.undo}
        onRedo={actions.redo}
        onGain={(db) => dispatch({ type: "gain", db })}
        onZoom={zoom}
        onFit={() => setFitToken((t) => t + 1)}
        onExport={() => setExportOpen(true)}
        onDetails={() => setDetailsOpen(true)}
        onSave={saveProject}
        onOpen={openProject}
        history={history}
        onMenuOpen={refreshMenus}
        onNewProject={newProject}
        onOpenHistory={openHistory}
        onDeleteHistory={deleteHistory}
        libraryHidden={prefs.libraryHidden}
        onToggleLibrary={toggleLibrary}
        onOptions={() => setOptionsOpen(true)}
        splitKey={showCombo(keys.split)}
        looping={looping}
        onMarker={addMarker}
        markerKey={showCombo(keys.marker)}
        onLoop={() => setLooping((on) => !on)}
        loopKey={showCombo(keys.loop)}
        trimming={silence !== null}
        canTrim={clips.length > 0}
        onTrim={() => setSilence((open) => (open ? null : { ...DEFAULT_SILENCE, minSilence: prefs.silenceMin, keep: prefs.silenceKeep }))}
      />
      <Library
        hidden={prefs.libraryHidden}
        width={liveWidth ?? prefs.libraryWidth}
        onResize={setLiveWidth}
        onResized={(width) => {
          setLiveWidth(null);
          updatePrefs({ libraryWidth: width });
        }}
        onHide={toggleLibrary}
        onDetails={setFileDetailsFor}
        onGroup={(id, parent) =>
          attempt(async () => {
            if (!api) return;
            await api.set_group(id, parent);
            dispatch({ type: "setGroup", id, parent });
          })
        }
        canGroupUnder={(id, parent) => canGroup(state, id, parent)}
        sources={sourceList}
        onImport={importAudio}
        onInsert={insertSource}
        onIsolate={askIsolate}
        onExport={exportSource}
        onRemove={removeSource}
        removeBlocker={(id) => taskBlocker(tasks, id) ?? removeBlocker(state, id)}
        playingId={audition.playingId}
        viewingIds={views.map((v) => v.id)}
        onView={toggleView}
        onAudition={auditionSource}
      />
      <main className="stage">
        {silence && trim && (
          <SilenceBar
            settings={silence}
            thresholdDb={trim.thresholdDb}
            scope={trim.scope}
            ready={trim.ready}
            removed={trim.plan.removed}
            total={trim.plan.total}
            cuts={trim.plan.cuts.length}
            onChange={(next) => setSilence({ ...silence, ...next })}
            onApply={() => {
              dispatch({ type: "trimSilence", pieces: trim.plan.pieces });
              notify("info", `Removed ${formatDuration(trim.plan.removed)} of silence (Ctrl+Z puts it back).`);
              setSilence(null);
            }}
            onCancel={() => setSilence(null)}
          />
        )}
        <Timeline
          clips={clips}
          sources={state.sources}
          peaks={peaks}
          selected={state.selected}
          playhead={state.playhead}
          pxPerSec={pxPerSec}
          fitToken={fitToken}
          onZoomTo={(value) => setPxPerSec(clampPps(value))}
          onSeek={(t) => {
            dispatch({ type: "seek", t });
            player.seek(hearing ? toResultTime(t, cuts) : t);
          }}
          onSelect={(id, toggle) => dispatch({ type: "select", id, toggle })}
          onRename={setRenaming}
          markers={markers}
          onMarker={setMarkerEdit}
          onClearSelection={() => dispatch({ type: "clearSelection" })}
          onTrim={(id, edge, value) => dispatch({ type: "trim", id, edge, value })}
          onFade={(id, edge, seconds) => dispatch({ type: "fadeClip", id, edge, seconds })}
          onMove={(id, toIndex) => dispatch({ type: "move", id, toIndex })}
          range={state.range}
          cuts={cuts}
          showOriginal={showOriginal && canCompare}
          onRange={(start, end) => dispatch({ type: "setRange", start, end })}
          trackHeight={liveTrack ?? prefs.trackHeight}
          processing={processing}
        />
        <TrackResizer
          onResize={setLiveTrack}
          onResized={(height) => {
            setLiveTrack(null);
            updatePrefs({ trackHeight: height });
          }}
          onReset={() => updatePrefs({ trackHeight: null })}
        />
        {layerList.length > 0 && (
          <WaveViewer
            layers={layerList}
            peaks={peaks}
            layout={layout}
            onLayout={setLayout}
            transport={transport}
            sync={{
              on: syncOn,
              onToggle: toggleSync,
              heard: heardNow,
              onHear: setHear,
              onOffset: (id, seconds) => setOffsets({ ...offsets, [id]: Math.max(0, Number.isFinite(seconds) ? seconds : 0) }),
              onPlayPause: playSynced,
            }}
            onRemove={toggleView}
            onClose={() => {
              layerPlayer.pause();
              setSync(false);
              setViews([]);
            }}
          />
        )}
        <p className="hint muted">
          Click the ruler to place the playhead · <kbd>{showCombo(keys.play)}</kbd> play · <kbd>{showCombo(keys.slower)}</kbd>/<kbd>{showCombo(keys.faster)}</kbd>{" "}
          slower/faster · <kbd>{showCombo(keys.split)}</kbd> split · <kbd>{showCombo(keys.copy)}</kbd>/<kbd>{showCombo(keys.cut)}</kbd>/<kbd>{showCombo(keys.paste)}</kbd>{" "}
          copy, cut, paste · <kbd>{showCombo(keys.remove)}</kbd> delete · <kbd>{showCombo(keys.nudgeLeft)}</kbd>/<kbd>{showCombo(keys.nudgeRight)}</kbd> or drag to reorder ·{" "}
          <kbd>Ctrl</kbd>+wheel zoom
        </p>
      </main>
      <footer className="status">
        <span className="muted hardware">
          {hardware === null
            ? "Starting engine…"
            : hardware.device === "cuda"
              ? `GPU · ${hardware.name}`
              : choosing
                ? "CPU · isolating runs on the processor and takes a while. With an NVIDIA graphics card it is much faster: see Options."
                : "CPU · isolating long recordings can take a while"}
        </span>
        {hasTasks && <TasksBar tasks={tasks} onCancel={cancelTask} />}
      </footer>
      {markerEdit !== null && markers[markerEdit] && (
        <RenameDialog
          heading="Marker"
          fallback="Marker"
          value={markers[markerEdit]!.name}
          hint={`At ${formatTime(markers[markerEdit]!.time)}. In MP3 and M4A exports each marker starts a chapter.`}
          onSave={(name) => {
            changeMarkers(markers.map((m, i) => (i === markerEdit ? { ...m, name: name.trim() } : m)));
            setMarkerEdit(null);
          }}
          onDelete={() => {
            changeMarkers(markers.filter((_, i) => i !== markerEdit));
            setMarkerEdit(null);
          }}
          onClose={() => setMarkerEdit(null)}
        />
      )}
      {renaming && clips.some((c) => c.id === renaming) && (
        <RenameDialog
          fallback={state.sources[clips.find((c) => c.id === renaming)!.source]?.name ?? "clip"}
          value={clips.find((c) => c.id === renaming)!.name ?? ""}
          onSave={(name) => {
            dispatch({ type: "rename", id: renaming, name });
            setRenaming(null);
          }}
          onClose={() => setRenaming(null)}
        />
      )}
      {splitDialog && (
        <SplitDialog
          duration={duration}
          playhead={state.playhead}
          onCancel={() => setSplitDialog(false)}
          onApply={(times) => {
            dispatch({ type: "splitAtTimes", times });
            setSplitDialog(false);
          }}
        />
      )}
      {optionsOpen && api && (
        <OptionsDialog
          api={api}
          job={downloadTask}
          onInstall={installGpu}
          onRestart={restartApp}
          prefs={prefs}
          onPrefs={updatePrefs}
          exportSettings={exportSettings}
          onExportSettings={(next) => {
            setExportSettings(next);
            updatePrefs(prefsFromSettings(next));
          }}
          onCancelJob={() => downloadTask && cancelTask(downloadTask.id)}
          onClose={() => setOptionsOpen(false)}
        />
      )}
      {modelsOpen && api && (
        <ModelsDialog
          api={api}
          methods={methods}
          sources={sourceList}
          job={benchmarkTask}
          onTest={testModel}
          onCancelJob={() => benchmarkTask && cancelTask(benchmarkTask.id)}
          onRescan={refreshMethods}
          onMethods={setMethods}
          onClose={() => setModelsOpen(false)}
        />
      )}
      {choosing && !modelsOpen && methods.length > 0 && (
        <IsolateDialog
          methods={methods}
          target={choosing.target}
          seconds={choosing.seconds}
          hardware={hardware}
          initial={lastMethod()}
          onRun={choosing.run}
          onCompare={choosing.compare}
          onCancel={() => setChoosing(null)}
          onModels={() => setModelsOpen(true)}
        />
      )}
      {dragging && (
        <div className="drop-overlay" aria-hidden="true">
          Drop audio files to import them
        </div>
      )}
      {exportOpen && (
        <ExportDialog
          settings={exportSettings}
          presets={exportPresets}
          onChange={(next) => {
            formatChosen.current = true;
            setExportSettings(next);
          }}
          hasClips={clips.length > 0}
          libraryCount={state.sourceOrder.length}
          estimate={exportEstimate}
          reading={reading && reading.clips === clips ? reading.value : null}
          measuring={tasks.some((t) => t.kind === "measure")}
          onMeasure={measureLoudness}
          metadata={metadata}
          markerCount={markers.length}
          onDetails={() => setDetailsOpen(true)}
          covered={detailsOpen}
          onExport={startExport}
          onClose={() => setExportOpen(false)}
        />
      )}
      {detailsOpen && (
        <DetailsDialog
          heading="Details for the exported file"
          intro={
            <>
              Written into the file by Export (title, artist and so on show up in players and on devices).
              {metadata.from && (
                <>
                  {" "}
                  They were taken from <b>{metadata.from}</b>.
                </>
              )}{" "}
              To change what a file itself says, use the tag button on its row in the library.
            </>
          }
          fields={metadata.fields}
          cover={metadata.cover}
          onChooseCover={() => changeDetails((a) => a.choose_cover())}
          onRemoveCover={() => changeDetails((a) => a.remove_cover())}
          extra={<TakeFrom sources={sourceList} onTake={(id) => changeDetails((a) => a.metadata_from(id))} />}
          onClose={closeDetails}
          actions={(draft) => (
            <>
              <span className="spacer" />
              <button type="button" className="btn" onClick={closeDetails}>
                Cancel
              </button>
              <button
                type="button"
                className="btn primary"
                onClick={() => {
                  void changeDetails((a) => a.set_metadata(draft));
                  closeDetails();
                }}
              >
                Save
              </button>
            </>
          )}
        />
      )}
      {fileDetailsFor && api && state.sources[fileDetailsFor] && (
        <FileDetails
          api={api}
          source={state.sources[fileDetailsFor]!}
          blocked={taskBlocker(tasks, fileDetailsFor) ?? (hasTasks ? "Wait for the running tasks to finish (or cancel them) before changing a file." : null)}
          onWritten={(source, details) => {
            dispatch({ type: "sourcesAdded", sources: [source] });
            setMetadata(details);
          }}
          onUsed={(details) => {
            setMetadata(details);
            setMetaDirty(true);
          }}
          onError={reportTaskError}
          onClose={closeFileDetails}
        />
      )}
      {recovery && <RecoveryDialog entry={recovery} onRestore={restoreRecovery} onDismiss={() => setRecovery(null)} />}
      {missing && (
        <Relink missing={missing} busy={false} onLocate={locateMissing} onCancel={() => setMissing(null)} />
      )}
      {notice && (
        <div className={`notice ${notice.kind}`} role={notice.kind === "error" ? "alert" : "status"}>
          <span>{notice.text}</span>
          <button type="button" className="btn icon" aria-label="Dismiss message" onClick={() => setNotice(null)}>
            <Icon name="close" size={16} />
          </button>
        </div>
      )}
    </div>
  );
}
