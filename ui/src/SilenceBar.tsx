import { formatDuration } from "./format.ts";

export interface SilenceSettings {
  /** Null: use the automatic threshold. */
  thresholdDb: number | null;
  minSilence: number;
  keep: number;
  /** Play the trimmed result instead of the timeline as it is. */
  hear: boolean;
}

export const DEFAULT_SILENCE: SilenceSettings = { thresholdDb: null, minSilence: 0.4, keep: 0.15, hear: true };

export const MIN_OPTIONS = [0.2, 0.3, 0.4, 0.6, 0.8, 1, 1.5];
export const KEEP_OPTIONS = [0, 0.1, 0.15, 0.2, 0.3, 0.5];

interface Props {
  settings: SilenceSettings;
  /** The threshold in use (the automatic one unless the person set it). */
  thresholdDb: number;
  /** What the settings are applied to, in words ("all 3 clips"). */
  scope: string;
  /** False until the waveforms of the clips are ready. */
  ready: boolean;
  removed: number;
  total: number;
  cuts: number;
  onChange(next: Partial<SilenceSettings>): void;
  onApply(): void;
  onCancel(): void;
}

/** The silence trimmer's controls and what it would do. Nothing changes until Apply. */
export function SilenceBar({ settings, thresholdDb, scope, ready, removed, total, cuts, onChange, onApply, onCancel }: Props) {
  const percent = total > 0 ? Math.round((removed / total) * 100) : 0;
  return (
    <section className="silence-bar" aria-label="Trim silence">
      <div className="silence-head">
        <strong>Trim silence</strong>
        <span className="muted">in {scope}</span>
      </div>
      <div className="silence-controls">
        <label className="silence-threshold">
          Quieter than
          <input
            type="range"
            min={-70}
            max={-15}
            step={1}
            value={thresholdDb}
            onChange={(e) => onChange({ thresholdDb: Number(e.target.value) })}
            aria-label="Silence threshold in decibels"
          />
          <b>{thresholdDb} dB</b>
        </label>
        <button
          type="button"
          className="btn small"
          disabled={settings.thresholdDb === null}
          onClick={() => onChange({ thresholdDb: null })}
          title="Pick the threshold from how quiet the recording is between words"
        >
          Auto
        </button>
        <label>
          for at least
          <select aria-label="Shortest silence to cut" value={settings.minSilence} onChange={(e) => onChange({ minSilence: Number(e.target.value) })}>
            {MIN_OPTIONS.map((s) => (
              <option key={s} value={s}>
                {s} s
              </option>
            ))}
          </select>
        </label>
        <label>
          leave
          <select aria-label="Pause to leave in place" value={settings.keep} onChange={(e) => onChange({ keep: Number(e.target.value) })}>
            {KEEP_OPTIONS.map((s) => (
              <option key={s} value={s}>
                {s === 0 ? "nothing" : `${s} s`}
              </option>
            ))}
          </select>
          of each pause
        </label>
      </div>
      <div className="silence-foot">
        <span className="silence-summary" role="status">
          {!ready
            ? "Preparing the waveforms…"
            : cuts === 0
              ? "Nothing to remove with these settings."
              : `Removes ${formatDuration(removed)} of ${formatDuration(total)} (${percent}%) in ${cuts} ${cuts === 1 ? "cut" : "cuts"}; the result is ${formatDuration(total - removed)}.`}
          {ready && percent >= 50 && cuts > 0 && <span className="warn"> More than half would go: check the threshold.</span>}
        </span>
        <label className="check">
          <input type="checkbox" checked={settings.hear} onChange={(e) => onChange({ hear: e.target.checked })} /> Play the
          result
        </label>
        <button type="button" className="btn primary" disabled={!ready || cuts === 0} onClick={onApply}>
          Apply
        </button>
        <button type="button" className="btn" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </section>
  );
}
