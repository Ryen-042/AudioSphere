import { useEffect, useRef } from "react";
import type { MissingFile } from "./types.ts";

interface Props {
  missing: MissingFile[];
  busy: boolean;
  onLocate(id: string): void;
  onCancel(): void;
}

/** Shown when a project refers to files that are no longer where they were saved. */
export function Relink({ missing, busy, onLocate, onCancel }: Props) {
  const first = useRef<HTMLButtonElement>(null);
  useEffect(() => first.current?.focus(), []);

  return (
    <div
      className="scrim"
      onKeyDown={(e) => e.key === "Escape" && onCancel()}
    >
      <div className="dialog" role="dialog" aria-modal="true" aria-labelledby="relink-title">
        <h2 id="relink-title">Some audio files are missing</h2>
        <p className="muted">
          These files are not where the project saved them. Locate each one; files that were moved
          together are found beside it. The project opens once none are missing.
        </p>
        <ul>
          {missing.map((file, i) => (
            <li key={file.id}>
              <span className="file-name" title={file.name}>
                {file.name}
              </span>
              <button
                type="button"
                className="btn"
                ref={i === 0 ? first : undefined}
                disabled={busy}
                onClick={() => onLocate(file.id)}
              >
                Locate…
              </button>
            </li>
          ))}
        </ul>
        <div className="dialog-actions">
          <button type="button" className="btn" onClick={onCancel}>
            Cancel
          </button>
        </div>
      </div>
    </div>
  );
}
