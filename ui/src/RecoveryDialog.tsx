import { useEffect, useRef } from "react";

interface Props {
  /** When the automatic copy was written, in seconds since 1970. */
  modified: number;
  onRestore(): void;
  onDiscard(): void;
}

/** Offered at start-up when AudioSphere closed with edits that were never saved. */
export function RecoveryDialog({ modified, onRestore, onDiscard }: Props) {
  const first = useRef<HTMLButtonElement>(null);
  useEffect(() => first.current?.focus(), []);
  return (
    <div className="scrim">
      <div className="dialog" role="alertdialog" aria-modal="true" aria-labelledby="recovery-title">
        <h2 id="recovery-title">Restore your unsaved work?</h2>
        <p>
          AudioSphere closed with changes that were not saved in a project. An automatic copy from{" "}
          <b>{new Date(modified * 1000).toLocaleString()}</b> was kept.
        </p>
        <div className="dialog-actions">
          <span className="spacer" />
          <button type="button" className="btn" onClick={onDiscard}>
            Discard it
          </button>
          <button type="button" className="btn primary" ref={first} onClick={onRestore}>
            Restore
          </button>
        </div>
      </div>
    </div>
  );
}
