/** An imported audio file (the engine owns its path; the UI only has the id). */
export interface Source {
  id: string;
  name: string;
  duration: number;
  sampleRate: number;
  channels: number;
  /** For an isolated voice: the source it was made from (the A side of A/B). */
  origin: string | null;
  /** The file Isolate made this from (a voice and its background both have one); used to group the library. */
  madeFrom?: string | null;
  /** What an imported file's title and artist say ("Title — Artist"), if it has any. */
  details?: string | null;
  /** For an isolated part: seconds into the origin where this file starts (0 if it is the whole file). */
  originOffset?: number;
  /** Made by AudioSphere (isolation output) rather than imported. */
  generated: boolean;
}

/** "processed" plays the timeline as exported; "original" swaps each
 * isolated voice back for the file it came from. */
export type PreviewMode = "processed" | "original";

/** One piece of the single-track timeline: a range of a source, with gain. */
export interface Clip {
  id: string;
  source: string;
  start: number;
  end: number;
  gainDb: number;
  /** Share of an isolated voice in the mix, 0..1 (the rest is the original). */
  wet: number;
  /** Fades at the clip's own edges, in seconds (absent or 0 = none). */
  fadeIn?: number;
  fadeOut?: number;
  /** A name the person gave this clip (shown instead of the file's). */
  name?: string;
}

/** What the engine receives: a clip without the UI-only id. */
export type ClipDto = Omit<Clip, "id">;

/** What the export dialog sets. */
export interface ExportSettings {
  /** "custom", or the id of a ready-made preset the settings came from. */
  preset: string;
  format: Format;
  /** Times normal; the file plays this much faster at the same pitch. */
  speed: number;
  /** LUFS to bring the file to, or null to leave the level. */
  loudness: number | null;
  mono: boolean;
  /** A lossy format's bitrate ("128k"), or null for its usual quality. */
  bitrate: string | null;
  /** Write the details (title, artist, cover...) into the file. */
  details: boolean;
}

/** The details of the project that an export writes. */
export const META_FIELDS = [
  { key: "title", label: "Title" },
  { key: "artist", label: "Artist" },
  { key: "album", label: "Album" },
  { key: "albumArtist", label: "Album artist" },
  { key: "year", label: "Year" },
  { key: "track", label: "Track" },
  { key: "genre", label: "Genre" },
  { key: "comment", label: "Comment" },
] as const;
export type MetaKey = (typeof META_FIELDS)[number]["key"];

/** The details written in an imported file, and whether they can be changed in the file. */
export interface FileDetailsInfo {
  name: string;
  fields: Record<MetaKey, string>;
  cover: string | null;
  writable: boolean;
  reason: string | null;
}

export interface Metadata {
  fields: Record<MetaKey, string>;
  /** A picture the page can show (a data URL), or null. */
  cover: string | null;
  /** The library file the details were taken from. */
  from: string | null;
}

/** What the engine is told besides the format and speed. */
/** A named point on the timeline; MP3 and M4A exports keep the markers as chapters. */
export interface Marker {
  time: number;
  name: string;
}

export interface ExportOptions {
  loudness: number | null;
  mono: boolean;
  bitrate: string | null;
  /** Write the title, artist, cover and so on into the file. */
  details: boolean;
  /** Write the markers as chapters (MP3 and M4A keep them). */
  chapters?: boolean;
}

export interface ExportPreset {
  id: string;
  name: string;
  description: string;
  format: Format;
  loudness: number | null;
  mono: boolean;
  bitrate: string | null;
}

/** How loud the timeline is: LUFS, dBTP and LU; null for silence. */
export interface LoudnessReading {
  integrated: number | null;
  truePeak: number | null;
  range: number | null;
}

export const FORMATS = ["wav", "flac", "mp3", "m4a", "ogg"] as const;
export type Format = (typeof FORMATS)[number];

export interface JobState {
  id: string;
  kind: "export" | "isolate" | "combine" | "benchmark" | "download" | "measure";
  /** "queued": waiting for its turn behind other model jobs. */
  status: "queued" | "running" | "done" | "error" | "cancelled";
  /** For a queued job: its place in the line (1 = next). */
  queuePosition?: number;
  stage: string;
  progress: number;
  etaSeconds: number | null;
  error: string | null;
  result: unknown;
}

/** A file a project refers to that could not be found where it was saved. */
export interface MissingFile {
  id: string;
  name: string;
}

/** What opening a project yields: the project, or the files it still needs. */
export type OpenResult =
  | { sources: Source[]; clips: ClipDto[]; /** edits not in a saved file */ dirty?: boolean; /** something to tell the person */ note?: string }
  | { missing: MissingFile[] };

/** What the engine reports after files were dropped on the window. */
export interface DropDetail {
  imported?: { sources: Source[]; errors: string[] };
  opened?: OpenResult;
  error?: string;
}

/** A stretch of the timeline, in timeline seconds. */
export interface Range {
  start: number;
  end: number;
}

/** The result of isolating parts of the timeline: one entry per part, in order. */
export interface IsolatePartsResult {
  parts: IsolateResult[];
}

/** The result of combining clips: one new library file. */
export interface CombineResult {
  source: Source;
}

export interface IsolateResult {
  voice: Source;
  background: Source;
}

/** One way to isolate audio, as described by the engine (shown before a person chooses). */
export interface IsolationMethod {
  id: string;
  name: string;
  summary: string;
  does: string;
  pros: string[];
  cons: string[];
  /** Seconds of processing per second of audio on the CPU it was measured on; null until a custom model is tested. */
  cpuSecondsPerSecond: number | null;
  /** A short name for file names when methods are compared. */
  short?: string;
  /** Library names of the two files made: [the wanted part, what was removed]. */
  outputs: [string, string];
  /** A model the person added to the models folder. */
  custom: boolean;
  /** Why it cannot be used yet (for example a missing settings file), if it cannot. */
  problem: string | null;
}

/** The result of testing a custom model: the methods list, with its measurements. */
export interface BenchmarkResult {
  methods: IsolationMethod[];
}

/** What the engine knows about the optional GPU components (see Options). */
export interface GpuStatus {
  card: string | null;
  driver: string | null;
  cudaVersion: string | null;
  /** Whether the card and driver can use the download; `reason` says why not. */
  supported: boolean;
  reason: string | null;
  installed: boolean;
  /** Installed and tested: it will be used from the next start (unless switched off). */
  working: boolean;
  /** PyTorch saw a GPU when the files were tested. */
  cuda: boolean | null;
  device: string | null;
  useGpu: boolean;
  /** This run is using the downloaded files. */
  active: boolean;
  needsRestart: boolean;
  downloadsPath: string;
  runtimePath: string;
  files: { name: string; sizeMb: number; present: boolean }[];
  /** Still to download, needed free for the install, kept after it, free now (MB). */
  downloadMb: number;
  neededMb: number;
  installedMb: number;
  freeMb: number;
}

export interface Hardware {
  device: "cpu" | "cuda";
  name: string;
}
