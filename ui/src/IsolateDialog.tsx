import { useEffect, useState } from "react";
import { plainDuration } from "./format.ts";
import type { Hardware, IsolationMethod } from "./types.ts";

interface Props {
  methods: IsolationMethod[];
  /** What is about to be processed, for the title ("the selected part", a file's name). */
  target: string;
  /** Seconds of audio the model will process. */
  seconds: number;
  hardware: Hardware | null;
  initial: string;
  onRun(methodId: string): void;
  onCancel(): void;
  /** Open the dialog for adding and testing models of your own. */
  onModels(): void;
}

/** How long a method takes on this machine, as a sentence. */
export function estimateText(method: IsolationMethod, seconds: number, hardware: Hardware | null): string {
  if (method.cpuSecondsPerSecond === null) return "Not measured yet: test this model to find out";
  if (hardware?.device === "cuda") {
    return `Faster than on a CPU (the CPU estimate is about ${plainDuration(seconds * method.cpuSecondsPerSecond)}; not measured on a GPU)`;
  }
  // loading a large model adds a fixed delay on top of the per-second cost
  return `About ${plainDuration(seconds * method.cpuSecondsPerSecond)} on this CPU, plus a short model load`;
}

/** Choose how to isolate, with what each method does, its pros and cons, and how long it takes. */
export function IsolateDialog({ methods, target, seconds, hardware, initial, onRun, onCancel, onModels }: Props) {
  const usable = (id: string) => methods.some((m) => m.id === id && !m.problem);
  const [chosen, setChosen] = useState(usable(initial) ? initial : methods.find((m) => !m.problem)?.id);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onCancel();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onCancel]);

  return (
    <div className="scrim">
      <div className="dialog wide" role="dialog" aria-modal="true" aria-labelledby="isolate-title">
        <h2 id="isolate-title">Isolate {target}</h2>
        <p className="muted">
          {plainDuration(seconds)} of audio will be processed. Pick the tool that matches your recording:
        </p>
        <div className="methods" role="radiogroup" aria-label="Isolation method">
          {methods.map((m) => (
            <label key={m.id} className={`method${chosen === m.id ? " chosen" : ""}${m.problem ? " unusable" : ""}`}>
              <input
                type="radio"
                name="method"
                value={m.id}
                checked={chosen === m.id}
                disabled={m.problem !== null}
                onChange={() => setChosen(m.id)}
              />
              <div>
                <strong>
                  {m.name}
                  {m.custom && <span className="badge">Your model</span>}
                </strong>
                <span className="method-summary">{m.summary}</span>
                {m.problem && <p className="warn">{m.problem}</p>}
                <p>{m.does}</p>
                <ul className="pros">
                  {m.pros.map((p) => (
                    <li key={p}>{p}</li>
                  ))}
                </ul>
                <ul className="cons">
                  {m.cons.map((c) => (
                    <li key={c}>{c}</li>
                  ))}
                </ul>
                <p className="method-speed">
                  <b>Speed:</b> {estimateText(m, seconds, hardware)}
                </p>
                <p className="muted">
                  Makes two files in the library: <b>{m.outputs[0]}</b> and <b>{m.outputs[1]}</b>.
                </p>
              </div>
            </label>
          ))}
        </div>
        <div className="dialog-actions">
          <button type="button" className="btn" onClick={onModels}>
            Add or test your own models…
          </button>
          <span className="spacer" />
          <button type="button" className="btn" onClick={onCancel}>
            Cancel
          </button>
          <button type="button" className="btn primary" disabled={!chosen} onClick={() => chosen && onRun(chosen)}>
            Isolate
          </button>
        </div>
      </div>
    </div>
  );
}
