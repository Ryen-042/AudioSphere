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
  /** The file whose waveform is shown below the timeline, if any. */
  /** Files whose waveform is shown below the timeline (several can be, to compare them). */
  viewingIds: string[];
  onView(id: string): void;
}

const channelLabel = (n: number) => (n === 1 ? "mono" : n === 2 ? "stereo" : `${n} ch`);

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
          {sources.map((source) => (
            <li key={source.id} className="source">
              <div className="source-name" title={source.name}>
                {source.name}
              </div>
              <div className="muted source-meta">
                {formatDuration(source.duration)} · {channelLabel(source.channels)} ·{" "}
                {(source.sampleRate / 1000).toFixed(source.sampleRate % 1000 ? 1 : 0)} kHz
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
                  aria-pressed={viewingIds.includes(source.id)}
                  onClick={() => onView(source.id)}
                  title={
                    viewingIds.includes(source.id)
                      ? "Hide its waveform"
                      : "Show its waveform below the timeline (show several to compare them)"
                  }
                >
                  <Icon name="wave" size={14} /> Waveform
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
                <button
                  type="button"
                  className="btn small"
                  disabled={removeBlocker(source.id) !== null}
                  onClick={() => onRemove(source.id)}
                  title={removeBlocker(source.id) ?? "Remove this file from the library (the file itself is not deleted)"}
                >
                  <Icon name="trash" size={14} /> Remove
                </button>
                {source.generated && (
                  <button
                    type="button"
                    className="btn small"
                    disabled={busy}
                    onClick={() => onExport(source.id)}
                    title="Export this file as it is, in the format chosen in the toolbar"
                  >
                    <Icon name="export" size={14} /> Export
                  </button>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
    </aside>
  );
}
