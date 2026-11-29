import { useEffect, useRef, useState } from "react";
import { META_FIELDS } from "./types.ts";
import type { MetaKey, Metadata, Source } from "./types.ts";

interface Props {
  metadata: Metadata;
  /** Library files whose details can be taken over. */
  sources: Source[];
  onSave(fields: Record<MetaKey, string>): void;
  onChooseCover(): void;
  onRemoveCover(): void;
  onTakeFrom(sourceId: string): void;
  onClose(): void;
}

/** The title, artist, cover and so on that an export writes into the file. */
export function DetailsDialog({ metadata, sources, onSave, onChooseCover, onRemoveCover, onTakeFrom, onClose }: Props) {
  const [draft, setDraft] = useState(metadata.fields);
  const [from, setFrom] = useState("");
  const first = useRef<HTMLInputElement>(null);
  // taking a file's details (or the engine changing them) replaces what is being typed
  useEffect(() => setDraft(metadata.fields), [metadata.fields]);
  useEffect(() => first.current?.focus(), []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      onClose();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  return (
    <div className="scrim">
      <div className="dialog wide" role="dialog" aria-modal="true" aria-labelledby="details-title">
        <h2 id="details-title">Details for the exported file</h2>
        <p className="muted">
          Written into the file by Export (title, artist and so on show up in players and on devices).
          {metadata.from && <> They were taken from <b>{metadata.from}</b>.</>}
        </p>

        <div className="details-layout">
          <div className="cover">
            {metadata.cover ? <img src={metadata.cover} alt="The cover picture" /> : <div className="cover-empty muted">No cover</div>}
            <button type="button" className="btn small" onClick={onChooseCover}>
              {metadata.cover ? "Change cover…" : "Choose cover…"}
            </button>
            {metadata.cover && (
              <button type="button" className="btn small" onClick={onRemoveCover}>
                Remove cover
              </button>
            )}
          </div>
          <div className="details-grid">
            {META_FIELDS.map((f, i) => (
              <label key={f.key} className={f.key === "comment" ? "wide-field" : undefined}>
                {f.label}
                <input
                  ref={i === 0 ? first : undefined}
                  type="text"
                  maxLength={500}
                  value={draft[f.key]}
                  onChange={(e) => setDraft({ ...draft, [f.key]: e.target.value })}
                />
              </label>
            ))}
          </div>
        </div>
        <p className="muted">WAV files keep the text but have no place for a cover. Album artist is not kept in WAV files.</p>

        {sources.length > 0 && (
          <div className="row">
            <label className="check">
              Take the details of{" "}
              <select value={from} onChange={(e) => setFrom(e.target.value)} aria-label="A library file to take the details from">
                <option value="">a library file…</option>
                {sources.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>
            </label>
            <button type="button" className="btn small" disabled={from === ""} onClick={() => onTakeFrom(from)}>
              Take them
            </button>
          </div>
        )}

        <div className="dialog-actions">
          <span className="spacer" />
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="btn primary"
            onClick={() => {
              onSave(draft);
              onClose();
            }}
          >
            Save
          </button>
        </div>
      </div>
    </div>
  );
}
