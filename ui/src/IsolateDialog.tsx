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
  /** Offered when comparing makes sense (one file or one part): run several methods on the same audio. */
  onCompare?(methodIds: string[]): void;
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
export function IsolateDialog({ methods, target, seconds, hardware, initial, onRun, onCompare, onCancel, onModels }: Props) {
  const usable = (id: string) => methods.some((m) => m.id === id && !m.problem);
  const [chosen, setChosen] = useState(usable(initial) ? initial : methods.find((m) => !m.problem)?.id);
  const [comparing, setComparing] = useState(false);
  const [picked, setPicked] = useState<string[]>([]); // the methods to compare
  const toggle = (id: string) => setPicked((list) => (list.includes(id) ? list.filter((x) => x !== id) : [...list, id]));
  const pickedMethods = methods.filter((m) => picked.includes(m.id));
  const totalSeconds = pickedMethods.reduce((sum, m) => sum + (m.cpuSecondsPerSecond === null ? 0 : seconds * m.cpuSecondsPerSecond), 0);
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
        {onCompare && (
          <label className="check">
            <input
              type="checkbox"
              checked={comparing}
              onChange={(e) => {
                setComparing(e.target.checked);
                setPicked(e.target.checked && chosen ? [chosen] : []);
              }}
            />{" "}
            Compare several methods: they all run on this audio, nothing on the timeline changes, and the results open side by side
          </label>
        )}
        <div className="methods" role="radiogroup" aria-label="Isolation method">
          {methods.map((m) => (
            <label key={m.id} className={`method${(comparing ? picked.includes(m.id) : chosen === m.id) ? " chosen" : ""}${m.problem ? " unusable" : ""}`}>
              <input
                type={comparing ? "checkbox" : "radio"}
                name="method"
                value={m.id}
                checked={comparing ? picked.includes(m.id) : chosen === m.id}
                disabled={m.problem !== null}
                onChange={() => (comparing ? toggle(m.id) : setChosen(m.id))}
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
          {comparing && picked.length >= 2 && totalSeconds > 0 && (
            <span className="muted">All {picked.length} together: about {plainDuration(totalSeconds)} on this CPU</span>
          )}
          <button type="button" className="btn" onClick={onCancel}>
            Cancel
          </button>
          {comparing ? (
            <button type="button" className="btn primary" disabled={picked.length < 2} onClick={() => onCompare?.(picked)}>
              Compare {picked.length >= 2 ? `${picked.length} methods` : "(choose two or more)"}
            </button>
          ) : (
            <button type="button" className="btn primary" disabled={!chosen} onClick={() => chosen && onRun(chosen)}>
              Isolate
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
