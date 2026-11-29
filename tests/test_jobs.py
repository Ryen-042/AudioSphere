import threading
import time

import pytest

from audiosphere.engine.jobs import Jobs


def wait_for(condition, timeout=5.0):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if condition():
            return True
        time.sleep(0.01)
    return False


class Gate:
    """A job that reports it started and then waits until released."""

    def __init__(self, name, log):
        self.name, self.log = name, log
        self.started, self.release = threading.Event(), threading.Event()

    def __call__(self, job):
        self.log.append(f"start {self.name}")
        self.started.set()
        while not self.release.wait(0.01):
            job.report(0.5)  # raises when cancelled
        self.log.append(f"end {self.name}")
        return self.name


def test_model_jobs_run_one_at_a_time_in_order_and_report_their_place():
    jobs, log = Jobs(), []
    first, second, third = Gate("a", log), Gate("b", log), Gate("c", log)
    a, b, c = (jobs.start("isolate", g) for g in (first, second, third))
    assert first.started.wait(2)
    assert jobs.get(a)["status"] == "running"
    assert (jobs.get(b)["status"], jobs.get(b)["queuePosition"]) == ("queued", 1)
    assert (jobs.get(c)["status"], jobs.get(c)["queuePosition"]) == ("queued", 2)
    assert not second.started.is_set()  # never two at once

    first.release.set()
    assert second.started.wait(2)
    assert jobs.get(c)["queuePosition"] == 1
    second.release.set(); third.release.set()
    assert wait_for(lambda: not jobs.busy())
    assert log == ["start a", "end a", "start b", "end b", "start c", "end c"]
    assert [jobs.get(j)["result"] for j in (a, b, c)] == ["a", "b", "c"]


def test_quick_jobs_do_not_wait_behind_a_model_job():
    jobs, log = Jobs(), []
    slow, quick = Gate("slow", log), Gate("quick", log)
    jobs.start("isolate", slow)
    assert slow.started.wait(2)
    export = jobs.start("export", quick)
    assert quick.started.wait(2) and jobs.get(export)["status"] == "running"
    quick.release.set(); slow.release.set()
    assert wait_for(lambda: not jobs.busy())


def test_a_waiting_job_can_be_cancelled_and_never_runs():
    jobs, log = Jobs(), []
    first, second, third = Gate("a", log), Gate("b", log), Gate("c", log)
    jobs.start("isolate", first)
    b = jobs.start("isolate", second)
    c = jobs.start("benchmark", third)
    assert first.started.wait(2)
    jobs.cancel(b)
    assert jobs.get(b)["status"] == "cancelled"
    assert jobs.get(c)["queuePosition"] == 1  # the cancelled one no longer counts
    first.release.set()
    assert third.started.wait(2)
    third.release.set()
    assert wait_for(lambda: not jobs.busy())
    assert "start b" not in log


def test_a_running_job_is_cancelled_at_its_next_report():
    jobs, log = Jobs(), []
    gate = Gate("a", log)
    job = jobs.start("isolate", gate)
    assert gate.started.wait(2)
    jobs.cancel(job)
    assert wait_for(lambda: jobs.get(job)["status"] == "cancelled")
    assert "end a" not in log


def test_active_counts_running_and_waiting_jobs_by_kind():
    jobs, log = Jobs(), []
    first, second = Gate("a", log), Gate("b", log)
    jobs.start("isolate", first)
    jobs.start("isolate", second)
    assert first.started.wait(2)
    assert (jobs.active(), jobs.active("isolate"), jobs.active("export")) == (2, 2, 0)
    assert jobs.busy()
    first.release.set(); second.release.set()
    assert wait_for(lambda: jobs.active() == 0) and not jobs.busy()


def test_a_failing_job_reports_its_error_and_the_queue_carries_on():
    jobs = Jobs()

    def broken(job):
        raise RuntimeError("model failed")

    bad = jobs.start("isolate", broken)
    good = jobs.start("isolate", lambda job: "fine")
    assert wait_for(lambda: not jobs.busy())
    assert (jobs.get(bad)["status"], jobs.get(bad)["error"]) == ("error", "model failed")
    assert (jobs.get(good)["status"], jobs.get(good)["result"]) == ("done", "fine")


def test_unknown_jobs_are_refused():
    with pytest.raises(ValueError):
        Jobs().get("j99")
