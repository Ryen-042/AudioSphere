import { useCallback, useEffect, useRef, useState } from "react";
import { errorMessage } from "./api.ts";
import type { Api } from "./api.ts";
import type { JobState } from "./types.ts";

/** What the person sees of a task, and what the app needs to know to keep it safe. */
export interface TaskInfo {
  label: string;
  /** Library files it reads: they stay in the library until it is done. */
  sourceIds: string[];
  /** Timeline clips it will replace when it finishes: another task does not take them too. */
  clipIds: string[];
  /** The isolation method, for telling the same request from a different one. */
  method?: string;
  /** One of several methods being compared: the timeline is not touched, and the clips are not marked as waiting. */
  compare?: boolean;
}

export type Task = JobState & TaskInfo;

export const isActive = (job: JobState): boolean => job.status === "queued" || job.status === "running";

/** Why a library file cannot be removed because of a task (null if no task uses it). */
export const taskBlocker = (tasks: readonly Task[], sourceId: string): string | null =>
  tasks.some((t) => t.sourceIds.includes(sourceId)) ? "A task is using it. Wait for it to finish, or cancel it." : null;

/**
 * The running and waiting tasks. `add` follows a job the engine started; when it
 * stops (done, failed or cancelled) the task disappears and `onSettled` gets its
 * final state. All tasks are asked about together, twice a second.
 */
export function useTasks(api: Api | null, onError: (message: string) => void) {
  const [tasks, setTasks] = useState<Task[]>([]);
  const [nudge, setNudge] = useState(0); // asks for an update right away when a task is added
  const settle = useRef(new Map<string, (job: JobState) => void>());
  const current = useRef<Task[]>([]);
  current.current = tasks;
  const active = tasks.length > 0;

  const add = useCallback(
    (id: string, kind: JobState["kind"], info: TaskInfo, onSettled: (job: JobState) => void) => {
      settle.current.set(id, onSettled);
      setTasks((list) => [
        ...list,
        { id, kind, status: "running", stage: "Starting", progress: 0, etaSeconds: null, error: null, result: null, ...info },
      ]);
      setNudge((n) => n + 1);
    },
    [],
  );

  const cancel = useCallback(
    (id: string) => {
      void api?.cancel_job(id).catch((error) => onError(errorMessage(error)));
    },
    [api, onError],
  );

  useEffect(() => {
    if (!api || !active) return;
    let alive = true;
    let timer: number | undefined;
    const poll = async () => {
      const asked = current.current.map((t) => t.id);
      try {
        const states = await api.get_jobs(asked);
        if (!alive) return;
        const byId = new Map(states.map((s) => [s.id, s]));
        setTasks((list) =>
          list.flatMap((t) => {
            const state = byId.get(t.id);
            if (!state) return asked.includes(t.id) ? [] : [t]; // unknown to the engine, or added after we asked
            return isActive(state) ? [{ ...t, ...state }] : [];
          }),
        );
        for (const state of states) {
          if (isActive(state)) continue;
          const done = settle.current.get(state.id);
          settle.current.delete(state.id);
          done?.(state);
        }
      } catch (error) {
        if (!alive) return;
        settle.current.clear();
        setTasks([]);
        onError(errorMessage(error));
        return;
      }
      if (alive) timer = window.setTimeout(poll, 500);
    };
    void poll();
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [api, active, nudge, onError]);

  return { tasks, add, cancel };
}
