import { useEffect, useState } from "react";
import {
  BITRATES,
  LOUDNESS_CHOICES,
  edited,
  formatLufs,
  isLossy,
  withPreset,
} from "./exportSettings.ts";
import { formatSpeed, SPEEDS } from "./format.ts";
import { Icon } from "./icons.tsx";
import { FORMATS } from "./types.ts";
import type { ExportPreset, ExportSettings, Format, LoudnessReading, Metadata } from "./types.ts";

export type ExportScope = "timeline" | "library";

interface Props {
  settings: ExportSettings;
  presets: ExportPreset[];
  onChange(settings: ExportSettings): void;
  /** Whether there is a timeline to export, and how many files are in the library. */
  hasClips: boolean;
  libraryCount: number;
  /** Estimated size of the timeline's export, e.g. "≈ 7.6 MB". */
  estimate: string;
  /** The timeline's loudness measured before, if it still matches the timeline. */
  reading: LoudnessReading | null;
  measuring: boolean;
  onMeasure(): void;
  /** The details (title, cover...) the timeline's export writes, and a way to change them. */
  metadata: Metadata;
  /** How many markers the timeline has (they become chapters in MP3 and M4A). */
  markerCount: number;
  onDetails(): void;
  /** Another dialog is open on top: Escape belongs to it. */
  covered: boolean;
  onExport(scope: ExportScope): void;
  onClose(): void;
}

const choiceOf = (loudness: number | null): string =>
  loudness === null ? "off" : LOUDNESS_CHOICES.some((c) => c.value === loudness) ? String(loudness) : "custom";

/** What to export and how: a preset, or the format, speed, loudness, mono and quality by hand. */
export function ExportDialog(p: Props) {
  const [scope, setScope] = useState<ExportScope>(p.hasClips ? "timeline" : "library");
  const [custom, setCustom] = useState(false); // the "custom level" box is open
  const { settings } = p;
  const choice = custom ? "custom" : choiceOf(settings.loudness);
  const preset = p.presets.find((x) => x.id === settings.preset);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && !p.covered && p.onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [p.onClose, p.covered]);

  const canExport = scope === "timeline" ? p.hasClips : p.libraryCount > 0;
  return (
    <div className="scrim">
      <div className="dialog wide" role="dialog" aria-modal="true" aria-labelledby="export-title">
        <h2 id="export-title">Export</h2>

        <fieldset className="scope">
          <legend className="muted">What to export</legend>
          <label className="check">
            <input type="radio" name="scope" checked={scope === "timeline"} disabled={!p.hasClips} onChange={() => setScope("timeline")} />{" "}
            The timeline, as one file
          </label>
          <label className="check">
            <input type="radio" name="scope" checked={scope === "library"} disabled={p.libraryCount === 0} onChange={() => setScope("library")} />{" "}
            Every file in the library ({p.libraryCount}), each as its own file in a folder you choose
          </label>
        </fieldset>

        <div className="export-grid">
          <label>
            Preset
            <select
              value={settings.preset}
              onChange={(e) => {
                const found = p.presets.find((x) => x.id === e.target.value);
                setCustom(false);
                p.onChange(found ? withPreset(settings, found) : { ...settings, preset: "custom" });
              }}
            >
              <option value="custom">Custom (the choices below)</option>
              {p.presets.map((x) => (
                <option key={x.id} value={x.id}>
                  {x.name}
                </option>
              ))}
            </select>
          </label>
          <label>
            Format
            <select value={settings.format} onChange={(e) => p.onChange(edited(settings, { format: e.target.value as Format }))}>
              {FORMATS.map((f) => (
                <option key={f} value={f}>
                  {f.toUpperCase()}
                </option>
              ))}
            </select>
          </label>
          {isLossy(settings.format) && (
            <label>
              Quality
              <select
                value={settings.bitrate ?? ""}
                onChange={(e) => p.onChange(edited(settings, { bitrate: e.target.value === "" ? null : e.target.value }))}
              >
                <option value="">Default</option>
                {BITRATES.map((b) => (
                  <option key={b} value={b}>
                    {b.replace("k", " kbps")}
                  </option>
                ))}
              </select>
            </label>
          )}
          <label title="The file plays this much faster, with the same pitch">
            Speed
            <select value={settings.speed} onChange={(e) => p.onChange(edited(settings, { speed: Number(e.target.value) }))}>
              {SPEEDS.map((s) => (
                <option key={s} value={s}>
                  {formatSpeed(s)}
                </option>
              ))}
            </select>
          </label>
          <label title="Sets how loud the whole file is. Only the level changes; the sound is not squeezed.">
            Loudness
            <select
              value={choice}
              onChange={(e) => {
                const value = e.target.value;
                setCustom(value === "custom");
                if (value === "custom") return p.onChange(edited(settings, { loudness: settings.loudness ?? -16 }));
                p.onChange(edited(settings, { loudness: value === "off" ? null : Number(value) }));
              }}
            >
              <option value="off">Leave as it is</option>
              {LOUDNESS_CHOICES.map((c) => (
                <option key={c.value} value={c.value}>
                  {c.label}
                </option>
              ))}
              <option value="custom">Another level…</option>
            </select>
          </label>
          {choice === "custom" && (
            <label>
              Level (LUFS)
              <input
                type="number"
                min={-30}
                max={-5}
                step={0.5}
                value={settings.loudness ?? -16}
                onChange={(e) => {
                  const value = Number(e.target.value);
                  if (value >= -30 && value <= -5) p.onChange(edited(settings, { loudness: value }));
                }}
              />
            </label>
          )}
        </div>

        <label className="check block">
          <input type="checkbox" checked={settings.mono} onChange={(e) => p.onChange(edited(settings, { mono: e.target.checked }))} /> Mix both
          channels into one (mono)
        </label>
        {preset && <p className="muted">{preset.description}</p>}

        <label className="check block">
          <input type="checkbox" checked={settings.details} onChange={(e) => p.onChange({ ...settings, details: e.target.checked })} /> Write the
          title, artist and cover into the file
        </label>
        {settings.details && (
          <div className="details-box">
            <Icon name="tag" />
            <span className="details-summary">
              {scope === "library"
                ? "Each file gets its own details (a file made by Isolate gets those of the file it was made from)."
                : [p.metadata.fields.title && `Title: ${p.metadata.fields.title}`, p.metadata.fields.artist && `Artist: ${p.metadata.fields.artist}`, p.metadata.cover && "with a cover"]
                    .filter(Boolean)
                    .join(" · ") || "No title, artist or cover yet."}
              {settings.format === "wav" && p.metadata.cover && scope === "timeline" && " (WAV has no place for the cover.)"}
            </span>
            {scope === "timeline" && (
              <button type="button" className="btn" onClick={p.onDetails}>
                <Icon name="tag" size={15} /> Edit details…
              </button>
            )}
          </div>
        )}

        {scope === "timeline" && p.markerCount > 0 && (
          <p className="muted">
            {settings.format === "mp3" || settings.format === "m4a"
              ? `The ${p.markerCount} marker${p.markerCount === 1 ? "" : "s"} become chapters in the file.`
              : `The ${p.markerCount} marker${p.markerCount === 1 ? " is" : "s are"} not written: only MP3 and M4A files keep chapters.`}
          </p>
        )}

        {scope === "timeline" && (
          <div className="loudness-line">
            <button type="button" className="btn small" disabled={!p.hasClips || p.measuring} onClick={p.onMeasure}
              title="Measures how loud the timeline is now (with the speed and mono choices above)">
              {p.measuring ? "Measuring…" : "Measure the loudness"}
            </button>
            {p.reading && (
              <span>
                Now: <b>{formatLufs(p.reading.integrated)}</b>
                {p.reading.truePeak !== null && <> · peak {p.reading.truePeak.toFixed(1).replace("-", "−")} dBTP</>}
                {p.reading.range !== null && <> · range {p.reading.range.toFixed(1)} LU</>}
              </span>
            )}
          </div>
        )}
        {settings.loudness !== null && (
          <p className="muted">
            The level is measured first and then set to {formatLufs(settings.loudness)}, so exporting takes a little longer.
          </p>
        )}

        <div className="dialog-actions">
          {scope === "timeline" && p.estimate && <span className="muted">{p.estimate}</span>}
          <span className="spacer" />
          <button type="button" className="btn" onClick={p.onClose}>
            Cancel
          </button>
          <button type="button" className="btn primary" disabled={!canExport} onClick={() => p.onExport(scope)}>
            <Icon name="export" /> Export
          </button>
        </div>
      </div>
    </div>
  );
}
