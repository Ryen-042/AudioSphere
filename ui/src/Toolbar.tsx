import { useEffect, useRef, useState } from "react";
import { GAIN_MAX_DB, GAIN_MIN_DB } from "./edit.ts";
import type { HistoryEntry } from "./api.ts";
import { formatSpeed, formatTime, formatWhen, SPEEDS } from "./format.ts";
import { Icon } from "./icons.tsx";
import type { PreviewMode } from "./types.ts";

interface Props {
  playing: boolean;
  canPlay: boolean;
  onPlay(): void;
  mode: PreviewMode;
  /** True when the timeline has an isolated voice to compare with its original. */
  canCompare: boolean;
  onMode(mode: PreviewMode): void;
  /** Draw the original recording's waveform behind isolated voices on the timeline. */
  showOriginal: boolean;
  onShowOriginal(show: boolean): void;
  playhead: number;
  duration: number;
  canSplit: boolean;
  /** A range is highlighted or clips are selected: the tools act on that part. */
  hasSelection: boolean;
  canIsolate: boolean;
  canUndo: boolean;
  canRedo: boolean;
  /** Gain shared by every selected clip, or null if they differ / none selected. */
  gainDb: number | null;
  /** True when a selected clip is an isolated voice (it can be mixed with its original). */
  canMix: boolean;
  /** Voice share shared by the selected voice clips, as a percentage, or null. */
  mixPercent: number | null;
  /** Fades shared by every selected clip in seconds (null if they differ), and whether there is anything to fade. */
  canFade: boolean;
  fadeIn: number | null;
  fadeOut: number | null;
  onFade(edge: "in" | "out", seconds: number): void;
  /** Tasks are running: opening or replacing a project waits for them. */
  locked: boolean;
  hasClips: boolean;
  /** There are files in the library (the export dialog can export them all). */
  hasLibrary: boolean;
  /** Playback speed (times normal) and the speed the export is made at. */
  speed: number;
  onSpeed(speed: number): void;
  onSplit(): void;
  onDelete(): void;
  onIsolate(): void;
  onSplitAt(): void;
  canPaste: boolean;
  canCombine: boolean;
  onCopy(): void;
  onCut(): void;
  onPaste(): void;
  onCombine(): void;
  onUndo(): void;
  onRedo(): void;
  onGain(db: number): void;
  onMix(percent: number): void;
  onZoom(factor: number): void;
  onFit(): void;
  onExport(): void;
  /** Opens the details (title, artist, cover) the exported file gets. */
  onDetails(): void;
  onSave(): void;
  onOpen(): void;
  /** The projects kept automatically, newest first. */
  history: HistoryEntry[];
  /** The projects menu was opened (refresh its list). */
  onMenuOpen(): void;
  onNewProject(): void;
  onOpenHistory(id: string): void;
  onDeleteHistory(id: string): void;
  libraryHidden: boolean;
  onToggleLibrary(): void;
  onOptions(): void;
  /** The keys that split, as shown. */
  splitKey: string;
  /** Repeat playback: on or off, and the keys that switch it. */
  /** Adds a marker at the playhead, and the keys for it. */
  onMarker(): void;
  markerKey: string;
  looping: boolean;
  onLoop(): void;
  loopKey: string;
  /** The silence trimmer is open (its panel shows above the timeline). */
  trimming: boolean;
  canTrim: boolean;
  onTrim(): void;
}

function IconButton(props: {
  icon: Parameters<typeof Icon>[0]["name"];
  label: string;
  shortcut?: string;
  disabled?: boolean;
  onClick(): void;
  text?: string;
}) {
  const title = props.shortcut ? `${props.label} (${props.shortcut})` : props.label;
  return (
    <button
      type="button"
      className="btn icon"
      title={title}
      aria-label={props.label}
      disabled={props.disabled}
      onClick={props.onClick}
    >
      <Icon name={props.icon} />
      {props.text && <span>{props.text}</span>}
    </button>
  );
}

/** A number of seconds for the selected clips: edited in place, applied on Enter or when the box is left. */
function SecondsField(p: { label: string; value: number | null; enabled: boolean; ariaLabel: string; onCommit(seconds: number): void }) {
  const [draft, setDraft] = useState("");
  useEffect(() => setDraft(p.value === null ? "" : String(p.value)), [p.value]);
  const commit = () => {
    const seconds = Number.parseFloat(draft);
    if (Number.isFinite(seconds) && seconds !== p.value) p.onCommit(Math.max(seconds, 0));
    else setDraft(p.value === null ? "" : String(p.value));
  };
  return (
    <label className="gain">
      <span>{p.label}</span>
      <input
        type="number"
        step={0.1}
        min={0}
        value={draft}
        placeholder={p.enabled ? "mixed" : "–"}
        disabled={!p.enabled}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
        aria-label={p.ariaLabel}
      />
      <span className="muted">s</span>
    </label>
  );
}

/** Open a project file, with a menu of the projects in the history (the work kept automatically). */
function OpenButton(p: {
  busy: boolean;
  history: HistoryEntry[];
  onMenuOpen(): void;
  onOpen(): void;
  onNewProject(): void;
  onOpenHistory(id: string): void;
  onDeleteHistory(id: string): void;
}) {
  const [open, setOpen] = useState(false);
  const [asking, setAsking] = useState<string | null>(null); // the entry whose delete is being confirmed
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return setAsking(null);
    const outside = (e: Event) => {
      if (!box.current?.contains(e.target as Node)) setOpen(false);
    };
    const escape = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [open]);
  const choose = (action: () => void) => () => {
    setOpen(false);
    action();
  };

  return (
    <div className="split-button" ref={box}>
      <button
        type="button"
        className="btn icon"
        title="Open a project file (Ctrl+O)"
        aria-label="Open project file"
        disabled={p.busy}
        onClick={p.onOpen}
      >
        <Icon name="open" />
        <span>Open</span>
      </button>
      <button
        type="button"
        className="btn icon chevron"
        title="Projects: new, and the work kept automatically"
        aria-label="Projects"
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={p.busy}
        onClick={() => {
          if (!open) p.onMenuOpen();
          setOpen((o) => !o);
        }}
      >
        <Icon name="chevron" size={14} />
      </button>
      {open && (
        <div className="menu history" role="menu">
          <button type="button" role="menuitem" onClick={choose(p.onNewProject)}>
            <span className="menu-name">New project</span>
          </button>
          <p className="menu-head muted">Projects (kept automatically)</p>
          {p.history.length === 0 && (
            <p className="menu-note muted">Your work is kept here as you edit. Turn this off in Options.</p>
          )}
          {p.history.map((h) =>
            asking === h.id ? (
              <div key={h.id} className="history-ask" role="group" aria-label={`Delete ${h.title}?`}>
                <span className="menu-name">Delete this project from the history?</span>
                <button type="button" className="btn small danger" onClick={() => { setAsking(null); p.onDeleteHistory(h.id); }}>
                  Delete
                </button>
                <button type="button" className="btn small" onClick={() => setAsking(null)}>
                  Keep
                </button>
              </div>
            ) : (
              <div key={h.id} className="history-row">
                <button
                  type="button"
                  role="menuitem"
                  title={`${h.title}${h.file ? `\nSaved as ${h.file}.asproj` : "\nNot saved to a file"}${h.dirty && h.file ? "\nHas changes that are not in the file" : ""}`}
                  onClick={choose(() => p.onOpenHistory(h.id))}
                >
                  {h.saved && <Icon name="save" size={13} />}
                  <span className="menu-name">{h.title}</span>
                  <span className="muted when">{formatWhen(h.modified)}</span>
                </button>
                <button
                  type="button"
                  className="history-delete"
                  aria-label={`Delete ${h.title} from the history`}
                  title="Delete from the history (a saved file and the audio stay)"
                  onClick={() => setAsking(h.id)}
                >
                  <Icon name="close" size={13} />
                </button>
              </div>
            ),
          )}
        </div>
      )}
    </div>
  );
}

/** Split at the playhead, with a menu for the other ways to split. */
function SplitButton(p: { disabled: boolean; splitKey: string; onSplit(): void; onSplitAt(): void }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const outside = (e: Event) => {
      if (!box.current?.contains(e.target as Node)) setOpen(false);
    };
    const escape = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [open]);

  return (
    <div className="split-button" ref={box}>
      <button
        type="button"
        className="btn icon"
        title="Split at playhead (S)"
        aria-label="Split at playhead"
        disabled={p.disabled}
        onClick={p.onSplit}
      >
        <Icon name="split" />
        <span>Split</span>
      </button>
      <button
        type="button"
        className="btn icon chevron"
        title="More ways to split"
        aria-label="More ways to split"
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={p.disabled}
        onClick={() => setOpen((o) => !o)}
      >
        <Icon name="chevron" size={14} />
      </button>
      {open && (
        <div className="menu" role="menu">
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setOpen(false);
              p.onSplit();
            }}
          >
            Split at playhead <kbd>{p.splitKey}</kbd>
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setOpen(false);
              p.onSplitAt();
            }}
          >
            Split at timestamps…
          </button>
        </div>
      )}
    </div>
  );
}

export function Toolbar(p: Props) {
  const [draft, setDraft] = useState("");
  useEffect(() => setDraft(p.gainDb === null ? "" : String(p.gainDb)), [p.gainDb]);

  const commitGain = () => {
    const value = Number.parseFloat(draft);
    if (Number.isFinite(value) && value !== p.gainDb) p.onGain(value);
    else setDraft(p.gainDb === null ? "" : String(p.gainDb));
  };

  const [mixDraft, setMixDraft] = useState("");
  useEffect(() => setMixDraft(p.mixPercent === null ? "" : String(p.mixPercent)), [p.mixPercent]);

  const commitMix = () => {
    const value = Number.parseFloat(mixDraft);
    if (Number.isFinite(value) && value !== p.mixPercent) p.onMix(Math.min(Math.max(value, 0), 100));
    else setMixDraft(p.mixPercent === null ? "" : String(p.mixPercent));
  };

  return (
    <header className="toolbar" role="toolbar" aria-label="Editing tools">
      <div className="toolbar-row">
      <div className="tgroup" role="group" aria-label="Project">
        <div className="tgroup-items">
          <OpenButton busy={p.locked} history={p.history} onMenuOpen={p.onMenuOpen} onOpen={p.onOpen} onNewProject={p.onNewProject} onOpenHistory={p.onOpenHistory} onDeleteHistory={p.onDeleteHistory} />
          <IconButton icon="save" label="Save project" shortcut="Ctrl+S" disabled={!p.hasClips} onClick={p.onSave} text="Save" />
          <IconButton icon="settings" label="Options" onClick={p.onOptions} text="Options" />
          <button
            type="button"
            className="btn icon"
            aria-pressed={!p.libraryHidden}
            aria-label="Library panel"
            title={p.libraryHidden ? "Show the library (Ctrl+B)" : "Hide the library (Ctrl+B)"}
            onClick={p.onToggleLibrary}
          >
            <Icon name="panel" />
          </button>
        </div>
        <span className="tgroup-label" aria-hidden="true">Project</span>
      </div>
      <div className="tgroup" role="group" aria-label="History">
        <div className="tgroup-items">
          <IconButton icon="undo" label="Undo" shortcut="Ctrl+Z" disabled={!p.canUndo} onClick={p.onUndo} />
          <IconButton icon="redo" label="Redo" shortcut="Ctrl+Y" disabled={!p.canRedo} onClick={p.onRedo} />
        </div>
        <span className="tgroup-label" aria-hidden="true">History</span>
      </div>
      <div className="tgroup" role="group" aria-label="Edit">
        <div className="tgroup-items">
          <SplitButton disabled={!p.canSplit} splitKey={p.splitKey} onSplit={p.onSplit} onSplitAt={p.onSplitAt} />
          <IconButton icon="trash" label="Delete the selected part" shortcut="Del" disabled={!p.hasSelection} onClick={p.onDelete} text="Delete" />
          <IconButton icon="copy" label="Copy" shortcut="Ctrl+C" disabled={!p.hasSelection} onClick={p.onCopy} />
          <IconButton icon="cut" label="Cut" shortcut="Ctrl+X" disabled={!p.hasSelection} onClick={p.onCut} />
          <IconButton icon="paste" label="Paste at the playhead" shortcut="Ctrl+V" disabled={!p.canPaste} onClick={p.onPaste} />
          <IconButton
            icon="combine"
            label="Combine the selected clips into one"
            disabled={!p.canCombine}
            onClick={p.onCombine}
            text="Combine"
          />
        </div>
        <span className="tgroup-label" aria-hidden="true">Edit</span>
      </div>
      <div className="tgroup" role="group" aria-label="Clean up">
        <div className="tgroup-items">
          <IconButton
            icon="wave"
            label="Isolate the selected part: clean a voice, or split vocals from music"
            disabled={!p.canIsolate}
            onClick={p.onIsolate}
            text="Isolate"
          />
          <button
            type="button"
            className="btn icon"
            aria-pressed={p.trimming}
            disabled={!p.canTrim}
            onClick={p.onTrim}
            title="Find the silences, show them on the waveform and play the result before cutting them out"
          >
            <Icon name="silence" />
            <span>Trim silence</span>
          </button>
        </div>
        <span className="tgroup-label" aria-hidden="true">Clean up</span>
      </div>
      <div className="tgroup" role="group" aria-label="Level">
        <div className="tgroup-items">
        <label className="group gain">
          <span>Volume</span>
          <input
            type="number"
            step={0.5}
            min={GAIN_MIN_DB}
            max={GAIN_MAX_DB}
            value={draft}
            placeholder={p.hasSelection ? "mixed" : "–"}
            disabled={!p.hasSelection}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={commitGain}
            onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
            aria-label="Volume of selected clips in decibels"
          />
          <span className="muted">dB</span>
        </label>
        <label
          className="group gain"
          title={
            p.canMix
              ? "How much of the isolated voice versus the original recording is heard, in percent"
              : "Select a clip made by Isolate to blend its voice with the original recording"
          }
        >
          <span>Voice mix</span>
          <input
            type="number"
            step={5}
            min={0}
            max={100}
            value={mixDraft}
            placeholder={p.canMix ? "mixed" : "–"}
            disabled={!p.canMix}
            onChange={(e) => setMixDraft(e.target.value)}
            onBlur={commitMix}
            onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
            aria-label="Share of isolated voice in the mix, in percent"
          />
          <span className="muted">%</span>
        </label>
        <span className="muted mix-help">
          {p.canMix ? "100 % = only the cleaned voice · 0 % = the original recording" : "Select a clip made by Isolate to blend it with the original"}
        </span>
        </div>
        <span className="tgroup-label" aria-hidden="true">Level</span>
      </div>
      </div>
      <div className="toolbar-row">
      <div className="tgroup" role="group" aria-label="Play">
        <div className="tgroup-items">
          <button
            type="button"
            className="btn play"
            disabled={!p.canPlay}
            onClick={p.onPlay}
            aria-label={p.playing ? "Pause" : "Play"}
            title={`${p.playing ? "Pause" : "Play"} (Space)`}
          >
            <Icon name={p.playing ? "pause" : "play"} />
          </button>
          <div className="segmented" role="group" aria-label="Compare original and processed audio">
            {(["original", "processed"] as const).map((m) => (
              <button
                key={m}
                type="button"
                aria-pressed={p.mode === m}
                disabled={!p.canCompare}
                title={
                  p.canCompare
                    ? m === "original"
                      ? "Hear the files as imported, before voice isolation"
                      : "Hear the timeline as it will be exported"
                    : "Isolate a voice and insert it to compare"
                }
                onClick={() => p.onMode(m)}
              >
                {m === "original" ? "Original" : "Processed"}
              </button>
            ))}
          </div>
          <button
            type="button"
            className="btn"
            aria-pressed={p.showOriginal}
            disabled={!p.canCompare}
            onClick={() => p.onShowOriginal(!p.showOriginal)}
            title={
              p.canCompare
                ? "Draw the original recording's waveform behind the isolated voice (in orange)"
                : "Isolate a voice and insert it to compare"
            }
          >
            Show original
          </button>
          <button
            type="button"
            className="btn"
            aria-pressed={p.looping}
            disabled={!p.canPlay}
            onClick={p.onLoop}
            title={`Repeat the highlighted part, else the selected clips, else everything (${p.loopKey})`}
          >
            <Icon name="loop" /> Loop
          </button>
          <button type="button" className="btn" disabled={!p.hasClips} onClick={p.onMarker}
            title={`Put a named marker at the playhead (${p.markerKey}). MP3 and M4A exports keep markers as chapters.`}>
            <Icon name="flag" /> Marker
          </button>
        </div>
        <span className="tgroup-label" aria-hidden="true">Play</span>
      </div>
      <div className="tgroup" role="group" aria-label="Speed">
        <div className="tgroup-items">
          <label className="muted speed">
            Speed{" "}
            <select
              value={p.speed}
              onChange={(e) => p.onSpeed(Number(e.target.value))}
              aria-label="Playback speed"
              title="Playback speed, the pitch stays the same (Q slower, E faster). Above 2x speech gets hard to follow."
            >
              {SPEEDS.map((s) => (
                <option key={s} value={s}>
                  {formatSpeed(s)}
                </option>
              ))}
            </select>
          </label>
        </div>
        <span className="tgroup-label" aria-hidden="true">Speed</span>
      </div>
      <div className="tgroup fades" role="group" aria-label="Fades" title="Fade the start and the end of the selected clips (or drag the dots at the top of a clip)">
        <div className="tgroup-items">
          <SecondsField label="Fade in" value={p.fadeIn} enabled={p.canFade} ariaLabel="Fade in of the selected clips, in seconds" onCommit={(s) => p.onFade("in", s)} />
          <SecondsField label="out" value={p.fadeOut} enabled={p.canFade} ariaLabel="Fade out of the selected clips, in seconds" onCommit={(s) => p.onFade("out", s)} />
        </div>
        <span className="tgroup-label" aria-hidden="true">Fades</span>
      </div>
      <div className="time" aria-label="Playhead position">
        {formatTime(p.playhead)}
        <span className="muted"> / {formatTime(p.duration)}</span>
      </div>
      <div className="spacer" />
      <div className="tgroup" role="group" aria-label="View">
        <div className="tgroup-items">
          <IconButton icon="zoomOut" label="Zoom out" shortcut="Ctrl+wheel" onClick={() => p.onZoom(0.8)} />
          <IconButton icon="zoomIn" label="Zoom in" shortcut="Ctrl+wheel" onClick={() => p.onZoom(1.25)} />
          <IconButton icon="fit" label="Fit timeline to window" disabled={!p.hasClips} onClick={p.onFit} />
        </div>
        <span className="tgroup-label" aria-hidden="true">View</span>
      </div>
      <div className="tgroup" role="group" aria-label="Output">
        <div className="tgroup-items">
          <button type="button" className="btn" onClick={p.onDetails}
            title="Title, artist, cover… of the exported file (taken from your first file; you can change them)">
            <Icon name="tag" /> Details…
          </button>
          <button type="button" className="btn primary" disabled={!p.hasClips && !p.hasLibrary} onClick={p.onExport}
            title="Choose the format, loudness and more, then export">
            <Icon name="export" /> Export…
          </button>
        </div>
        <span className="tgroup-label" aria-hidden="true">Output</span>
      </div>
      </div>
    </header>
  );
}
