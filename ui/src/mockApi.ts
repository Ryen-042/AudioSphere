/** Dev-only stand-in for the engine, so the UI can be run in a plain browser. */
import type { Api, Prefs } from "./api.ts";
import type { ClipDto, Marker, Metadata, GpuStatus, Hardware, IsolationMethod, JobState, Source } from "./types.ts";

let nextSource = 1;
const sources = new Map<string, Source>();
const jobs = new Map<string, { started: number; seconds: number; kind: JobState["kind"]; cancelled: boolean; result: unknown }>();
let nextJob = 1;

const builtIn = { custom: false, problem: null };
const methods: IsolationMethod[] = [
  {
    ...builtIn, id: "clean-voice", name: "Clean voice", summary: "Keeps the main speaker, removes everything else.",
    does: "Treats everything except the foreground voice as noise.", pros: ["Made for speech"],
    cons: ["Removes a singer too"], cpuSecondsPerSecond: 9.7, outputs: ["voice", "background"],
  },
  {
    ...builtIn, id: "separate-best", name: "Separate vocals – best quality", summary: "Splits a song into the singer and the music.",
    does: "A stem-separation model trained on songs.", pros: ["Best separation"],
    cons: ["Large model file"], cpuSecondsPerSecond: 4.9, outputs: ["vocals", "music"],
  },
  {
    ...builtIn, id: "separate-fast", name: "Separate vocals – faster", summary: "Splits a song into the singer and the music.",
    does: "A smaller stem-separation model.", pros: ["Faster"],
    cons: ["Slightly less clean"], cpuSecondsPerSecond: 2.9, outputs: ["vocals", "music"],
  },
];
methods.push({
  id: "custom:my-model.onnx", name: "Custom – my-model", summary: "A model you added (my-model.onnx); not tested yet.",
  does: "A stem-separation model from the models folder.", pros: [],
  cons: ["Not tested yet: its speed is unknown and it may not work in this app"],
  cpuSecondsPerSecond: null, outputs: ["vocals", "music"], custom: true, problem: null,
});
let gpuInstalled = false;
const gpuState = (): GpuStatus => ({
  card: "NVIDIA GeForce RTX 4090", driver: "610.88", cudaVersion: "13.4", supported: true, reason: null,
  installed: gpuInstalled, working: gpuInstalled, cuda: gpuInstalled ? true : null, device: gpuInstalled ? "NVIDIA GeForce RTX 4090" : null,
  useGpu: true, active: false, needsRestart: gpuInstalled,
  downloadsPath: "C:\\Users\\you\\AppData\\Local\\AudioSphere\\gpu\\downloads", runtimePath: "C:\\runtime",
  files: [
    { name: "torch-2.15.0+cu132-cp312-cp312-win_amd64.whl", sizeMb: 2108, present: gpuInstalled },
    { name: "onnxruntime_gpu-1.32.0-cp312-cp312-win_amd64.whl", sizeMb: 158, present: gpuInstalled },
  ],
  downloadMb: gpuInstalled ? 0 : 2300, neededMb: gpuInstalled ? 3100 : 5400, installedMb: 3100, freeMb: 30000,
});
let markers: Marker[] = [];
const prefs: Prefs = {
  autosave: true, historyLimit: 20, libraryWidth: 320, libraryHidden: false, trackHeight: null,
  exportPreset: "custom", exportFormat: "wav", exportSpeed: 1, exportLoudness: null, exportMono: false, exportBitrate: null, exportDetails: true,
  theme: "system", isolateMethod: "", silenceMin: 0.4, silenceKeep: 0.15, shortcuts: {},
};
const details: Metadata = {
  fields: { title: "Episode 12", artist: "The Host", album: "Season 2", albumArtist: "", year: "2026", track: "3", genre: "Speech", comment: "" },
  cover: null,
  from: "interview.wav",
};
const shortOf = (method: string): string => ({ "clean-voice": "Voice Isolator", "separate-best": "RoFormer", "separate-fast": "MDX-Net" })[method] ?? method;
/** The two output names; compared methods carry their short name. */
const labelsOf = (method: string, compare?: boolean): [string, string] => {
  const [wanted, removed] = outputsOf(method);
  return compare ? [`${wanted} · ${shortOf(method)}`, `${removed} · ${shortOf(method)}`] : [wanted, removed];
};
const outputsOf = (method: string) => methods.find((m) => m.id === method)?.outputs ?? methods[0]!.outputs;

function makeSource(name: string, duration: number, channels = 2, origin: string | null = null, generated = false, madeFrom: string | null = origin): Source {
  const source: Source = { id: `s${nextSource++}`, name, duration, sampleRate: 48000, channels, origin, madeFrom, originOffset: 0, generated, details: generated ? null : "Episode 12 — The Host" };
  sources.set(source.id, source);
  return source;
}

/** A real (quiet sine) WAV so the player is exercised without the engine. */
function sineWavUrl(seconds: number, hz: number): string {
  const rate = 8000;
  const frames = Math.max(1, Math.round(seconds * rate));
  const buffer = new ArrayBuffer(44 + frames * 2);
  const view = new DataView(buffer);
  const text = (at: number, s: string) => [...s].forEach((c, i) => view.setUint8(at + i, c.charCodeAt(0)));
  text(0, "RIFF"); view.setUint32(4, 36 + frames * 2, true); text(8, "WAVE"); text(12, "fmt ");
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, rate, true); view.setUint32(28, rate * 2, true); view.setUint16(32, 2, true);
  view.setUint16(34, 16, true); text(36, "data"); view.setUint32(40, frames * 2, true);
  for (let i = 0; i < frames; i++) view.setInt16(44 + i * 2, Math.sin((2 * Math.PI * hz * i) / rate) * 3000, true);
  return URL.createObjectURL(new Blob([buffer], { type: "audio/wav" }));
}

/** Model jobs run one after another (the real engine queues them); other jobs start at once. */
let modelFree = 0;
const startsAt = (kind: string, seconds: number): number => {
  if (kind !== "isolate" && kind !== "benchmark") return Date.now();
  const start = Math.max(Date.now(), modelFree);
  modelFree = start + seconds * 1000;
  return start;
};

/** A small red square as a stand-in for a chosen cover. */
const coverPicture =
  "data:image/svg+xml;utf8," + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200"><rect width="200" height="200" fill="#c0392b"/><text x="100" y="112" font-size="28" text-anchor="middle" fill="white">cover</text></svg>');

const delay = <T,>(value: T, ms = 60) => new Promise<T>((resolve) => setTimeout(() => resolve(value), ms));

export const mockApi: Api = {
  hardware: () => delay<Hardware>({ device: "cpu", name: "CPU" }),

  set_preview(clips: ClipDto[], mode) {
    const seconds = clips.reduce((sum, c) => sum + (c.end - c.start), 0);
    return delay(sineWavUrl(seconds, mode === "original" ? 220 : 440), 20);
  },

  import_audio: () =>
    delay({
      sources: [makeSource("interview.wav", 42.5), makeSource("intro-music.mp3", 18.2)],
      errors: [],
    }),

  get_peaks(id) {
    const duration = sources.get(id)?.duration ?? 1;
    const seed = Number(id.slice(1)) * 1.7;
    const out: number[] = [];
    for (let i = 0; i < duration * 100; i++) {
      const t = i / 100;
      const envelope = 0.12 + 0.7 * Math.abs(Math.sin(t * 2.3 + seed)) * Math.abs(Math.sin(t * 0.41 + seed * 2));
      const jitter = 0.75 + 0.25 * Math.sin(i * 12.9898);
      out.push(-envelope * jitter, envelope * (1.05 - 0.2 * Math.abs(Math.sin(i * 4.1))));
    }
    return delay(out);
  },

  get_job(id) {
    const job = jobs.get(id);
    if (!job) return Promise.reject(new Error(`Unknown job ${id}`));
    const waiting = !job.cancelled && Date.now() < job.started;
    const progress = waiting ? 0 : Math.min((Date.now() - job.started) / (job.seconds * 1000), 1);
    const status: JobState["status"] = job.cancelled ? "cancelled" : waiting ? "queued" : progress >= 1 ? "done" : "running";
    const ahead = [...jobs.values()].filter((j) => j !== job && !j.cancelled && j.started > Date.now() && j.started < job.started).length;
    return delay({
      id,
      kind: job.kind,
      status,
      stage: waiting ? "Waiting" : job.kind === "isolate" ? "Isolating" : job.kind === "benchmark" ? "Testing" : "Exporting",
      progress,
      etaSeconds: progress > 0.05 ? (job.seconds * (1 - progress)) : null,
      error: null,
      result: status === "done" ? job.result : null,
      ...(waiting ? { queuePosition: ahead + 1 } : {}),
    }, 10);
  },

  async get_jobs(ids) {
    return Promise.all(ids.map((id) => this.get_job(id)));
  },

  cancel_job(id) {
    const job = jobs.get(id);
    if (job) job.cancelled = true;
    return delay(undefined);
  },

  get_metadata: () => delay({ ...details, fields: { ...details.fields } }),
  set_metadata(fields) {
    details.fields = { ...fields };
    return delay({ ...details, fields: { ...details.fields } });
  },
  choose_cover() {
    details.cover = coverPicture;
    return delay({ ...details, fields: { ...details.fields } });
  },
  remove_cover() {
    details.cover = null;
    return delay({ ...details, fields: { ...details.fields } });
  },
  metadata_from(sourceId) {
    details.from = sources.get(sourceId)?.name ?? null;
    return delay({ ...details, fields: { ...details.fields } });
  },
  async file_details(sourceId) {
    return { name: sources.get(sourceId)?.name ?? "file", fields: { ...details.fields }, cover: details.cover, writable: true, reason: null };
  },
  choose_picture: () => delay<string | null>(coverPicture),
  async write_file_details(sourceId, fields, cover) {
    details.fields = { ...fields };
    details.cover = cover === "keep" ? details.cover : cover;
    const source = sources.get(sourceId)!;
    source.details = [fields.title, fields.artist].filter(Boolean).join(" — ") || null;
    return { saved: true as const, file: await this.file_details(sourceId), metadata: { ...details, fields: { ...details.fields } }, source: { ...source } };
  },
  async use_file_details(_sourceId, fields) {
    details.fields = { ...fields };
    return { ...details, fields: { ...details.fields } };
  },
  export_presets: () => delay([
    { id: "podcast", name: "Podcast", description: "MP3 at -16 LUFS: the usual level for podcasts.", format: "mp3" as const, loudness: -16, mono: false, bitrate: null },
    { id: "voice", name: "Voice, small file", description: "Mono MP3 at 64 kbps and -16 LUFS: speech in a small file.", format: "mp3" as const, loudness: -16, mono: true, bitrate: "64k" },
    { id: "streaming", name: "Streaming", description: "M4A at -14 LUFS: the level music and video services aim for.", format: "m4a" as const, loudness: -14, mono: false, bitrate: null },
    { id: "archive", name: "Archive (lossless)", description: "FLAC with the level left as it is.", format: "flac" as const, loudness: null, mono: false, bitrate: null },
  ]),
  export_library(sourceIds) {
    const id = `j${nextJob++}`;
    jobs.set(id, { started: Date.now(), seconds: 3, kind: "export", cancelled: false, result: { folder: "C:\\Users\\you\\Music", done: sourceIds.length, failed: [] } });
    return delay(id);
  },
  measure_loudness() {
    const id = `j${nextJob++}`;
    jobs.set(id, { started: Date.now(), seconds: 2, kind: "measure", cancelled: false, result: { integrated: -21.3, truePeak: -2.1, range: 6.4 } });
    return delay(id);
  },
  export_source(sourceId: string, format, speed) {
    return this.export_audio([{ source: sourceId, start: 0, end: 1, gainDb: 0, wet: 1 }], format, speed);
  },

  export_audio(_clips: ClipDto[], format) {
    const id = `j${nextJob++}`;
    jobs.set(id, { started: Date.now(), seconds: 2, kind: "export", cancelled: false, result: { path: `C:\\Users\\you\\Music\\AudioSphere export.${format}` } });
    return delay(id);
  },

  combine_clips(clips) {
    const id = `j${nextJob++}`;
    const length = clips.reduce((sum, c) => sum + (c.end - c.start), 0);
    jobs.set(id, {
      started: Date.now(), seconds: 2, kind: "combine", cancelled: false,
      result: { source: makeSource("Combined 1", length, 1, null, true) },
    });
    return delay(id);
  },

  isolation_methods: () => delay(methods.map((m) => ({ ...m }))),

  gpu_status: () => delay(gpuState()),
  gpu_install() {
    const id = `j${nextJob++}`;
    jobs.set(id, { started: Date.now(), seconds: 3, kind: "download", cancelled: false, result: { found: { cuda: true } } });
    gpuInstalled = true;
    return delay(id);
  },
  gpu_set_enabled: () => delay(undefined),
  gpu_remove() { gpuInstalled = false; return delay(undefined); },
  gpu_delete_downloads: () => delay(undefined),
  open_gpu_downloads: () => delay(undefined),
  restart_app: () => delay(undefined),
  remove_source: () => delay(undefined),
  set_dirty: () => delay(undefined),
  autosave: () => delay(undefined),
  recovery_info: () => delay(null),
  history: () => delay([
    { id: "20261129-101500-aaaaaa", title: "Shakira, Burna Boy - Dai Dai (Official Video).mp3", modified: Date.now() / 1000 - 3600, dirty: true, saved: false, file: null },
    { id: "20261128-170000-bbbbbb", title: "interview.wav", modified: Date.now() / 1000 - 90000, dirty: false, saved: true, file: "Episode 12" },
  ]),
  open_history: () => delay(null),
  delete_history: () => delay(undefined),
  clear_history: () => delay(undefined),
  new_project: () => delay(true),
  get_prefs: () => delay({ ...prefs }),
  set_prefs(changes) {
    Object.assign(prefs, changes);
    return delay({ ...prefs });
  },
  set_group(sourceId, parentId) {
    const source = sources.get(sourceId);
    if (source) source.madeFrom = parentId;
    return delay(undefined);
  },

  models_folder: () => delay("C:\\AudioSphere\\models\\separation"),
  open_models_folder: () => delay(undefined),
  get_markers: () => delay(markers.map((m) => ({ ...m }))),
  set_markers(next) {
    markers = next.map((m) => ({ ...m })).sort((a, b) => a.time - b.time);
    return delay(markers.map((m) => ({ ...m })));
  },
  data_folder: () => delay("C:\Users\you\AppData\Local\AudioSphere"),
  open_data_folder: () => delay(undefined),

  benchmark_model(_sourceId, method) {
    const id = `j${nextJob++}`;
    const target = methods.find((m) => m.id === method);
    if (target) {
      Object.assign(target, {
        name: "Custom – my-model", cpuSecondsPerSecond: 3.4,
        summary: "A model you added (my-model.onnx): splits a song into vocals and music.",
        pros: ["Faster than best quality (3.4 vs 4.9 s per second of audio)", "Small model file (64 MB)"],
        cons: ["Separation quality is not rated by the app: listen to the result first"],
      });
    }
    jobs.set(id, { started: startsAt("benchmark", 3), seconds: 3, kind: "benchmark", cancelled: false, result: { methods: methods.map((m) => ({ ...m })) } });
    return delay(id);
  },

  description_prompt: (method) => delay(`(mock prompt for ${method})`),

  apply_description(method, reply) {
    const target = methods.find((m) => m.id === method);
    if (!target) return Promise.reject(new Error("Unknown isolation method."));
    if (!reply.includes("{")) return Promise.reject(new Error("There is no JSON in that text. Paste the AI's whole reply."));
    Object.assign(target, { name: "Custom – from AI" });
    return delay(methods.map((m) => ({ ...m })));
  },

  preview_layers: (_layers, duration) => delay(sineWavUrl(duration, 330), 20),

  preview_source(sourceId) {
    return delay(sineWavUrl(sources.get(sourceId)?.duration ?? 2, 330), 20);
  },

  isolate_parts(parts, method, compare) {
    const [wanted, removed] = labelsOf(method, compare);
    const id = `j${nextJob++}`;
    const made = parts.map((part) => {
      const name = sources.get(part.source)?.name ?? "audio";
      const length = part.end - part.start;
      return {
        voice: makeSource(`${name} [part] (${wanted})`, length, 1, part.source, true),
        background: makeSource(`${name} [part] (${removed})`, length, 1, null, true, part.source),
      };
    });
    jobs.set(id, { started: startsAt("isolate", 4), seconds: 4, kind: "isolate", cancelled: false, result: { parts: made } });
    return delay(id);
  },

  isolate(sourceId, method, compare) {
    const [wanted, removed] = labelsOf(method, compare);
    const source = sources.get(sourceId);
    const id = `j${nextJob++}`;
    const result = {
      voice: makeSource(`${source?.name ?? "audio"} (${wanted})`, source?.duration ?? 1, 1, sourceId, true),
      background: makeSource(`${source?.name ?? "audio"} (${removed})`, source?.duration ?? 1, 1, null, true, sourceId),
    };
    jobs.set(id, { started: startsAt("isolate", 6), seconds: 6, kind: "isolate", cancelled: false, result });
    return delay(id);
  },

  save_project: () => delay("C:\\Users\\you\\Documents\\Untitled.asproj"),
  open_project: () => delay(null),
  relink: () => delay({ missing: [] }),
};
