/** Waveform overview math. Peaks are flat [min0, max0, min1, max1, ...] at 100/s. */

export const PEAK_RATE = 100;

/** Min and max sample value over source time [t0, t1) seconds. */
export function peakRange(peaks: Float32Array, t0: number, t1: number): [number, number] {
  const buckets = peaks.length >> 1;
  const first = Math.max(0, Math.floor(t0 * PEAK_RATE));
  const last = Math.min(buckets, Math.max(first + 1, Math.ceil(t1 * PEAK_RATE)));
  let lo = 0;
  let hi = 0;
  for (let i = first; i < last; i++) {
    lo = Math.min(lo, peaks[2 * i]!);
    hi = Math.max(hi, peaks[2 * i + 1]!);
  }
  return [lo, hi];
}

/** Colours of the layers in the waveform viewer: told apart by most kinds of colour blindness, fine on dark and light. */
export const LAYER_COLORS = ["#4c8dff", "#ff9f43", "#2ecc91", "#f06292", "#b388ff", "#26c6da"];

/** The first colour index no layer uses. */
export function nextLayerColor(used: readonly number[]): number {
  let color = 0;
  while (used.includes(color)) color++;
  return color;
}

/** Where layers end on the shared time axis: the latest end of any of them (its offset plus its length). */
export function layerAxis(layers: readonly { duration: number; offset: number }[]): number {
  return Math.max(0.01, ...layers.map((l) => l.offset + l.duration));
}

/**
 * Where a file starts on the axis unless the person says otherwise: an isolated
 * part sits where it was cut from, if the file it came from is shown too.
 */
export function defaultOffset(source: { origin: string | null; originOffset?: number }, shown: readonly string[]): number {
  return source.origin !== null && shown.includes(source.origin) ? (source.originOffset ?? 0) : 0;
}
