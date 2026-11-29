import { formatEta } from "./format.ts";
import { Icon } from "./icons.tsx";
import type { JobState } from "./types.ts";

interface Props {
  job: JobState;
  onCancel(): void;
}

const LABELS: Record<JobState["kind"], string> = {
  isolate: "Voice isolation progress",
  combine: "Combine progress",
  benchmark: "Model test progress",
  download: "GPU download progress",
  export: "Export progress",
  measure: "Loudness measurement progress",
};

export function JobBar({ job, onCancel }: Props) {
  const percent = Math.round(job.progress * 100);
  return (
    <div className="job">
      <span className="job-stage">{job.stage}…</span>
      <div
        className="progress"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
        aria-label={
          LABELS[job.kind]
        }
      >
        <div className="progress-fill" style={{ width: `${percent}%` }} />
      </div>
      <span className="job-percent">{percent}%</span>
      <span className="muted job-eta">{formatEta(job.etaSeconds)}</span>
      <button type="button" className="btn small" onClick={onCancel}>
        <Icon name="close" size={14} /> Cancel
      </button>
    </div>
  );
}
