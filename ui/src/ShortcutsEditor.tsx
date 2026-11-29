import { useEffect, useState } from "react";
import { DEFAULT_BINDINGS, SHORTCUTS, bindings, changes, comboOf, problem, showCombo } from "./shortcuts.ts";
import type { Bindings, ShortcutId } from "./shortcuts.ts";

interface Props {
  saved: Record<string, string>;
  onChange(changed: Record<string, string>): void;
}

/** The list of shortcuts, each with a button that waits for the new keys. */
export function ShortcutsEditor({ saved, onChange }: Props) {
  const [listening, setListening] = useState<ShortcutId | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const keys = bindings(saved);
  const set = (next: Bindings) => onChange(changes(next));

  useEffect(() => {
    if (listening === null) return;
    // ahead of every other key handler, so the keys pressed are not also used as a shortcut
    const onKey = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopImmediatePropagation();
      if (e.key === "Escape") return setListening(null);
      const combo = comboOf(e);
      if (combo === null) return;
      const why = problem(keys, listening, combo);
      setMessage(why);
      if (why) return;
      set({ ...keys, [listening]: combo });
      setListening(null);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  });

  return (
    <>
      <ul className="shortcut-list">
        {SHORTCUTS.map((s) => (
          <li key={s.id}>
            <span>{s.label}</span>
            <button
              type="button"
              className={`btn small${listening === s.id ? " listening" : ""}`}
              aria-label={`${s.label}: ${showCombo(keys[s.id])}. Press to change.`}
              onClick={() => {
                setMessage(null);
                setListening(listening === s.id ? null : s.id);
              }}
            >
              {listening === s.id ? "Press the keys…" : showCombo(keys[s.id])}
            </button>
            {keys[s.id] !== DEFAULT_BINDINGS[s.id] && (
              <button type="button" className="btn small" onClick={() => {
                  const why = problem(keys, s.id, s.key);
                  setMessage(why);
                  if (!why) set({ ...keys, [s.id]: s.key });
                }} title={`Back to ${showCombo(s.key)}`}>
                Reset
              </button>
            )}
          </li>
        ))}
      </ul>
      {message && <p className="warn">{message}</p>}
      <div className="row">
        <button type="button" className="btn" disabled={Object.keys(changes(keys)).length === 0} onClick={() => onChange({})}>
          Reset all shortcuts
        </button>
        <span className="muted">Click a shortcut, then press the new keys. Escape cancels.</span>
      </div>
    </>
  );
}
