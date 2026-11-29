import { useEffect, useRef } from "react";
import type { HistoryEntry } from "./api.ts";
import { formatWhen } from "./format.ts";

interface Props {
  entry: HistoryEntry;
  onRestore(): void;
  onDiscard(): void;
}

/** Offered at start-up when AudioSphere closed with edits that were never saved. */
export function RecoveryDialog({ entry, onRestore, onDiscard }: Props) {
  const first = useRef<HTMLButtonElement>(null);
  useEffect(() => first.current?.focus(), []);
  return (
    <div className="scrim">
      <div className="dialog" role="alertdialog" aria-modal="true" aria-labelledby="recovery-title">
        <h2 id="recovery-title">Restore your unsaved work?</h2>
        <p>
          AudioSphere closed with changes that were not saved in a project: <b>{entry.title}</b>, last edited{" "}
          <b>{formatWhen(entry.modified)}</b>.
        </p>
        <p className="muted">Restoring keeps this copy in the history (Open menu), so nothing is overwritten.</p>
        <div className="dialog-actions">
          <span className="spacer" />
          <button type="button" className="btn" onClick={onDiscard}>
            Delete it
          </button>
          <button type="button" className="btn primary" ref={first} onClick={onRestore}>
            Restore
          </button>
        </div>
      </div>
    </div>
  );
}
