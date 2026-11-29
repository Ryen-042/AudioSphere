import { useEffect, useState } from "react";
import { errorMessage, type Api } from "./api.ts";
import { JobBar } from "./JobBar.tsx";
import type { IsolationMethod, JobState, Source } from "./types.ts";

interface Props {
  api: Api;
  methods: IsolationMethod[];
  /** The library files a model can be tested on. */
  sources: Source[];
  /** The running job, if any (a test shows its progress here). */
  job: JobState | null;
  onTest(sourceId: string, methodId: string): void;
  onCancelJob(): void;
  /** Look in the models folder again. */
  onRescan(): void;
  onMethods(methods: IsolationMethod[]): void;
  onClose(): void;
}

/** Add isolation models of your own, test them, and describe them. */
export function ModelsDialog({ api, methods, sources, job, onTest, onCancelJob, onRescan, onMethods, onClose }: Props) {
  const [folder, setFolder] = useState("");
  const [testWith, setTestWith] = useState(sources[0]?.id ?? "");
  const added = methods.filter((m) => m.custom);
  const testing = job?.kind === "benchmark";

  useEffect(() => {
    api.models_folder().then(setFolder).catch(() => {});
    onRescan(); // a model may have been copied in since the list was last read
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div className="scrim">
      <div className="dialog wide" role="dialog" aria-modal="true" aria-labelledby="models-title">
        <h2 id="models-title">Your own isolation models</h2>
        <p className="muted">
          Copy a model into the models folder, then press Rescan. Works with MDX-Net models (<code>.onnx</code>) and
          RoFormer-style models (<code>.ckpt</code> together with its <code>.yaml</code> settings file). The model must
          split a song into vocals and music.
        </p>
        <p className="models-folder">
          <code>{folder}</code>
        </p>
        <div className="row">
          <button type="button" className="btn" onClick={() => void api.open_models_folder()}>
            Open the folder
          </button>
          <button type="button" className="btn" onClick={onRescan}>
            Rescan
          </button>
        </div>

        <label className="test-with">
          Test with
          <select value={testWith} onChange={(e) => setTestWith(e.target.value)} disabled={sources.length === 0 || job !== null}>
            {sources.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        </label>
        <p className="muted">
          A test runs the model on 20 seconds from the middle of that file, so pick a song with singing. It measures
          the speed on this computer and checks that the result is usable, then writes the description from that.
        </p>
        {testing && job && <JobBar job={job} onCancel={onCancelJob} />}

        <div className="methods">
          {added.length === 0 && <p className="muted">No models of your own found yet.</p>}
          {added.map((m) => (
            <ModelCard
              key={m.id}
              api={api}
              method={m}
              canTest={testWith !== "" && job === null}
              onTest={() => onTest(testWith, m.id)}
              onMethods={onMethods}
            />
          ))}
        </div>
        {sources.length === 0 && <p className="muted">Import a song into the library first: the test needs one.</p>}
        <div className="dialog-actions">
          <span className="spacer" />
          <button type="button" className="btn primary" onClick={onClose}>
            Done
          </button>
        </div>
      </div>
    </div>
  );
}

interface CardProps {
  api: Api;
  method: IsolationMethod;
  canTest: boolean;
  onTest(): void;
  onMethods(methods: IsolationMethod[]): void;
}

function ModelCard({ api, method, canTest, onTest, onMethods }: CardProps) {
  const [prompt, setPrompt] = useState<string | null>(null);
  const [reply, setReply] = useState("");
  const [message, setMessage] = useState<{ error: boolean; text: string } | null>(null);

  const showPrompt = async () => {
    try {
      const text = await api.description_prompt(method.id);
      setPrompt(text);
      try {
        await navigator.clipboard.writeText(text);
        setMessage({ error: false, text: "Prompt copied. Paste it into any AI chat, then paste its reply below." });
      } catch {
        setMessage({ error: false, text: "Copy the prompt below (Ctrl+A, Ctrl+C), paste it into any AI chat, then paste its reply below." });
      }
    } catch (error) {
      setMessage({ error: true, text: errorMessage(error) });
    }
  };

  const apply = async () => {
    try {
      onMethods(await api.apply_description(method.id, reply));
      setReply("");
      setPrompt(null);
      setMessage({ error: false, text: "Description saved." });
    } catch (error) {
      setMessage({ error: true, text: errorMessage(error) });
    }
  };

  return (
    <div className="method model">
      <div>
        <strong>{method.name}</strong>
        <span className="method-summary">{method.summary}</span>
        {method.problem ? (
          <p className="warn">{method.problem}</p>
        ) : (
          <>
            <ul className="pros">
              {method.pros.map((p) => (
                <li key={p}>{p}</li>
              ))}
            </ul>
            <ul className="cons">
              {method.cons.map((c) => (
                <li key={c}>{c}</li>
              ))}
            </ul>
            <p className="method-speed">
              <b>Speed:</b>{" "}
              {method.cpuSecondsPerSecond === null
                ? "not measured yet"
                : `${method.cpuSecondsPerSecond} s of processing per second of audio on this CPU`}
            </p>
            <div className="row">
              <button type="button" className="btn" disabled={!canTest} onClick={onTest}>
                {method.cpuSecondsPerSecond === null ? "Test this model" : "Test again"}
              </button>
              <button type="button" className="btn" onClick={() => void showPrompt()}>
                Get an AI prompt
              </button>
            </div>
            {prompt !== null && (
              <textarea className="prompt" readOnly rows={6} value={prompt} onFocus={(e) => e.currentTarget.select()} />
            )}
            {(prompt !== null || reply !== "") && (
              <>
                <textarea
                  rows={4}
                  placeholder="Paste the AI's reply here"
                  value={reply}
                  onChange={(e) => setReply(e.target.value)}
                />
                <div className="row">
                  <button type="button" className="btn" disabled={reply.trim() === ""} onClick={() => void apply()}>
                    Use this description
                  </button>
                </div>
              </>
            )}
            {message && <p className={message.error ? "warn" : "muted"}>{message.text}</p>}
          </>
        )}
      </div>
    </div>
  );
}
