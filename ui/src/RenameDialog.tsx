import { useEffect, useRef, useState } from "react";

interface Props {
  /** The file's own name, shown when the field is left empty. */
  fallback: string;
  value: string;
  onSave(name: string): void;
  onClose(): void;
}

/** Gives a clip a name of its own (empty goes back to the file's name). */
export function RenameDialog({ fallback, value, onSave, onClose }: Props) {
  const [name, setName] = useState(value);
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => field.current?.select(), []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && (e.stopPropagation(), onClose());
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);
  return (
    <div className="scrim">
      <form
        className="dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="rename-title"
        onSubmit={(e) => {
          e.preventDefault();
          onSave(name);
        }}
      >
        <h2 id="rename-title">Rename the clip</h2>
        <label>
          Name
          <input ref={field} type="text" maxLength={80} value={name} placeholder={fallback} onChange={(e) => setName(e.target.value)} />
        </label>
        <p className="muted">Leave it empty to use the file's name ({fallback}). Names are also used for chapters.</p>
        <div className="dialog-actions">
          <span className="spacer" />
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn primary">
            Rename
          </button>
        </div>
      </form>
    </div>
  );
}
