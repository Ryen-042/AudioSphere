import { useEffect, useRef, useState } from "react";
import { formatEta } from "./format.ts";
import { Icon } from "./icons.tsx";
import type { Task } from "./tasks.ts";

interface Props {
  tasks: Task[];
  onCancel(id: string): void;
}

const waiting = (task: Task) => (task.queuePosition === 1 || task.queuePosition === undefined ? "Waiting: next" : `Waiting: #${task.queuePosition}`);

function Progress({ task }: { task: Task }) {
  const percent = Math.round(task.progress * 100);
  return (
    <>
      <div
        className="progress"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
        aria-label={`${task.label} progress`}
      >
        <div className="progress-fill" style={{ width: `${percent}%` }} />
      </div>
      <span className="job-percent">{percent}%</span>
      <span className="muted job-eta">{formatEta(task.etaSeconds)}</span>
    </>
  );
}

/** The status bar's view of the running and waiting tasks, with a list of all of them. */
export function TasksBar({ tasks, onCancel }: Props) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const current = tasks.find((t) => t.status === "running") ?? tasks[0]!;
  const others = tasks.length - 1;

  useEffect(() => {
    if (others < 1) setOpen(false);
  }, [others]);
  useEffect(() => {
    if (!open) return;
    const outside = (e: Event) => {
      if (!box.current?.contains(e.target as Node)) setOpen(false);
    };
    const escape = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [open]);

  return (
    <div className="job" ref={box}>
      <span className="job-stage task-label" title={current.label}>
        {current.label}
      </span>
      {current.status === "running" ? (
        <>
          <span className="muted task-stage">{current.stage}…</span>
          <Progress task={current} />
        </>
      ) : (
        <span className="muted">{waiting(current)}</span>
      )}
      <button type="button" className="btn small" onClick={() => onCancel(current.id)}>
        <Icon name="close" size={14} /> Cancel
      </button>
      {others > 0 && (
        <button type="button" className="btn small" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
          {others} more
        </button>
      )}
      {open && (
        <div className="tasks-panel" role="region" aria-label="Running and waiting tasks">
          {tasks.map((task) => (
            <div key={task.id} className="task-row">
              <span className="task-label" title={task.label}>
                {task.label}
              </span>
              {task.status === "running" ? <Progress task={task} /> : <span className="muted task-wait">{waiting(task)}</span>}
              <button type="button" className="btn small" onClick={() => onCancel(task.id)} aria-label={`Cancel ${task.label}`}>
                <Icon name="close" size={14} />
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
