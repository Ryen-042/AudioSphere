/** Typed access to the Python engine exposed by pywebview (`window.pywebview.api`). */
import type { ClipDto, ExportOptions, ExportPreset, Format, FileDetailsInfo, GpuStatus, Marker, MetaKey, Metadata, Hardware, IsolationMethod, JobState, OpenResult, PreviewMode, Source } from "./types.ts";

/** A project in the history: the first imported file's name, when it was last edited (seconds since 1970),
 * whether it has edits that are not in its saved file, and that file's name if it was saved. */
export interface HistoryEntry {
  id: string;
  title: string;
  modified: number;
  dirty: boolean;
  saved: boolean;
  file: string | null;
}

/** What the person can change; the engine checks every value. */
export interface Prefs {
  autosave: boolean;
  historyLimit: number;
  libraryWidth: number;
  libraryHidden: boolean;
  /** Height in px of the main waveform; null fills the space the window leaves. */
  trackHeight: number | null;
  /** The export dialog's last choices. */
  exportPreset: string;
  exportFormat: Format;
  exportSpeed: number;
  exportLoudness: number | null;
  exportMono: boolean;
  exportDetails: boolean;
  exportBitrate: string | null;
  theme: "system" | "dark" | "light";
  /** The isolation method the Isolate dialog opens on ("" = none yet). */
  isolateMethod: string;
  /** The silence trimmer's starting values, in seconds. */
  silenceMin: number;
  silenceKeep: number;
  /** Shortcut keys the person changed (action -> "Ctrl+K"); the rest keep their defaults. */
  shortcuts: Record<string, string>;
}

export interface Api {
  hardware(): Promise<Hardware>;
  /** Publishes the timeline; resolves to the URL of a seekable WAV that plays it. */
  set_preview(clips: ClipDto[], mode: PreviewMode): Promise<string>;
  import_audio(): Promise<{ sources: Source[]; errors: string[] }>;
  get_peaks(sourceId: string): Promise<number[]>;
  get_job(jobId: string): Promise<JobState>;
  /** Several jobs at once (ones the engine does not know are left out). */
  get_jobs(jobIds: string[]): Promise<JobState[]>;
  cancel_job(jobId: string): Promise<void>;
  /** Resolves to a job id, or null if the user dismissed the save dialog. */
  export_presets(): Promise<ExportPreset[]>;
  /** The details an export writes into the file (title, artist, cover...). The first imported file's are taken over. */
  get_metadata(): Promise<Metadata>;
  set_metadata(fields: Record<MetaKey, string>): Promise<Metadata>;
  /** Asks for a picture and makes it the cover. */
  choose_cover(): Promise<Metadata>;
  remove_cover(): Promise<Metadata>;
  /** Takes a library file's details (a file made by Isolate: its original's). */
  metadata_from(sourceId: string): Promise<Metadata>;
  /** The details written in an imported file. */
  file_details(sourceId: string): Promise<FileDetailsInfo>;
  /** Asks for a picture and returns it as a small JPEG to show (null if cancelled); nothing is changed yet. */
  choose_picture(): Promise<string | null>;
  /** Writes the details into the imported file itself, after asking. cover: "keep", null to remove, or a picture from choose_picture. */
  write_file_details(sourceId: string, fields: Record<MetaKey, string>, cover: string | null): Promise<{ saved: false } | { saved: true; file: FileDetailsInfo; metadata: Metadata; source: Source }>;
  /** Makes these details the project's (what exports write); the file is not touched. */
  use_file_details(sourceId: string, fields: Record<MetaKey, string>, cover: string | null): Promise<Metadata>;
  export_audio(clips: ClipDto[], format: Format, speed: number, options?: ExportOptions): Promise<string | null>;
  /** Exports one whole file without putting it on the timeline; like export_audio. */
  export_source(sourceId: string, format: Format, speed: number, options?: ExportOptions): Promise<string | null>;
  /** Exports each file as its own file in a folder the person picks (null if the dialog was cancelled). The job result is {folder, done, failed}. */
  export_library(sourceIds: string[], format: Format, speed: number, options?: ExportOptions): Promise<string | null>;
  /** Measures how loud the timeline is when exported; the job result is a LoudnessReading. */
  measure_loudness(clips: ClipDto[], speed: number, options?: Partial<ExportOptions>): Promise<string>;
  /** The isolation methods on offer, with what each does and how fast it is. */
  isolation_methods(): Promise<IsolationMethod[]>;
  /** `compare`: the results' names carry the method's short name, so several methods can be told apart. */
  isolate(sourceId: string, method: string, compare?: boolean): Promise<string>;
  gpu_status(): Promise<GpuStatus>;
  /** Downloads what is missing and installs the GPU files; the job result is {found}. */
  gpu_install(): Promise<string>;
  gpu_set_enabled(enabled: boolean): Promise<void>;
  gpu_remove(): Promise<void>;
  gpu_delete_downloads(): Promise<void>;
  open_gpu_downloads(): Promise<void>;
  restart_app(): Promise<void>;
  remove_source(sourceId: string): Promise<void>;
  /** Tells the engine whether the timeline has unsaved edits (it asks before closing or opening over them). */
  set_dirty(dirty: boolean): Promise<void>;
  /** Updates this project's entry in the history (created on the first call; does nothing when autosave is off). */
  autosave(clips: ClipDto[]): Promise<void>;
  /** The newest project, if it was left with unsaved edits and not offered yet. */
  recovery_info(): Promise<HistoryEntry | null>;
  /** The projects, newest first. */
  history(): Promise<HistoryEntry[]>;
  /** Opens a project from the history and carries on with it (null if the person declined losing unsaved edits). */
  open_history(id: string): Promise<OpenResult | null>;
  /** Deletes the autosaved copy only: a saved file and the audio stay. */
  delete_history(id: string): Promise<void>;
  clear_history(): Promise<void>;
  /** Empties the engine's library for a new project; false if the person declined losing unsaved edits. */
  new_project(): Promise<boolean>;
  get_prefs(): Promise<Prefs>;
  set_prefs(changes: Partial<Prefs>): Promise<Prefs>;
  /** Puts a library file under another (a group), or on its own with null. */
  set_group(sourceId: string, parentId: string | null): Promise<void>;
  /** The folder to copy extra isolation models into. */
  models_folder(): Promise<string>;
  open_models_folder(): Promise<void>;
  get_markers(): Promise<Marker[]>;
  /** Replaces the markers; returns them sorted and checked. */
  set_markers(markers: Marker[]): Promise<Marker[]>;
  data_folder(): Promise<string>;
  open_data_folder(): Promise<void>;
  /** Tests a custom model on a library file; the job result is BenchmarkResult. */
  benchmark_model(sourceId: string, method: string): Promise<string>;
  /** Text to paste into an AI chat so it writes the model's description. */
  description_prompt(method: string): Promise<string>;
  /** Uses an AI chat's reply as the model's description; resolves to the new methods list. */
  apply_description(method: string, reply: string): Promise<IsolationMethod[]>;
  /** Renders clips into one new library file; the job result is CombineResult. */
  combine_clips(clips: ClipDto[]): Promise<string>;
  /** Isolates only these ranges (source seconds); the job result is IsolatePartsResult. */
  isolate_parts(parts: { source: string; start: number; end: number }[], method: string, compare?: boolean): Promise<string>;
  /** URL that plays several whole files added together, each starting `offset` seconds late. */
  preview_layers(layers: { source: string; offset: number }[], duration: number): Promise<string>;
  /** URL that plays one whole file, for auditioning it from the library. */
  preview_source(sourceId: string): Promise<string>;
  save_project(clips: ClipDto[]): Promise<string | null>;
  open_project(): Promise<OpenResult | null>;
  /** Asks where a missing file went; resolves like open_project. */
  relink(sourceId: string): Promise<OpenResult>;
}

declare global {
  interface Window {
    pywebview?: { api: Api };
  }
}

async function resolveApi(): Promise<Api> {
  if (window.pywebview?.api) return window.pywebview.api;
  const ready = new Promise<Api>((resolve) =>
    window.addEventListener("pywebviewready", () => resolve(window.pywebview!.api), {
      once: true,
    }),
  );
  if (import.meta.env.DEV) {
    // Opened in a plain browser (npm run dev): fall back to the mock engine.
    const timeout = new Promise<null>((resolve) => setTimeout(() => resolve(null), 800));
    const real = await Promise.race([ready, timeout]);
    return real ?? (await import("./mockApi.ts")).mockApi;
  }
  return ready;
}

let cached: Promise<Api> | undefined;
export const getApi = (): Promise<Api> => (cached ??= resolveApi());

/** A readable message from whatever a failed bridge call rejected with. */
export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  if (error && typeof error === "object" && "message" in error) {
    return String((error as { message: unknown }).message);
  }
  return "Something went wrong.";
}
