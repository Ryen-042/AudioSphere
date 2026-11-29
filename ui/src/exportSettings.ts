import type { Prefs } from "./api.ts";
import type { ExportOptions, ExportPreset, ExportSettings, Format } from "./types.ts";

export const LOSSY: readonly Format[] = ["mp3", "m4a", "ogg"];
export const BITRATES = ["64k", "96k", "128k", "192k", "256k", "320k"] as const;

/** The levels people usually mean; anything else is a custom number. */
export const LOUDNESS_CHOICES = [
  { value: -23, label: "−23 LUFS · broadcast" },
  { value: -16, label: "−16 LUFS · podcasts and speech" },
  { value: -14, label: "−14 LUFS · streaming" },
] as const;

export const DEFAULT_EXPORT: ExportSettings = {
  preset: "custom",
  format: "wav",
  speed: 1,
  loudness: null,
  mono: false,
  bitrate: null,
  details: true,
};

export const isLossy = (format: Format): boolean => LOSSY.includes(format);

/** What a ready-made preset sets (the speed is left as it is). */
export function withPreset(settings: ExportSettings, preset: ExportPreset): ExportSettings {
  return {
    ...settings,
    preset: preset.id,
    format: preset.format,
    loudness: preset.loudness,
    mono: preset.mono,
    bitrate: preset.bitrate,
  };
}

/** Any change by hand turns the settings back into "custom". */
export const edited = (settings: ExportSettings, changes: Partial<ExportSettings>): ExportSettings => ({
  ...settings,
  ...changes,
  preset: "custom",
});

export const settingsFromPrefs = (p: Prefs): ExportSettings => ({
  preset: p.exportPreset,
  format: p.exportFormat,
  speed: p.exportSpeed,
  loudness: p.exportLoudness,
  mono: p.exportMono,
  bitrate: p.exportBitrate,
  details: p.exportDetails,
});

export const prefsFromSettings = (s: ExportSettings): Partial<Prefs> => ({
  exportPreset: s.preset,
  exportFormat: s.format,
  exportSpeed: s.speed,
  exportLoudness: s.loudness,
  exportMono: s.mono,
  exportBitrate: s.bitrate,
  exportDetails: s.details,
});

/** What the engine is told (a bitrate only means something for a lossy format). */
export const exportOptions = (s: ExportSettings): ExportOptions => ({
  loudness: s.loudness,
  mono: s.mono,
  bitrate: isLossy(s.format) ? s.bitrate : null,
  details: s.details,
});

/** "−19.4 LUFS", or "silence" when there is nothing to measure. */
export const formatLufs = (value: number | null): string =>
  value === null ? "silence" : `${value.toFixed(1).replace("-", "−")} LUFS`;
