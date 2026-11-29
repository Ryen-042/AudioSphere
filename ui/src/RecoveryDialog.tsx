import { useEffect, useRef } from "react";
import type { HistoryEntry } from "./api.ts";
import { formatWhen } from "./format.ts";

interface Props {
  entry: HistoryEntry;
  onRestore(): void;
  onDismiss(): void;
}

/** Offered at start-up when AudioSphere closed with edits that were never saved. */
export function RecoveryDialog({ entry, onRestore, onDismiss }: Props) {
  const first = useRef<HTMLButtonElement>(null);
  useEffect(() => first.current?.focus(), []);
  return (
    <div className="scrim">
      <div className="dialog" role="alertdialog" aria-modal="true" aria-labelledby="recovery-title">
        <h2 id="recovery-title">Carry on with your unsaved work?</h2>
        <p>
          AudioSphere closed with changes to <b>{entry.title}</b> that were not saved to a project file. It was last
          edited <b>{formatWhen(entry.modified)}</b>.
        </p>
        <p className="muted">It stays in the history (the Open menu's arrow), so you can open it later.</p>
        <div className="dialog-actions">
          <span className="spacer" />
          <button type="button" className="btn" onClick={onDismiss}>
            Not now
          </button>
          <button type="button" className="btn primary" ref={first} onClick={onRestore}>
            Open it
          </button>
        </div>
      </div>
    </div>
  );
}
