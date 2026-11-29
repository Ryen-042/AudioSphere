import { useEffect, useLayoutEffect, useRef, useState } from "react";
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

/** Files made by Isolate (the voice and the background) sit under the file they came from. */
function arrange(sources: Source[]): { source: Source; from: Source | null }[] {
  const byId = new Map(sources.map((s) => [s.id, s]));
  const parentOf = (s: Source) => byId.get(s.madeFrom ?? s.origin ?? "") ?? null;
  const rows: { source: Source; from: Source | null }[] = [];
  const seen = new Set<string>(); // a damaged project could make files point at each other
  const add = (source: Source, from: Source | null) => {
    if (seen.has(source.id)) return;
    seen.add(source.id);
    rows.push({ source, from });
    for (const child of sources.filter((s) => parentOf(s) === source)) add(child, source);
  };
  for (const root of sources.filter((s) => parentOf(s) === null)) add(root, null);
  return rows;
}

/** The less common actions of one file, behind a "More" button. */
function MoreMenu({ source, busy, onView, viewing, onExport }: {
  source: Source;
  busy: boolean;
  viewing: boolean;
  onView(): void;
  onExport(): void;
}) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState<{ top: number; left: number } | null>(null);
  // The list scrolls and would clip the menu, so it is placed on the screen: below the button if it fits,
  // else above, and always inside the window.
  useLayoutEffect(() => {
    if (!open || !box.current || !menu.current) return setPlace(null);
    const anchor = box.current.getBoundingClientRect();
    const size = menu.current.getBoundingClientRect();
    const margin = 8;
    const clamp = (value: number, max: number) => Math.min(Math.max(value, margin), Math.max(margin, max));
    const fitsBelow = anchor.bottom + 4 + size.height <= window.innerHeight - margin;
    setPlace({
      top: clamp(fitsBelow ? anchor.bottom + 4 : anchor.top - size.height - 4, window.innerHeight - size.height - margin),
      left: clamp(anchor.right - size.width, window.innerWidth - size.width - margin),
    });
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const outside = (e: Event) => {
      if (!box.current?.contains(e.target as Node) && !menu.current?.contains(e.target as Node)) setOpen(false);
    };
    const close = () => setOpen(false);
    const escape = (e: KeyboardEvent) => e.key === "Escape" && close();
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    window.addEventListener("resize", close);
    document.addEventListener("scroll", close, true); // the list scrolled: the button moved
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", escape);
      window.removeEventListener("resize", close);
      document.removeEventListener("scroll", close, true);
    };
  }, [open]);
  const choose = (action: () => void) => () => {
    setOpen(false);
    action();
  };
  return (
    <div className="more" ref={box}>
      <button
        type="button"
        className="btn small"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`More actions for ${source.name}`}
        title="More actions"
        onClick={() => setOpen((o) => !o)}
      >
        <Icon name="more" size={14} />
      </button>
      {open && (
        <div className="menu fixed" role="menu" ref={menu} style={place ?? { top: 0, left: 0, visibility: "hidden" }}>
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
              <button
                type="button"
                className="source-remove"
                aria-label={`Remove ${source.name} from the library`}
                aria-disabled={removeBlocker(source.id) !== null}
                title={removeBlocker(source.id) ?? "Remove from the library (the file itself is not deleted)"}
                onClick={() => onRemove(source.id)}
              >
                <Icon name="close" size={14} />
              </button>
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
                />
              </div>
            </li>
          ))}
        </ul>
      )}
    </aside>
  );
}
