"""The optional GPU components: detection, download (resumable), checks, unpacking
and start-up. Everything runs against a local web server and small fake wheels."""

import hashlib
import http.server
import io
import json
import sys
import threading
import zipfile

import pytest

from audiosphere import gpu
from audiosphere.engine.jobs import Job, JobCancelled


def make_wheel(members: dict[str, bytes]) -> bytes:
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
        for name, data in members.items():
            archive.writestr(name, data)
    return buffer.getvalue()


WHEEL_FILES = {
    "torch-1.0-py3-none-any.whl": make_wheel({
        "torch/__init__.py": b"VERSION = 1\n",
        "torch/lib/big.dll": b"x" * 5000,
        "torch/include/skip.h": b"header",
        "torch-1.0.dist-info/METADATA": b"Name: torch\n",
    }),
    "onnxruntime_gpu-1.0-py3-none-any.whl": make_wheel({
        "onnxruntime/__init__.py": b"",
        "onnxruntime/capi/provider.dll": b"y" * 300,
    }),
}


class Server:
    """Serves ``files`` with Range support; can cut the first response short."""

    def __init__(self, files: dict[str, bytes]):
        self.files = dict(files)
        self.cut_first_at: int | None = None
        self.ranges: list[str | None] = []
        owner = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *_args):
                pass

            def do_GET(self):  # noqa: N802
                data = owner.files[self.path.lstrip("/")]
                start = 0
                header = self.headers.get("Range")
                owner.ranges.append(header)
                if header:
                    start = int(header.split("=")[1].rstrip("-"))
                    if start >= len(data):
                        self.send_response(416)
                        self.end_headers()
                        return
                self.send_response(206 if header else 200)
                self.send_header("Content-Length", str(len(data) - start))
                self.end_headers()
                body = data[start:]
                if owner.cut_first_at is not None:
                    body, owner.cut_first_at = body[:owner.cut_first_at], None
                self.wfile.write(body)

        self.http = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=self.http.serve_forever, daemon=True).start()

    def url(self, name: str) -> str:
        return f"http://127.0.0.1:{self.http.server_address[1]}/{name}"

    def close(self):
        self.http.shutdown()


@pytest.fixture
def server():
    server = Server(WHEEL_FILES)
    yield server
    server.close()


@pytest.fixture(autouse=True)
def isolated(tmp_path, monkeypatch):
    """Settings and the sys.path edit of ``activate`` never leave the test."""
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path / "appdata"))
    monkeypatch.setattr(sys, "path", list(sys.path))
    monkeypatch.setattr(gpu, "_active", False)
    monkeypatch.setattr(gpu, "_INSTALLED_BYTES", 10_000)


def wheels_for(server, files=WHEEL_FILES):
    return tuple(gpu.Wheel(name, server.url(name), len(data), hashlib.sha256(data).hexdigest())
                 for name, data in files.items())


def runtime(tmp_path, server, probe=None, **kwargs):
    return gpu.GpuRuntime(
        tmp_path / "gpu", wheels_for(server),
        probe_run=probe or (lambda: {"cuda": True, "device": "RTX 4090", "torch": "1.0"}),
        detect=lambda: {"card": "RTX 4090", "driver": "610.88", "cuda": (13, 4)}, **kwargs)


def test_the_real_manifest_is_https_with_full_checksums():
    assert len(gpu.WHEELS) == 4
    for wheel in gpu.WHEELS:
        assert wheel.url.startswith("https://") and len(wheel.sha256) == 64
        assert wheel.filename.replace("+", "%2B") in wheel.url


def test_install_downloads_checks_unpacks_and_keeps_the_wheels(tmp_path, server):
    target = runtime(tmp_path, server)
    job = Job("j1", "download")
    found = target.install(job)
    assert found["cuda"] is True
    assert (target.runtime / "torch" / "lib" / "big.dll").read_bytes() == b"x" * 5000
    assert (target.runtime / "onnxruntime" / "capi" / "provider.dll").is_file()
    assert not (target.runtime / "torch" / "include").exists()  # build headers are skipped
    assert json.loads((target.runtime / "ready.json").read_text())["ok"] is True
    assert all((target.downloads / name).is_file() for name in WHEEL_FILES)  # kept to share
    assert not list(target.downloads.glob("*.part"))
    assert not (tmp_path / "gpu" / (gpu.RUNTIME + ".installing")).exists()
    status = target.status()
    assert status["installed"] and status["working"] and status["downloadMb"] == 0
    assert status["needsRestart"] is True  # installed, but this process is not using it yet


def test_an_interrupted_download_carries_on_where_it_stopped(tmp_path, server):
    target = runtime(tmp_path, server)
    server.cut_first_at = 40
    with pytest.raises(gpu.GpuError, match="interrupted"):
        target.install(Job("j1", "download"))
    part = next(target.downloads.glob("*.part"))
    kept = part.stat().st_size
    assert 0 < kept <= 40
    server.ranges.clear()
    target.install(Job("j2", "download"))
    assert f"bytes={kept}-" in server.ranges  # asked only for what was missing
    assert (target.runtime / "ready.json").is_file()


def test_a_wrong_file_is_refused_and_removed(tmp_path, server):
    wheels = wheels_for(server)
    server.files[wheels[0].filename] = WHEEL_FILES[wheels[0].filename][:-1] + b"!"
    target = gpu.GpuRuntime(tmp_path / "gpu", wheels, probe_run=lambda: {},
                            detect=lambda: {"card": None, "driver": None, "cuda": None})
    with pytest.raises(gpu.GpuError, match="checksum"):
        target.install(Job("j1", "download"))
    assert not (target.downloads / wheels[0].filename).exists()
    assert not target.runtime.exists()


def test_files_already_in_the_downloads_folder_are_used_without_the_network(tmp_path, server):
    target = runtime(tmp_path, server)
    target.downloads.mkdir(parents=True)
    for name, data in WHEEL_FILES.items():
        (target.downloads / name).write_bytes(data)
    server.close()  # nothing may be fetched
    assert target.status()["downloadMb"] == 0
    target.install(Job("j1", "download"))
    assert (target.runtime / "ready.json").is_file()


def test_a_wheel_that_unpacks_outside_its_folder_is_refused(tmp_path, server):
    evil = {"evil-1.0-py3-none-any.whl": make_wheel({"../escaped.txt": b"no"})}
    server.files.update(evil)
    target = gpu.GpuRuntime(tmp_path / "gpu", wheels_for(server, evil), probe_run=lambda: {},
                            detect=lambda: {"card": None, "driver": None, "cuda": None})
    with pytest.raises(gpu.GpuError, match="outside"):
        target.install(Job("j1", "download"))
    assert not (tmp_path / "gpu" / "escaped.txt").exists()
    assert not (tmp_path / "gpu" / (gpu.RUNTIME + ".installing")).exists()


def test_cancelling_while_unpacking_leaves_nothing_installed(tmp_path, server):
    target = runtime(tmp_path, server)
    job = Job("j1", "download")
    original = job.report

    def report(progress, stage=None):
        if stage == "Unpacking":
            job.cancel_event.set()
        original(progress, stage)

    job.report = report
    with pytest.raises(JobCancelled):
        target.install(job)
    assert not target.runtime.exists()
    assert not (tmp_path / "gpu" / (gpu.RUNTIME + ".installing")).exists()


def test_not_enough_free_space_is_reported_before_downloading(tmp_path, server, monkeypatch):
    target = runtime(tmp_path, server)
    monkeypatch.setattr(gpu.GpuRuntime, "free_bytes", lambda self: 1_000)
    with pytest.raises(gpu.GpuError, match="free disk space"):
        target.install(Job("j1", "download"))
    assert not server.ranges  # nothing was requested


def test_files_that_cannot_be_loaded_are_removed_with_the_reason(tmp_path, server):
    def broken():
        raise gpu.GpuError("DLL load failed")

    target = runtime(tmp_path, server, probe=broken)
    with pytest.raises(gpu.GpuError, match="DLL load failed"):
        target.install(Job("j1", "download"))
    assert not target.runtime.exists()
    assert all((target.downloads / name).is_file() for name in WHEEL_FILES)  # no new download needed


@pytest.mark.parametrize("card, ok", [
    ({"card": None, "driver": None, "cuda": None}, False),
    ({"card": "GTX 1060", "driver": "425.31", "cuda": (10, 1)}, False),
    ({"card": "RTX 4090", "driver": "610.88", "cuda": None}, True),  # unknown: the install tests it
    ({"card": "RTX 4090", "driver": "610.88", "cuda": (13, 4)}, True),
    ({"card": "RTX 4090", "driver": "595.00", "cuda": (13, 2)}, True),
])
def test_the_driver_decides_whether_the_download_is_offered(tmp_path, server, card, ok):
    target = gpu.GpuRuntime(tmp_path / "gpu", wheels_for(server), detect=lambda: card)
    status = target.status()
    assert status["supported"] is ok and (status["reason"] is None) is ok


def test_nvidia_smi_output_is_read():
    full = "| NVIDIA-SMI 610.88   Driver Version: 610.88   CUDA Version: 13.4 |"
    assert gpu.parse_nvidia("NVIDIA GeForce RTX 4090, 610.88\n", full) == {
        "card": "NVIDIA GeForce RTX 4090", "driver": "610.88", "cuda": (13, 4)}
    assert gpu.parse_nvidia("", "")["card"] is None


def test_cuda_version_falls_back_to_the_driver_when_smi_does_not_print_it(monkeypatch):
    class Done:
        def __init__(self, out):
            self.stdout = out

    outputs = iter([Done("NVIDIA GeForce RTX 5070, 610.88"), Done("| NVIDIA-SMI 610.88 |")])
    monkeypatch.setattr(gpu, "_smi", lambda: "nvidia-smi")
    monkeypatch.setattr(gpu, "driver_cuda", lambda: (13, 2))
    found = gpu.detect_nvidia(run=lambda *a, **k: next(outputs))
    assert found == {"card": "NVIDIA GeForce RTX 5070", "driver": "610.88", "cuda": (13, 2)}


def installed(tmp_path):
    root = tmp_path / "gpu"
    folder = root / gpu.RUNTIME
    (folder / "torch" / "lib").mkdir(parents=True)
    (folder / "ready.json").write_text(json.dumps({"ok": True}))
    return root, folder


def test_start_up_puts_the_installed_files_first(tmp_path):
    root, folder = installed(tmp_path)
    assert gpu.activate(root=root) is True
    assert sys.path[0] == str(folder) and gpu._active


def test_start_up_leaves_things_alone_when_off_missing_or_broken(tmp_path):
    root, folder = installed(tmp_path)
    gpu.save_settings(useGpu=False)
    assert gpu.activate(root=root) is False
    gpu.save_settings(useGpu=True)
    (folder / "ready.json").write_text(json.dumps({"ok": False}))
    assert gpu.activate(root=root) is False
    assert gpu.activate(root=tmp_path / "nothing-here") is False
    assert str(folder) not in sys.path
    assert gpu.activate(force=True, root=root) is True  # the install's own test run


def test_the_gpu_can_be_switched_off_and_the_files_removed(tmp_path, server):
    target = runtime(tmp_path, server)
    target.install(Job("j1", "download"))
    gpu.save_settings(useGpu=False)
    assert target.status()["useGpu"] is False and target.status()["needsRestart"] is False
    target.remove()
    assert not target.runtime.exists() and target.status()["installed"] is False
    assert target.status()["downloadMb"] == 0  # the wheels stay
    target.delete_downloads()
    assert target.remaining_download() > 0
