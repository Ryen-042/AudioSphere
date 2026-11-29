"""Background jobs (isolation, export) with progress, ETA and cancellation."""

from __future__ import annotations

import itertools
import threading
import time
from collections.abc import Callable
from typing import Any


class JobCancelled(Exception):
    """Raised inside a job's work when the user cancelled it."""


class Job:
    """One unit of background work. Safe to read from another thread."""

    def __init__(self, job_id: str, kind: str):
        self.id = job_id
        self.kind = kind
        self.cancel_event = threading.Event()
        self._lock = threading.Lock()
        self._started = time.monotonic()
        self._state: dict[str, Any] = {
            "status": "running",
            "stage": "Starting",
            "progress": 0.0,
            "etaSeconds": None,
            "error": None,
            "result": None,
        }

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

    def start(self, kind: str, work: Callable[[Job], Any]) -> str:
        """Runs ``work(job)`` on a thread; its return value becomes the result."""
        job = Job(f"j{next(self._ids)}", kind)
        self._jobs[job.id] = job

        def run() -> None:
            try:
                job.finish("done", result=work(job))
            except JobCancelled:
                job.finish("cancelled")
            except Exception as error:  # surfaced to the UI, not swallowed
                job.finish("error", error=str(error) or type(error).__name__)

        threading.Thread(target=run, name=f"job-{job.id}", daemon=True).start()
        return job.id

    def busy(self) -> bool:
        return any(job.snapshot()["status"] == "running"
                   for job in list(self._jobs.values()))

    def get(self, job_id: str) -> dict[str, Any]:
        job = self._jobs.get(job_id)
        if job is None:
            raise ValueError("Unknown job.")
        return job.snapshot()

    def cancel(self, job_id: str) -> None:
        job = self._jobs.get(job_id)
        if job is not None:
            job.cancel_event.set()
