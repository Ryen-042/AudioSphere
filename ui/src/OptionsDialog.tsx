import { useCallback, useEffect, useState } from "react";
import { errorMessage, type Api } from "./api.ts";
import { JobBar } from "./JobBar.tsx";
import type { Prefs } from "./api.ts";
import { BITRATES, LOUDNESS_CHOICES, edited, isLossy } from "./exportSettings.ts";
import { KEEP_OPTIONS, MIN_OPTIONS } from "./SilenceBar.tsx";
import { ShortcutsEditor } from "./ShortcutsEditor.tsx";
import { FORMATS } from "./types.ts";
import type { ExportSettings, Format, GpuStatus, JobState } from "./types.ts";

interface Props {
  api: Api;
  /** The running job, if any (the GPU download shows its progress here). */
  job: JobState | null;
  onInstall(): void;
  onRestart(): void;
  prefs: Prefs;
  onPrefs(changes: Partial<Prefs>): void;
  /** What the export dialog starts with, and a way to change it. */
  exportSettings: ExportSettings;
  onExportSettings(settings: ExportSettings): void;
  onCancelJob(): void;
  onClose(): void;
}

const gb = (mb: number) => `${(mb / 1000).toFixed(1)} GB`;

/** The app's settings: look, defaults, shortcut keys, folders, work history and the optional GPU components. */
export function OptionsDialog({ api, job, onInstall, onRestart, prefs, onPrefs, exportSettings, onExportSettings, onCancelJob, onClose }: Props) {
  const [clearing, setClearing] = useState(false);
  const [gpu, setGpu] = useState<GpuStatus | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [folders, setFolders] = useState<{ data: string; models: string } | null>(null);
  useEffect(() => {
    Promise.all([api.data_folder(), api.models_folder()]).then(([data, models]) => setFolders({ data, models })).catch(() => {});
  }, [api]);
  const x = exportSettings;
  const loudnessValue = x.loudness === null ? "off" : LOUDNESS_CHOICES.some((c) => c.value === x.loudness) ? String(x.loudness) : "custom";
  const downloading = job?.kind === "download";

  const refresh = useCallback(() => {
    api.gpu_status().then(setGpu).catch((error) => setMessage(errorMessage(error)));
  }, [api]);
  // the list of files and sizes changes as the download runs and when it ends
  useEffect(refresh, [refresh, job === null]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const act = (work: () => Promise<unknown>) => async () => {
    try {
      setMessage(null);
      await work();
      refresh();
    } catch (error) {
      setMessage(errorMessage(error));
    }
  };

  return (
    <div className="scrim">
      <div className="dialog wide" role="dialog" aria-modal="true" aria-labelledby="options-title">
        <h2 id="options-title">Options</h2>
        <h3>Appearance</h3>
        <label>
          Colours{" "}
          <select value={prefs.theme} onChange={(e) => onPrefs({ theme: e.target.value as Prefs["theme"] })}>
            <option value="system">Like Windows</option>
            <option value="dark">Dark</option>
            <option value="light">Light</option>
          </select>
        </label>

        <h3>Starting values</h3>
        <p className="muted">What the export dialog and the silence trimmer start with. Your last export choices are also kept here.</p>
        <div className="export-grid">
          <label>
            Export format
            <select value={x.format} onChange={(e) => onExportSettings(edited(x, { format: e.target.value as Format }))}>
              {FORMATS.map((f) => (
                <option key={f} value={f}>
                  {f.toUpperCase()}
                </option>
              ))}
            </select>
          </label>
          {isLossy(x.format) && (
            <label>
              Quality
              <select value={x.bitrate ?? ""} onChange={(e) => onExportSettings(edited(x, { bitrate: e.target.value === "" ? null : e.target.value }))}>
                <option value="">Default</option>
                {BITRATES.map((b) => (
                  <option key={b} value={b}>
                    {b.replace("k", " kbps")}
                  </option>
                ))}
              </select>
            </label>
          )}
          <label>
            Export loudness
            <select
              value={loudnessValue}
              onChange={(e) => {
                const v = e.target.value;
                onExportSettings(edited(x, { loudness: v === "off" ? null : v === "custom" ? (x.loudness ?? -16) : Number(v) }));
              }}
            >
              <option value="off">Leave as it is</option>
              {LOUDNESS_CHOICES.map((c) => (
                <option key={c.value} value={c.value}>
                  {c.label}
                </option>
              ))}
              {loudnessValue === "custom" && <option value="custom">{x.loudness} LUFS (set in the export dialog)</option>}
            </select>
          </label>
          <label>
            Silence trimmer: cut pauses of at least
            <select value={prefs.silenceMin} onChange={(e) => onPrefs({ silenceMin: Number(e.target.value) })}>
              {MIN_OPTIONS.map((v) => (
                <option key={v} value={v}>
                  {v} s
                </option>
              ))}
            </select>
          </label>
          <label>
            Silence trimmer: leave in each pause
            <select value={prefs.silenceKeep} onChange={(e) => onPrefs({ silenceKeep: Number(e.target.value) })}>
              {KEEP_OPTIONS.map((v) => (
                <option key={v} value={v}>
                  {v === 0 ? "nothing" : `${v} s`}
                </option>
              ))}
            </select>
          </label>
        </div>
        <div className="row">
          <label className="check">
            <input type="checkbox" checked={x.mono} onChange={(e) => onExportSettings(edited(x, { mono: e.target.checked }))} /> Export as mono
          </label>
          <label className="check">
            <input type="checkbox" checked={x.details} onChange={(e) => onExportSettings({ ...x, details: e.target.checked })} /> Write title,
            artist and cover into exports
          </label>
        </div>

        <h3>Keyboard shortcuts</h3>
        <ShortcutsEditor saved={prefs.shortcuts} onChange={(shortcuts) => onPrefs({ shortcuts })} />

        <h3>Folders</h3>
        <div className="row">
          <span className="muted">Your data (history, settings, downloads): </span>
          <code>{folders?.data}</code>
          <button type="button" className="btn small" onClick={() => void api.open_data_folder().catch((e) => setMessage(errorMessage(e)))}>
            Open
          </button>
        </div>
        <div className="row">
          <span className="muted">Extra isolation models: </span>
          <code>{folders?.models}</code>
          <button type="button" className="btn small" onClick={() => void api.open_models_folder().catch((e) => setMessage(errorMessage(e)))}>
            Open
          </button>
        </div>

        <h3>Work history</h3>
        <p className="muted">
          Your work is kept automatically, one entry per project, so closing the app or a crash never loses it. Entries
          are listed in the Open menu's arrow.
        </p>
        <label className="check">
          <input type="checkbox" checked={prefs.autosave} onChange={(e) => onPrefs({ autosave: e.target.checked })} /> Keep
          my work automatically
        </label>
        <div className="row">
          <label className="check">
            Keep the newest{" "}
            <input
              type="number"
              min={5}
              max={100}
              value={prefs.historyLimit}
              onChange={(e) => {
                const value = Math.round(Number(e.target.value));
                if (value >= 5 && value <= 100) onPrefs({ historyLimit: value });
              }}
              aria-label="Number of projects to keep in the history"
            />{" "}
            projects
          </label>
          {clearing ? (
            <>
              <span>Delete the whole history? Saved files and audio stay.</span>
              <button
                type="button"
                className="btn danger"
                onClick={() => {
                  setClearing(false);
                  void api.clear_history().catch((error) => setMessage(errorMessage(error)));
                }}
              >
                Delete it
              </button>
              <button type="button" className="btn" onClick={() => setClearing(false)}>
                Keep it
              </button>
            </>
          ) : (
            <button type="button" className="btn" onClick={() => setClearing(true)}>
              Clear history…
            </button>
          )}
        </div>
        {!prefs.autosave && (
          <p className="warn">Autosave is off: the app asks before closing or opening over changes you have not saved.</p>
        )}
        <h3>Faster isolation with your graphics card</h3>
        <p className="muted">
          Isolating a voice is much faster on an NVIDIA graphics card. It needs a one-time download; everything else
          in AudioSphere works the same without it.
        </p>
        {gpu === null ? (
          <p className="muted">Looking for a graphics card…</p>
        ) : (
          <GpuSection
            gpu={gpu}
            busy={job !== null}
            api={api}
            onInstall={onInstall}
            onRestart={onRestart}
            onRefresh={refresh}
            act={act}
          />
        )}
        {downloading && job && <JobBar job={job} onCancel={onCancelJob} />}
        {message && <p className="warn">{message}</p>}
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

interface SectionProps {
  gpu: GpuStatus;
  busy: boolean;
  api: Api;
  onInstall(): void;
  onRestart(): void;
  onRefresh(): void;
  act(work: () => Promise<unknown>): () => void;
}

function GpuSection({ gpu, busy, api, onInstall, onRestart, onRefresh, act }: SectionProps) {
  const present = gpu.files.filter((f) => f.present);
  const presentMb = present.reduce((sum, f) => sum + f.sizeMb, 0);
  const enoughSpace = gpu.freeMb >= gpu.neededMb;

  let state: string;
  if (gpu.active) {
    state = gpu.cuda ? `In use: ${gpu.device ?? "the GPU"}.` : "The GPU files are loaded, but PyTorch cannot see a GPU. Check the NVIDIA driver.";
  } else if (gpu.working && gpu.useGpu) {
    state = gpu.cuda === false
      ? "Installed, but PyTorch cannot see a GPU. Check the NVIDIA driver."
      : "Installed. Restart AudioSphere to start using the GPU.";
  } else if (gpu.working) {
    state = "Installed, but switched off. The app runs on the CPU.";
  } else {
    state = "Not installed. The app runs on the CPU.";
  }

  return (
    <>
      <p>{gpu.card ? <b>{gpu.card}</b> : "No NVIDIA graphics card was found."}</p>
      {gpu.card && (
        <p className="muted">
          Driver {gpu.driver}
          {gpu.cudaVersion ? ` · supports CUDA ${gpu.cudaVersion}` : " · the driver did not report its CUDA version"}
        </p>
      )}
      {gpu.reason && <p className="warn">{gpu.reason}</p>}
      <p>
        <b>{state}</b>
      </p>
      {gpu.needsRestart && (
        <div className="row">
          <button type="button" className="btn primary" disabled={busy} onClick={onRestart}>
            Restart now to apply
          </button>
          <span className="muted">Unsaved edits are kept and offered back when it starts.</span>
        </div>
      )}

      {!gpu.working && gpu.supported && (
        <>
          <p>
            Download: <b>{gb(gpu.downloadMb)}</b>
            {presentMb > 0 && <> ({gb(presentMb)} already downloaded)</>}. Needs about <b>{gb(gpu.neededMb)}</b> free
            while installing; <b>{gb(gpu.installedMb)}</b> stay in use after you delete the downloaded files. Free on
            this drive: {gb(gpu.freeMb)}.
          </p>
          {!enoughSpace && <p className="warn">Not enough free disk space for this install.</p>}
          <div className="row">
            <button type="button" className="btn primary" disabled={busy || !enoughSpace} onClick={onInstall}>
              {gpu.downloadMb === 0 ? "Install" : present.length > 0 ? "Continue download and install" : "Download and install"}
            </button>
          </div>
          <p className="muted">
            This is the only time AudioSphere uses the internet. The files come from download.pytorch.org and pypi.org
            and are checked against fixed checksums before they are installed.
          </p>
        </>
      )}

      {gpu.working && (
        <div className="row">
          <label className="check">
            <input
              type="checkbox"
              checked={gpu.useGpu}
              disabled={busy}
              onChange={(e) => void act(() => api.gpu_set_enabled(e.target.checked))()}
            />{" "}
            Use the GPU
          </label>
          <button type="button" className="btn" disabled={busy} onClick={() => void act(() => api.gpu_remove())()}>
            Remove GPU files (frees {gb(gpu.installedMb)})
          </button>
        </div>
      )}

      <details>
      <summary>Downloaded files</summary>
      <ul className="gpu-files">
        {gpu.files.map((f) => (
          <li key={f.name}>
            <span className={f.present ? "ok" : "muted"}>{f.present ? "✓" : "–"}</span> {f.name}{" "}
            <span className="muted">({f.sizeMb} MB)</span>
          </li>
        ))}
      </ul>
      <p className="muted">
        They are kept in <code>{gpu.downloadsPath}</code>. To use them on another computer, copy these files into the
        same folder there (or put files you downloaded elsewhere in it) and press Install: nothing is downloaded again.
      </p>
      </details>
      <div className="row">
        <button type="button" className="btn" onClick={() => void act(() => api.open_gpu_downloads())()}>
          Open the folder
        </button>
        <button type="button" className="btn" onClick={onRefresh}>
          Check again
        </button>
        {present.length > 0 && (
          <button
            type="button"
            className="btn"
            disabled={busy}
            onClick={() => void act(() => api.gpu_delete_downloads())()}
          >
            Delete downloaded files (frees {gb(presentMb)})
          </button>
        )}
      </div>
    </>
  );
}
