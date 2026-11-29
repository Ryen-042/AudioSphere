/** m:ss.mmm (h:mm:ss.mmm from an hour up). */
export function formatTime(seconds: number): string {
  const totalMs = Math.round(Math.max(0, seconds) * 1000); // rounds once, so 0.9996 -> 1.000
  const ms = totalMs % 1000;
  const whole = Math.floor(totalMs / 1000);
  const s = whole % 60;
  const m = Math.floor(whole / 60) % 60;
  const h = Math.floor(whole / 3600);
  const mmm = String(ms).padStart(3, "0");
  const ss = String(s).padStart(2, "0");
  return h > 0
    ? `${h}:${String(m).padStart(2, "0")}:${ss}.${mmm}`
    : `${m}:${ss}.${mmm}`;
}

/** Whole-second duration like 1:05 or 1:02:03. */
/** "Nov 29, 2026, 10:15 AM": when something was last edited (seconds since 1970). */
export const formatWhen = (seconds: number): string =>
  new Date(seconds * 1000).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });

export function formatDuration(seconds: number): string {
  return formatTime(Math.round(seconds)).replace(/\.000$/, "");
}

/** Ruler label for time `t`; shows decimals only when ticks are sub-second. */
export function tickLabel(t: number, interval: number): string {
  if (interval >= 1) return formatDuration(t);
  const decimals = interval < 0.1 ? 2 : 1;
  const scale = 10 ** decimals;
  const scaled = Math.round(t * scale);
  const frac = String(scaled % scale).padStart(decimals, "0");
  return `${formatDuration(Math.floor(scaled / scale))}.${frac}`;
}

/** "about 3 min" style estimate. */
/** A length of time in words: "20 seconds", "1 min 30 s", "12 min", "1 h 5 min". */
export function plainDuration(seconds: number): string {
  const total = Math.max(1, Math.round(seconds));
  if (total < 60) return `${total} second${total === 1 ? "" : "s"}`;
  const minutes = Math.round(total / 60);
  if (total < 600) return `${Math.floor(total / 60)} min${total % 60 >= 5 ? ` ${total % 60} s` : ""}`;
  if (minutes < 60) return `${minutes} min`;
  return `${Math.floor(minutes / 60)} h${minutes % 60 ? ` ${minutes % 60} min` : ""}`;
}

export function formatEta(seconds: number | null): string {
  if (seconds === null) return "estimating…";
  if (seconds < 10) return "a few seconds left";
  if (seconds < 90) return `about ${Math.round(seconds / 5) * 5} s left`;
  if (seconds < 5400) return `about ${Math.round(seconds / 60)} min left`;
  return `about ${(seconds / 3600).toFixed(1)} h left`;
}

/** Ruler tick spacing in seconds so labels stay at least `minPx` apart. */
export function tickInterval(pxPerSec: number, minPx = 90): number {
  const steps = [
    0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600,
    1800, 3600,
  ];
  return steps.find((s) => s * pxPerSec >= minPx) ?? 3600;
}

/** Rough size of an export, in bytes. WAV is exact; the lossy formats use the
 * engine's encoder settings (MP3 VBR ~190 kbps, AAC 192 kbps, Vorbis ~160 kbps). */
export function estimateBytes(format: string, seconds: number, rate: number, channels: number, bitrate: string | null = null): number {
  const wav = seconds * rate * channels * 2;
  const fixed = bitrate && (format === "mp3" || format === "m4a" || format === "ogg") ? Number.parseInt(bitrate, 10) * 1000 : 0;
  if (fixed > 0) return (seconds * fixed) / 8; // a chosen bitrate sets the size
  switch (format) {
    case "wav":
      return wav + 44;
    case "flac":
      return wav * 0.6;
    case "mp3":
      return (seconds * 190_000) / 8;
    case "m4a":
      return (seconds * 192_000) / 8;
    default:
      return (seconds * 160_000) / 8;
  }
}

export function formatBytes(bytes: number): string {
  if (bytes < 1_000_000) return `${Math.max(1, Math.round(bytes / 1000))} KB`;
  return `${(bytes / 1_000_000).toFixed(bytes < 10_000_000 ? 1 : 0)} MB`;
}

/** The export format that matches an imported file's name, if there is one. */
export function formatOfName(name: string): string | null {
  const ext = /\.([A-Za-z0-9]+)(?: \(|$)/.exec(name)?.[1]?.toLowerCase();
  const map: Record<string, string> = { wav: "wav", flac: "flac", mp3: "mp3", m4a: "m4a", aac: "m4a", ogg: "ogg", opus: "ogg" };
  return ext ? (map[ext] ?? null) : null;
}

/**
 * Reads split points typed by a person: separated by spaces, commas, semicolons
 * or new lines, each as seconds ("90.5") or clock time ("1:30.5", "0:01:30").
 * Returns the valid times (sorted, no duplicates) and a message per bad entry.
 */
export function parseTimestamps(text: string): { times: number[]; errors: string[] } {
  const times = new Set<number>();
  const errors: string[] = [];
  for (const token of text.split(/[\s,;]+/).filter(Boolean)) {
    const parts = token.split(":");
    const valid =
      parts.length <= 3 &&
      parts.every((part, i) => (i === parts.length - 1 ? /^\d+(\.\d+)?$/ : /^\d+$/).test(part));
    if (!valid) {
      errors.push(`"${token}" is not a time (use seconds, m:ss or h:mm:ss)`);
      continue;
    }
    const seconds = parts.reduce((total, part) => total * 60 + Number(part), 0);
    times.add(Math.round(seconds * 1000) / 1000);
  }
  return { times: [...times].sort((a, b) => a - b), errors };
}

/** Playback and export speeds on offer (times normal). */
export const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2, 2.5, 3];

export const formatSpeed = (speed: number): string => `${speed}×`;

/** The next speed up (1) or down (-1) in `SPEEDS`; stays at the end of the list. */
export function stepSpeed(current: number, direction: 1 | -1): number {
  const list = direction === 1 ? SPEEDS : [...SPEEDS].reverse();
  return list.find((s) => (direction === 1 ? s > current : s < current)) ?? current;
}
