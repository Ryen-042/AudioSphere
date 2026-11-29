"""``AudioSphere.exe --self-test clip.wav report.json``: runs the engine end to
end (probe, isolate with the bundled weights, export through the bundled ffmpeg)
without a window, so an installed copy can be verified."""

from __future__ import annotations

import json
import sys
import tempfile
import time
import traceback
from pathlib import Path

from audiosphere.api import Api
from audiosphere.engine import isolate, media, methods


def _wait(api: Api, job_id: str) -> dict:
    while True:
        job = api.get_job(job_id)
        if job["status"] != "running":
            return job
        time.sleep(0.3)


def _onnx_providers() -> list[str]:
    import onnxruntime  # pylint: disable=import-outside-toplevel

    return onnxruntime.get_available_providers()


def run(clip: str, report_path: str) -> int:
    report: dict = {"ffmpeg": media.tool("ffmpeg")}
    code = 1
    try:
        report["model"] = isolate.DEFAULT_MODEL
        report["hardware"] = isolate.hardware()
        report["onnxProviders"] = _onnx_providers()
        seconds: dict[str, float] = {}
        report["seconds"] = seconds  # per step, model load included
        api = Api()
        source = api._import_paths([clip])["sources"][0]  # pylint: disable=protected-access
        began = time.perf_counter()
        job = _wait(api, api.isolate(source["id"]))
        seconds["isolate"] = round(time.perf_counter() - began, 1)
        report["isolate"] = job["status"]
        if job["status"] != "done":
            raise RuntimeError(job["error"])
        voice = job["result"]["voice"]
        out = str(Path(tempfile.mkdtemp()) / "out.mp3")
        clips = [{"source": voice["id"], "start": 0, "end": voice["duration"],
                  "gainDb": 0, "wet": 0.5}]
        export = _wait(api, api._start_export(clips, "mp3", out))  # pylint: disable=protected-access
        report["export"] = export["status"]
        if export["status"] != "done":
            raise RuntimeError(export["error"])
        report["exported_seconds"] = media.probe(out).duration
        # each vocal/music model on the first seconds of the clip
        part = [{"source": source["id"], "start": 0.0,
                 "end": min(3.0, source["duration"])}]
        for method in (methods.SEPARATE_FAST, methods.SEPARATE_BEST):
            began = time.perf_counter()
            job = _wait(api, api.isolate_parts(part, method))
            seconds[method] = round(time.perf_counter() - began, 1)
            report[method] = job["status"]
            if job["status"] != "done":
                raise RuntimeError(f"{method}: {job['error']}")
        code = 0
    except Exception:  # pylint: disable=broad-except
        report["error"] = traceback.format_exc()
    Path(report_path).write_text(json.dumps(report, indent=1), encoding="utf-8")
    return code


if __name__ == "__main__":
    sys.exit(run(sys.argv[1], sys.argv[2]))
