"""Background jobs (isolation, export, ...) with progress, ETA, a queue and cancellation.

Jobs that run a model (``HEAVY_KINDS``) wait their turn: one at a time, first come
first served, because two at once would only slow each other down. Quick jobs (an
export, combining clips, a download) start at once and never wait behind them.
"""

from __future__ import annotations

import itertools
import threading
import time
from collections import deque
from collections.abc import Callable
from typing import Any

# Kinds that use the model and share the processor: they run one after another.
HEAVY_KINDS = frozenset({"isolate", "benchmark"})

ACTIVE = ("queued", "running")


class JobCancelled(Exception):
    """Raised inside a job's work when the user cancelled it."""


class Job:
    """One unit of background work. Safe to read from another thread."""

    def __init__(self, job_id: str, kind: str, queued: bool = False):
        self.id = job_id
        self.kind = kind
        self.cancel_event = threading.Event()
        self._lock = threading.Lock()
        self._started = time.monotonic()
        self._state: dict[str, Any] = {
            "status": "queued" if queued else "running",
            "stage": "Waiting" if queued else "Starting",
            "progress": 0.0,
            "etaSeconds": None,
            "error": None,
            "result": None,
        }

    def begin(self) -> bool:
        """A queued job's turn has come. False if it was cancelled while it waited."""
        with self._lock:
            if self._state["status"] != "queued":
                return False
            self._state.update(status="running", stage="Starting")
            self._started = time.monotonic()  # the ETA counts from now, not from when it was queued
            return True

    def cancel(self) -> None:
        """Stops the job: at once if it is still waiting, else at its next progress report."""
        self.cancel_event.set()
        with self._lock:
            if self._state["status"] == "queued":
                self._state.update(status="cancelled", etaSeconds=None)

    def report(self, progress: float, stage: str | None = None) -> None:
        """Records progress in [0, 1]; the ETA extrapolates the elapsed rate."""
        if self.cancel_event.is_set():
            raise JobCancelled()
        progress = min(max(progress, 0.0), 1.0)
        elapsed = time.monotonic() - self._started
        eta = elapsed * (1 - progress) / progress if progress > 0.02 else None
        with self._lock:
            self._state["progress"] = progress
            self._state["etaSeconds"] = eta
            if stage is not None:
                self._state["stage"] = stage

    def finish(self, status: str, error: str | None = None,
               result: Any = None) -> None:
        with self._lock:
            self._state.update(status=status, error=error, result=result,
                               etaSeconds=None)
            if status == "done":
                self._state["progress"] = 1.0

    def snapshot(self) -> dict[str, Any]:
        with self._lock:
            return {"id": self.id, "kind": self.kind, **self._state}


class Jobs:
    """Runs jobs on worker threads and answers status queries."""

    def __init__(self) -> None:
        self._jobs: dict[str, Job] = {}
        self._ids = itertools.count(1)
        self._lock = threading.Lock()  # guards the queue and the worker flag
        self._queue: deque[tuple[Job, Callable[[Job], Any]]] = deque()
        self._worker_running = False

    def start(self, kind: str, work: Callable[[Job], Any]) -> str:
        """Runs ``work(job)`` on a thread (waiting its turn if it is a heavy kind);
        its return value becomes the result."""
        queued = kind in HEAVY_KINDS
        job = Job(f"j{next(self._ids)}", kind, queued)
        self._jobs[job.id] = job
        if not queued:
            threading.Thread(target=self._run, args=(job, work), name=f"job-{job.id}",
                             daemon=True).start()
            return job.id
        with self._lock:
            self._queue.append((job, work))
            if not self._worker_running:
                self._worker_running = True
                threading.Thread(target=self._work_through_queue, name="job-queue",
                                 daemon=True).start()
        return job.id

    @staticmethod
    def _run(job: Job, work: Callable[[Job], Any]) -> None:
        try:
            job.finish("done", result=work(job))
        except JobCancelled:
            job.finish("cancelled")
        except Exception as error:  # surfaced to the UI, not swallowed
            job.finish("error", error=str(error) or type(error).__name__)

    def _work_through_queue(self) -> None:
        while True:
            with self._lock:
                if not self._queue:
                    self._worker_running = False
                    return
                job, work = self._queue.popleft()
            if job.begin():  # not cancelled while it waited
                self._run(job, work)

    def busy(self) -> bool:
        """Anything running or waiting."""
        return self.active() > 0

    def active(self, kind: str | None = None) -> int:
        """How many jobs (of one kind, or any) are running or waiting."""
        return sum(1 for job in list(self._jobs.values())
                   if (kind is None or job.kind == kind)
                   and job.snapshot()["status"] in ACTIVE)

    def get(self, job_id: str) -> dict[str, Any]:
        job = self._jobs.get(job_id)
        if job is None:
            raise ValueError("Unknown job.")
        state = job.snapshot()
        if state["status"] == "queued":
            with self._lock:
                waiting = [j for j, _ in self._queue if j.snapshot()["status"] == "queued"]
            state["queuePosition"] = next((i + 1 for i, j in enumerate(waiting) if j is job), 1)
        return state

    def cancel(self, job_id: str) -> None:
        job = self._jobs.get(job_id)
        if job is not None:
            job.cancel()
