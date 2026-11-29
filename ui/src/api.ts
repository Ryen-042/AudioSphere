/** Typed access to the Python engine exposed by pywebview (`window.pywebview.api`). */
import type { ClipDto, Format, GpuStatus, Hardware, IsolationMethod, JobState, OpenResult, PreviewMode, Source } from "./types.ts";

/** One automatic copy of the work: the first imported file's name and when it was last edited (seconds since 1970). */
export interface HistoryEntry {
  id: string;
  title: string;
  modified: number;
  clean: boolean;
}

export interface RecentProject {
  name: string;
  folder: string;
  modified: number;
}

export interface Api {
  hardware(): Promise<Hardware>;
  /** Publishes the timeline; resolves to the URL of a seekable WAV that plays it. */
  set_preview(clips: ClipDto[], mode: PreviewMode): Promise<string>;
  import_audio(): Promise<{ sources: Source[]; errors: string[] }>;
  get_peaks(sourceId: string): Promise<number[]>;
  get_job(jobId: string): Promise<JobState>;
  cancel_job(jobId: string): Promise<void>;
  /** Resolves to a job id, or null if the user dismissed the save dialog. */
  export_audio(clips: ClipDto[], format: Format, speed: number): Promise<string | null>;
  /** Exports one whole file without putting it on the timeline; like export_audio. */
  export_source(sourceId: string, format: Format, speed: number): Promise<string | null>;
  /** The isolation methods on offer, with what each does and how fast it is. */
  isolation_methods(): Promise<IsolationMethod[]>;
  isolate(sourceId: string, method: string): Promise<string>;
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
  /** Keeps an automatic copy of the timeline. */
  autosave(clips: ClipDto[]): Promise<void>;
  /** The newest automatic copy that was left unsaved, to offer at start-up. */
  recovery_info(): Promise<HistoryEntry | null>;
  /** Every automatic copy, newest first. */
  history(): Promise<HistoryEntry[]>;
  /** Opens a copy (null if the person declined losing unsaved edits). It stays in the history. */
  restore_history(id: string): Promise<OpenResult | null>;
  delete_history(id: string): Promise<void>;
  /** The timeline was saved, replaced or emptied: its copy is kept but not offered at start-up. */
  end_session(): Promise<void>;
  /** The projects opened or saved last, newest first. */
  recent_projects(): Promise<RecentProject[]>;
  open_recent(index: number): Promise<OpenResult | null>;
  /** The folder to copy extra isolation models into. */
  models_folder(): Promise<string>;
  open_models_folder(): Promise<void>;
  /** Tests a custom model on a library file; the job result is BenchmarkResult. */
  benchmark_model(sourceId: string, method: string): Promise<string>;
  /** Text to paste into an AI chat so it writes the model's description. */
  description_prompt(method: string): Promise<string>;
  /** Uses an AI chat's reply as the model's description; resolves to the new methods list. */
  apply_description(method: string, reply: string): Promise<IsolationMethod[]>;
  /** Renders clips into one new library file; the job result is CombineResult. */
  combine_clips(clips: ClipDto[]): Promise<string>;
  /** Isolates only these ranges (source seconds); the job result is IsolatePartsResult. */
  isolate_parts(parts: { source: string; start: number; end: number }[], method: string): Promise<string>;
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
