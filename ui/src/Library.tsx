import { useEffect, useRef, useState } from "react";
import { formatDuration } from "./format.ts";
import { Icon } from "./icons.tsx";
import type { Source } from "./types.ts";

interface Props {
  sources: Source[];
  busy: boolean;
  onImport(): void;
  onInsert(id: string): void;
  onIsolate(id: string): void;
  onExport(id: string): void;
  onRemove(id: string): void;
  /** Why a file cannot be removed right now (null if it can). */
  removeBlocker(id: string): string | null;
  /** The file being auditioned, if any. */
  playingId: string | null;
  onAudition(id: string): void;
  /** Files whose waveform is shown below the timeline (several can be, to compare them). */
  viewingIds: string[];
  onView(id: string): void;
}

const channelLabel = (n: number) => (n === 1 ? "mono" : n === 2 ? "stereo" : `${n} ch`);

/** Files made by Isolate sit under the file they came from. */
function arrange(sources: Source[]): { source: Source; from: Source | null }[] {
  const byId = new Map(sources.map((s) => [s.id, s]));
  const isChild = (s: Source) => s.origin !== null && byId.has(s.origin);
  const rows: { source: Source; from: Source | null }[] = [];
  for (const root of sources.filter((s) => !isChild(s))) {
    rows.push({ source: root, from: null });
    for (const child of sources.filter((s) => s.origin === root.id)) rows.push({ source: child, from: root });
  }
  return rows;
}

/** The less common actions of one file, behind a "More" button. */
function MoreMenu({ source, busy, onView, viewing, onExport, onRemove, blocker }: {
  source: Source;
  busy: boolean;
  viewing: boolean;
  onView(): void;
  onExport(): void;
  onRemove(): void;
  blocker: string | null;
}) {
  const [open, setOpen] = useState<{ right: number; top?: number; bottom?: number } | null>(null);
  const box = useRef<HTMLDivElement>(null);
  // The list scrolls and would clip the menu, so it is placed on the screen, above or below the button.
  const toggle = () => {
    if (open) return setOpen(null);
    const rect = box.current!.getBoundingClientRect();
    const below = window.innerHeight - rect.bottom > 170;
    setOpen({ right: Math.max(8, window.innerWidth - rect.right), ...(below ? { top: rect.bottom + 4 } : { bottom: window.innerHeight - rect.top + 4 }) });
  };
  useEffect(() => {
    if (!open) return;
    const outside = (e: Event) => {
      if (!box.current?.contains(e.target as Node)) setOpen(null);
    };
    const escape = (e: KeyboardEvent) => e.key === "Escape" && setOpen(null);
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [open]);
  const choose = (action: () => void) => () => {
    setOpen(null);
    action();
  };
  return (
    <div className="more" ref={box}>
      <button
        type="button"
        className="btn small"
        aria-haspopup="menu"
        aria-expanded={open !== null}
        aria-label={`More actions for ${source.name}`}
        title="More actions"
        onClick={toggle}
      >
        <Icon name="more" size={14} />
      </button>
      {open && (
        <div className="menu fixed" role="menu" style={open}>
          <button type="button" role="menuitem" onClick={choose(onView)}
            title="Show its waveform below the timeline (show several to compare them)">
            {viewing ? "Hide waveform" : "Show waveform"}
          </button>
          {source.generated && (
            <button type="button" role="menuitem" disabled={busy} onClick={choose(onExport)}
              title="Export this file as it is, in the format chosen in the toolbar">
              Export this file…
            </button>
          )}
          <button type="button" role="menuitem" disabled={blocker !== null} onClick={choose(onRemove)}>
            Remove from library
          </button>
          {blocker && <p className="menu-note muted">{blocker}</p>}
          {!blocker && <p className="menu-note muted">The file itself is not deleted.</p>}
        </div>
      )}
    </div>
  );
}

export function Library({ sources, busy, onImport, onInsert, onIsolate, onExport, onRemove, removeBlocker, playingId, onAudition, viewingIds, onView }: Props) {
  return (
    <aside className="library" aria-label="Audio library">
      <div className="panel-head">
        <h2>Library</h2>
        <button type="button" className="btn primary small" onClick={onImport}>
          <Icon name="import" size={15} /> Import
        </button>
      </div>
      {sources.length === 0 ? (
        <p className="muted pad">Imported audio appears here. Supports WAV, MP3, FLAC, M4A, OGG and video files.</p>
      ) : (
        <ul className="source-list">
          {arrange(sources).map(({ source, from }) => (
            <li key={source.id} className={from ? "source derived" : "source"}>
              <div className="source-name" title={source.name}>
                {source.name}
              </div>
              <div className="muted source-meta">
                {formatDuration(source.duration)} · {channelLabel(source.channels)} ·{" "}
                {(source.sampleRate / 1000).toFixed(source.sampleRate % 1000 ? 1 : 0)} kHz
                {from && <> · made from {from.name}</>}
              </div>
              <div className="source-actions">
                <button
                  type="button"
                  className="btn small"
                  aria-pressed={playingId === source.id}
                  onClick={() => onAudition(source.id)}
                  title={playingId === source.id ? "Pause" : "Listen to this file without adding it to the timeline (pressing again carries on)"}
                >
                  <Icon name={playingId === source.id ? "pause" : "play"} size={14} />{" "}
                  {playingId === source.id ? "Pause" : "Play"}
                </button>
                <button
                  type="button"
                  className="btn small"
                  onClick={() => onInsert(source.id)}
                  title="Insert at the playhead"
                >
                  <Icon name="insert" size={14} /> Insert
                </button>
                <button
                  type="button"
                  className="btn small"
                  disabled={busy}
                  onClick={() => onIsolate(source.id)}
                  title="Remove everything but the speaking voice"
                >
                  <Icon name="wave" size={14} /> Isolate…
                </button>
                <MoreMenu
                  source={source}
                  busy={busy}
                  viewing={viewingIds.includes(source.id)}
                  onView={() => onView(source.id)}
                  onExport={() => onExport(source.id)}
                  onRemove={() => onRemove(source.id)}
                  blocker={removeBlocker(source.id)}
                />
              </div>
            </li>
          ))}
        </ul>
      )}
    </aside>
  );
}
