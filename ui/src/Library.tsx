import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { formatDuration } from "./format.ts";
import { Icon } from "./icons.tsx";
import type { Source } from "./types.ts";

export const MIN_LIBRARY_WIDTH = 220;
export const MAX_LIBRARY_WIDTH = 700;

interface Props {
  /** The panel is hidden (the toolbar button brings it back). */
  hidden: boolean;
  width: number;
  onResize(width: number): void;
  onResized(width: number): void;
  onHide(): void;
  /** Puts a file under another (a group), or on its own again with null. Nothing leaves the library. */
  onGroup(id: string, parent: string | null): void;
  canGroupUnder(id: string, parent: string): boolean;
  sources: Source[];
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
  /** Opens the details (title, artist, cover...) written in an imported file. */
  onDetails(id: string): void;
}

const channelLabel = (n: number) => (n === 1 ? "mono" : n === 2 ? "stereo" : `${n} ch`);

interface Row {
  source: Source;
  from: Source | null;
  /** How many files are grouped under this one (any depth). */
  members: number;
}

/**
 * The files in order: each group's members follow it (files made by Isolate join
 * the group of the file they were made from). Members of a collapsed group are left out.
 */
function arrange(sources: Source[], collapsed: ReadonlySet<string>): Row[] {
  const byId = new Map(sources.map((s) => [s.id, s]));
  // madeFrom is the group; a project saved before groups existed only has the voice's origin
  const parentOf = (s: Source) => byId.get((s.madeFrom !== undefined ? s.madeFrom : s.origin) ?? "") ?? null;
  const childrenOf = (s: Source) => sources.filter((c) => parentOf(c) === s);
  const seen = new Set<string>(); // a damaged project could make files point at each other
  const count = (s: Source, guard = new Set<string>()): number => {
    if (guard.has(s.id)) return 0;
    guard.add(s.id);
    return childrenOf(s).reduce((sum, c) => sum + 1 + count(c, guard), 0);
  };
  const rows: Row[] = [];
  const add = (source: Source, from: Source | null) => {
    if (seen.has(source.id)) return;
    seen.add(source.id);
    rows.push({ source, from, members: count(source) });
    if (collapsed.has(source.id)) return;
    for (const child of childrenOf(source)) add(child, source);
  };
  for (const root of sources.filter((s) => parentOf(s) === null)) add(root, null);
  return rows;
}

/** The less common actions of one file, behind a "More" button. */
function MoreMenu({ source, onView, viewing, onExport, targets, inGroup, onGroup }: {
  source: Source;
  viewing: boolean;
  onView(): void;
  onExport(): void;
  /** The files it could be grouped under. */
  targets: Source[];
  inGroup: boolean;
  onGroup(parent: string | null): void;
}) {
  const [open, setOpen] = useState(false);
  const [choosing, setChoosing] = useState(false); // the list of groups to add it to
  const box = useRef<HTMLDivElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState<{ top: number; left: number } | null>(null);
  const close = () => {
    setOpen(false);
    setChoosing(false);
  };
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
  }, [open, choosing]);
  useEffect(() => {
    if (!open) return;
    const outside = (e: Event) => {
      if (!box.current?.contains(e.target as Node) && !menu.current?.contains(e.target as Node)) close();
    };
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
    close();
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
        onClick={() => (open ? close() : setOpen(true))}
      >
        <Icon name="more" size={14} />
      </button>
      {open && (
        <div className="menu fixed" role="menu" ref={menu} style={place ?? { top: 0, left: 0, visibility: "hidden" }}>
          {choosing ? (
            <>
              <p className="menu-head muted">Add to the group of…</p>
              <div className="menu-list">
                {targets.map((t) => (
                  <button key={t.id} type="button" role="menuitem" title={t.name} onClick={choose(() => onGroup(t.id))}>
                    <span className="menu-name">{t.name}</span>
                  </button>
                ))}
              </div>
              <button type="button" role="menuitem" onClick={() => setChoosing(false)}>
                Back
              </button>
            </>
          ) : (
            <>
              <button type="button" role="menuitem" onClick={choose(onView)}
                title="Show its waveform below the timeline (show several to compare them)">
                {viewing ? "Hide waveform" : "Show waveform"}
              </button>
              {source.generated && (
                <button type="button" role="menuitem" onClick={choose(onExport)}
                  title="Export this file as it is, in the format chosen in the toolbar">
                  Export this file…
                </button>
              )}
              {targets.length > 0 && (
                <button type="button" role="menuitem" onClick={() => setChoosing(true)}>
                  {inGroup ? "Move to another group…" : "Add to a group…"}
                </button>
              )}
              {inGroup && (
                <button type="button" role="menuitem" onClick={choose(() => onGroup(null))}
                  title="Takes it out of its group; it stays in the library">
                  Remove from group
                </button>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}

/** The divider on the library's right edge: drag, or use the arrow keys. */
function Divider({ width, onResize, onResized }: { width: number; onResize(w: number): void; onResized(w: number): void }) {
  const drag = useRef<{ x: number; width: number; last: number } | null>(null);
  const clamp = (value: number) => Math.round(Math.min(MAX_LIBRARY_WIDTH, Math.max(MIN_LIBRARY_WIDTH, value)));
  return (
    <div
      className="library-resizer"
      role="separator"
      aria-orientation="vertical"
      aria-label="Library width. Drag, or use the left and right arrow keys."
      aria-valuemin={MIN_LIBRARY_WIDTH}
      aria-valuemax={MAX_LIBRARY_WIDTH}
      aria-valuenow={width}
      tabIndex={0}
      title="Drag to change the library's width"
      onPointerDown={(e) => {
        e.currentTarget.setPointerCapture(e.pointerId);
        drag.current = { x: e.clientX, width, last: width };
      }}
      onPointerMove={(e) => {
        if (!drag.current) return;
        drag.current.last = clamp(drag.current.width + e.clientX - drag.current.x);
        onResize(drag.current.last);
      }}
      onPointerUp={() => {
        if (drag.current) onResized(drag.current.last);
        drag.current = null;
      }}
      onKeyDown={(e) => {
        if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
        e.preventDefault();
        onResized(clamp(width + (e.key === "ArrowRight" ? 16 : -16)));
      }}
    />
  );
}

export function Library(p: Props) {
  const { sources, playingId, viewingIds } = p;
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const toggleGroup = (id: string) =>
    setCollapsed((current) => {
      const next = new Set(current);
      if (!next.delete(id)) next.add(id);
      return next;
    });

  return (
    <aside className={p.hidden ? "library collapsed" : "library"} aria-label="Audio library" aria-hidden={p.hidden}>
      <div className="panel-head">
        <h2>Library</h2>
        <span className="panel-actions">
          <button type="button" className="btn primary small" onClick={p.onImport}>
            <Icon name="import" size={15} /> Import
          </button>
          <button type="button" className="btn small icon" onClick={p.onHide} aria-label="Hide the library" title="Hide the library (Ctrl+B)">
            <Icon name="panel" size={15} />
          </button>
        </span>
      </div>
      {sources.length === 0 ? (
        <p className="muted pad">Imported audio appears here. Supports WAV, MP3, FLAC, M4A, OGG and video files.</p>
      ) : (
        <ul className="source-list">
          {arrange(sources, collapsed).map(({ source, from, members }) => {
            const blocker = p.removeBlocker(source.id);
            return (
              <li key={source.id} className={from ? "source derived" : "source"}>
                <button
                  type="button"
                  className="source-remove"
                  aria-label={`Remove ${source.name} from the library`}
                  aria-disabled={blocker !== null}
                  title={blocker ?? "Remove from the library (the file itself is not deleted)"}
                  onClick={() => p.onRemove(source.id)}
                >
                  <Icon name="close" size={14} />
                </button>
                <div className="source-name" title={source.name}>
                  {members > 0 && (
                    <button
                      type="button"
                      className="group-toggle"
                      aria-expanded={!collapsed.has(source.id)}
                      aria-label={`${collapsed.has(source.id) ? "Show" : "Hide"} the ${members} grouped ${members === 1 ? "file" : "files"}`}
                      title={`${collapsed.has(source.id) ? "Show" : "Hide"} the ${members} grouped ${members === 1 ? "file" : "files"}`}
                      onClick={() => toggleGroup(source.id)}
                    >
                      <Icon name="chevron" size={13} />
                    </button>
                  )}
                  <span className="source-title">{source.name}</span>
                  {members > 0 && collapsed.has(source.id) && <span className="muted"> +{members}</span>}
                </div>
                {source.details && (
                  <div className="source-details" title={`${source.details} (written in the file)`}>
                    {source.details}
                  </div>
                )}
                <div className="muted source-meta">
                  {formatDuration(source.duration)} · {channelLabel(source.channels)} ·{" "}
                  {(source.sampleRate / 1000).toFixed(source.sampleRate % 1000 ? 1 : 0)} kHz
                  {from && <> · in the group of {from.name}</>}
                </div>
                <div className="source-actions">
                  <button
                    type="button"
                    className="btn small"
                    aria-pressed={playingId === source.id}
                    onClick={() => p.onAudition(source.id)}
                    title={playingId === source.id ? "Pause" : "Listen to this file without adding it to the timeline (pressing again carries on)"}
                  >
                    <Icon name={playingId === source.id ? "pause" : "play"} size={14} />{" "}
                    {playingId === source.id ? "Pause" : "Play"}
                  </button>
                  <button type="button" className="btn small" onClick={() => p.onInsert(source.id)} title="Insert at the playhead">
                    <Icon name="insert" size={14} /> Insert
                  </button>
                  <button
                    type="button"
                    className="btn small"
                    onClick={() => p.onIsolate(source.id)}
                    title="Remove everything but the speaking voice"
                  >
                    <Icon name="wave" size={14} /> Isolate…
                  </button>
                  {!source.generated && (
                    <button
                      type="button"
                      className="btn small icon-only"
                      aria-label={`Details of ${source.name}: title, artist, cover`}
                      title="Details: title, artist, cover… (edit them, and save them into the file)"
                      onClick={() => p.onDetails(source.id)}
                    >
                      <Icon name="tag" size={14} />
                    </button>
                  )}
                  <MoreMenu
                    source={source}
                    viewing={viewingIds.includes(source.id)}
                    onView={() => p.onView(source.id)}
                    onExport={() => p.onExport(source.id)}
                    targets={sources.filter((t) => t.id !== source.id && t.id !== from?.id && p.canGroupUnder(source.id, t.id))}
                    inGroup={from !== null}
                    onGroup={(parent) => p.onGroup(source.id, parent)}
                  />
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {!p.hidden && <Divider width={p.width} onResize={p.onResize} onResized={p.onResized} />}
    </aside>
  );
}
