import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { META_FIELDS } from "./types.ts";
import type { MetaKey, Source } from "./types.ts";

type Fields = Record<MetaKey, string>;

interface Props {
  heading: string;
  /** What these details are and where they go. */
  intro: ReactNode;
  fields: Fields;
  /** A picture the page can show, or null. */
  cover: string | null;
  onChooseCover(): void;
  onRemoveCover(): void;
  /** Controls between the explanation and the form. */
  top?: ReactNode;
  /** More controls under the form. */
  extra?: ReactNode;
  /** The buttons at the bottom; they get the fields as typed so far. */
  actions(draft: Fields): ReactNode;
  onClose(): void;
}

/** The title, artist, cover and so on: one form for the project's details and for a single file's. */
export function DetailsDialog({ heading, intro, fields, cover, onChooseCover, onRemoveCover, top, extra, actions, onClose }: Props) {
  const [draft, setDraft] = useState(fields);
  const first = useRef<HTMLInputElement>(null);
  // the engine changing them (another file's details taken over) replaces what is being typed
  useEffect(() => setDraft(fields), [fields]);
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
        <h2 id="details-title">{heading}</h2>
        <p className="muted">{intro}</p>
        {top}

        <div className="details-layout">
          <div className="cover">
            {cover ? <img src={cover} alt="The cover picture" /> : <div className="cover-empty muted">No cover</div>}
            <button type="button" className="btn small" onClick={onChooseCover}>
              {cover ? "Change cover…" : "Choose cover…"}
            </button>
            {cover && (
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
        {extra}
        <div className="dialog-actions">{actions(draft)}</div>
      </div>
    </div>
  );
}

/** Take the details of a library file as the project's. */
export function TakeFrom({ sources, onTake }: { sources: Source[]; onTake(sourceId: string): void }) {
  const [from, setFrom] = useState("");
  const only = sources.length === 1 ? sources[0]!.id : "";
  if (sources.length === 0) return null;
  const chosen = from || only; // a single library file is already picked
  return (
    <div className="row">
      <label className="check">
        Import the details of{" "}
        <select value={chosen} onChange={(e) => setFrom(e.target.value)} aria-label="A library file to import the details from">
          <option value="">a library file…</option>
          {sources.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </select>
      </label>
      <button type="button" className="btn small" disabled={chosen === ""} onClick={() => onTake(chosen)}>
        Import
      </button>
    </div>
  );
}
