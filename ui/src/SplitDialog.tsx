import { useEffect, useMemo, useRef, useState } from "react";
import { formatTime, parseTimestamps } from "./format.ts";

interface Props {
  duration: number;
  playhead: number;
  onApply(times: number[]): void;
  onCancel(): void;
}

/** Cut the timeline at typed times instead of placing the playhead for each cut. */
export function SplitDialog({ duration, playhead, onApply, onCancel }: Props) {
  const [text, setText] = useState("");
  const field = useRef<HTMLTextAreaElement>(null);
  useEffect(() => field.current?.focus(), []);

  const { times, errors } = useMemo(() => parseTimestamps(text), [text]);
  const usable = times.filter((t) => t > 0 && t < duration);
  const outside = times.length - usable.length;

  return (
    <div className="scrim" onKeyDown={(e) => e.key === "Escape" && onCancel()}>
      <div className="dialog" role="dialog" aria-modal="true" aria-labelledby="split-title">
        <h2 id="split-title">Split at timestamps</h2>
        <p className="muted">
          Type the times to cut at, separated by spaces, commas or new lines: seconds (<code>90.5</code>) or clock time
          (<code>1:30.5</code>, <code>0:01:30</code>). The timeline is {formatTime(duration)} long.
        </p>
        <textarea
          ref={field}
          rows={4}
          value={text}
          placeholder="e.g. 0:30, 1:15.5, 2:00"
          aria-label="Timestamps to split at"
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && usable.length > 0) onApply(usable);
          }}
        />
        <p className="split-summary" aria-live="polite">
          {usable.length === 0
            ? "No split points yet."
            : `${usable.length} split point${usable.length === 1 ? "" : "s"}: ${usable.map(formatTime).join(", ")}`}
        </p>
        {outside > 0 && (
          <p className="warn">
            {outside} time{outside === 1 ? " is" : "s are"} outside the timeline and will be ignored.
          </p>
        )}
        {errors.map((message) => (
          <p key={message} className="warn">
            {message}
          </p>
        ))}
        <div className="dialog-actions">
          <button
            type="button"
            className="btn"
            onClick={() => setText((t) => (t.trim() ? `${t.trim()}, ` : "") + formatTime(playhead))}
            title="Add the current playhead position"
          >
            Add playhead
          </button>
          <span className="spacer" />
          <button type="button" className="btn" onClick={onCancel}>
            Cancel
          </button>
          <button type="button" className="btn primary" disabled={usable.length === 0} onClick={() => onApply(usable)}>
            Split
          </button>
        </div>
      </div>
    </div>
  );
}
