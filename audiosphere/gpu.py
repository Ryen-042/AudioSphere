"""Optional GPU components, downloaded once into the person's data folder.

The packaged app carries the CPU build of PyTorch. NVIDIA GPU support is not an
add-on to that build: it needs the CUDA build of PyTorch (and the GPU build of
ONNX Runtime) *instead of* the CPU files. So the app downloads the CUDA wheels
into ``%LOCALAPPDATA%\\AudioSphere\\gpu`` when asked, unpacks them into a folder
named for the PyTorch version, and ``activate`` puts that folder ahead of the
bundled libraries on the next start. App updates never touch it, and the wheel
files stay in ``gpu\\downloads`` so they can be copied to another computer.

``activate`` runs before anything imports torch, so this module imports only the
standard library (and ``paths``) at the top.
"""

from __future__ import annotations

import hashlib
import http.client
import json
import os
import re
import shutil
import subprocess
import sys
import zipfile
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from typing import Any, Callable
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from audiosphere import paths

RUNTIME = "torch-2.15.0-cu132"  # the folder the CUDA files are unpacked into
MIN_CUDA = (13, 2)  # the driver must support at least this CUDA version
_INSTALLED_BYTES = 3_100_000_000  # what the wheels unpack to (an estimate, with room)
_SKIP = ("torch/include/",)  # build headers: not needed to run


@dataclass(frozen=True)
class Wheel:
    filename: str
    url: str
    size: int  # bytes, approximate (progress and the free-space check)
    sha256: str


WHEELS = (
    Wheel("torch-2.15.0+cu132-cp312-cp312-win_amd64.whl",
          "https://download-r2.pytorch.org/whl/cu132/torch-2.15.0%2Bcu132-cp312-cp312-win_amd64.whl",
          2_108_300_000,
          "14424b1514fc10a8a2352710234869c9af86a9223b582c3767b7512ec038f979"),
    Wheel("torchvision-0.29.2+cu132-py3-none-win_amd64.whl",
          "https://download-r2.pytorch.org/whl/cu132/torchvision-0.29.2%2Bcu132-py3-none-win_amd64.whl",
          6_600_000,
          "862549c03c6b69e5ce1178a29c0224983fa477b331f1518f59574e9123fd3562"),
    Wheel("torchaudio-2.11.1+cu132-py3-none-win_amd64.whl",
          "https://download-r2.pytorch.org/whl/cu132/torchaudio-2.11.1%2Bcu132-py3-none-win_amd64.whl",
          1_800_000,
          "c3a9228e74828810bc7afcf6cc3df5bd8f6557ba07fc73d14d66c981b221b3ab"),
    Wheel("onnxruntime_gpu-1.32.0-cp312-cp312-win_amd64.whl",
          "https://files.pythonhosted.org/packages/ee/3b/6ce3c2548db5f8f3e639373640fa7f7fcdbcbce7b754971c0b293ab105b5/"
          "onnxruntime_gpu-1.32.0-cp312-cp312-win_amd64.whl",
          157_765_830,
          "d8bc5d7668872889d605c1e7253581e021db7dea41a142ad2ab78d6d96f3f289"),
)


class GpuError(RuntimeError):
    """Something that stops the GPU components from being installed (shown as is)."""


def _gb(size: float) -> str:
    return f"{size / 1e9:.1f} GB"


# ----- start-up ------------------------------------------------------------

_active = False  # this process is using the downloaded files


def _ready(root: Path) -> dict[str, Any] | None:
    try:
        data = json.loads((root / RUNTIME / "ready.json").read_text("utf-8"))
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) and data.get("ok") is True else None


def load_settings() -> dict[str, Any]:
    try:
        data = json.loads(paths.settings_file().read_text("utf-8"))
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def save_settings(**changes: Any) -> None:
    settings = {**load_settings(), **changes}
    target = paths.settings_file()
    temporary = target.with_name(target.name + ".part")
    temporary.write_text(json.dumps(settings, indent=2), "utf-8")
    temporary.replace(target)


def activate(force: bool = False, root: Path | None = None) -> bool:
    """Makes this process use the downloaded GPU files, if they are installed and
    switched on. Call before torch is imported. ``force`` skips the checks (the
    install's own test run uses it)."""
    global _active  # pylint: disable=global-statement
    root = root or paths.gpu_dir()
    if not force and (_ready(root) is None or load_settings().get("useGpu", True) is False):
        return False
    folder = root / RUNTIME
    if not folder.is_dir():
        return False
    sys.path.insert(0, str(folder))
    library = folder / "torch" / "lib"
    if library.is_dir() and hasattr(os, "add_dll_directory"):
        os.add_dll_directory(str(library))
    _active = True
    return True


def probe() -> dict[str, Any]:
    """What this process ended up loading (used to check an install)."""
    import torch  # pylint: disable=import-outside-toplevel

    found: dict[str, Any] = {"torch": torch.__version__, "torchFile": torch.__file__,
                             "cuda": bool(torch.cuda.is_available())}
    if found["cuda"]:
        found["device"] = torch.cuda.get_device_name(0)
    try:
        import onnxruntime  # pylint: disable=import-outside-toplevel

        found["onnxProviders"] = onnxruntime.get_available_providers()
        found["onnxFile"] = onnxruntime.__file__
    except ImportError as error:
        found["onnxError"] = str(error)
    return found


# ----- the graphics card ---------------------------------------------------

def _smi() -> str | None:
    for candidate in (shutil.which("nvidia-smi"),
                      r"C:\Windows\System32\nvidia-smi.exe",
                      r"C:\Program Files\NVIDIA Corporation\NVSMI\nvidia-smi.exe"):
        if candidate and Path(candidate).is_file():
            return candidate
    return None


def parse_nvidia(query: str, full: str) -> dict[str, Any]:
    """The card, driver and highest CUDA version out of ``nvidia-smi``'s two outputs
    (``--query-gpu=name,driver_version --format=csv,noheader`` and the plain one)."""
    first = (query.strip().splitlines() or [""])[0]
    name, _, driver = (part.strip() for part in first.partition(","))
    cuda = re.search(r"CUDA Version:\s*(\d+)\.(\d+)", full)
    return {"card": name or None, "driver": driver or None,
            "cuda": (int(cuda.group(1)), int(cuda.group(2))) if cuda else None}


def driver_cuda() -> tuple[int, int] | None:
    """The newest CUDA version the installed driver supports, asked of the driver
    itself (``nvcuda.dll``), for when ``nvidia-smi`` does not print it."""
    try:
        import ctypes  # pylint: disable=import-outside-toplevel

        version = ctypes.c_int()
        if ctypes.WinDLL("nvcuda.dll").cuDriverGetVersion(ctypes.byref(version)) != 0:
            return None
    except (OSError, AttributeError):
        return None
    return (version.value // 1000, version.value % 1000 // 10) if version.value else None


def detect_nvidia(run: Callable[..., Any] = subprocess.run) -> dict[str, Any]:
    """The NVIDIA card and driver, found without PyTorch (all ``None`` if there
    is none)."""
    none: dict[str, Any] = {"card": None, "driver": None, "cuda": None}
    smi = _smi()
    if smi is None:
        return none
    from audiosphere.engine.media import NO_WINDOW  # pylint: disable=import-outside-toplevel

    try:
        query = run([smi, "--query-gpu=name,driver_version", "--format=csv,noheader"],
                    capture_output=True, text=True, timeout=15, creationflags=NO_WINDOW)
        full = run([smi], capture_output=True, text=True, timeout=15, creationflags=NO_WINDOW)
    except (OSError, subprocess.SubprocessError):
        return none
    found = parse_nvidia(query.stdout, full.stdout)
    if found["card"] and found["cuda"] is None:
        found["cuda"] = driver_cuda()
    return found


# ----- download and install ------------------------------------------------

class GpuRuntime:
    """The downloaded files: where they are, what is missing, and how to install."""

    def __init__(self, root: Path | None = None, wheels: tuple[Wheel, ...] = WHEELS,
                 probe_run: Callable[[], dict[str, Any]] | None = None,
                 detect: Callable[[], dict[str, Any]] = detect_nvidia):
        self.root = root or paths.gpu_dir()
        self.wheels = wheels
        self._probe_run = probe_run or self._probe_in_new_process
        self._detect = detect

    @property
    def downloads(self) -> Path:
        return self.root / "downloads"

    @property
    def runtime(self) -> Path:
        return self.root / RUNTIME

    def _have(self, wheel: Wheel) -> bool:
        path = self.downloads / wheel.filename
        return path.is_file() and path.stat().st_size > 0

    def _partial(self, wheel: Wheel) -> int:
        part = self.downloads / (wheel.filename + ".part")
        return part.stat().st_size if part.is_file() else 0

    def remaining_download(self) -> int:
        return sum(max(w.size - self._partial(w), 0) for w in self.wheels if not self._have(w))

    def free_bytes(self) -> int:
        self.root.mkdir(parents=True, exist_ok=True)
        return shutil.disk_usage(self.root).free

    def needed_bytes(self) -> int:
        """Free space the install needs (the wheels stay on disk afterwards)."""
        return self.remaining_download() + _INSTALLED_BYTES

    # -- status ---------------------------------------------------------------

    def status(self) -> dict[str, Any]:
        card = self._detect()
        cuda = card["cuda"]
        reason = None
        if card["card"] is None:
            reason = "No NVIDIA graphics card or driver was found on this computer."
        elif cuda is not None and cuda < MIN_CUDA:  # unknown is allowed: the install tests it
            seen = f"{cuda[0]}.{cuda[1]}"
            reason = (f"The graphics driver supports CUDA {seen}; CUDA "
                      f"{MIN_CUDA[0]}.{MIN_CUDA[1]} or newer is needed. Update the NVIDIA driver.")
        ready = _ready(self.root)
        use_gpu = load_settings().get("useGpu", True) is not False
        installed = (self.runtime / "ready.json").is_file()
        working = ready is not None
        return {
            "card": card["card"], "driver": card["driver"],
            "cudaVersion": f"{cuda[0]}.{cuda[1]}" if cuda else None,
            "supported": reason is None, "reason": reason,
            "installed": installed, "working": working,
            "cuda": ready.get("cuda") if ready else None,
            "device": ready.get("device") if ready else None,
            "useGpu": use_gpu, "active": _active,
            "needsRestart": _active != (working and use_gpu),
            "downloadsPath": str(self.downloads), "runtimePath": str(self.runtime),
            "files": [{"name": w.filename, "sizeMb": round(w.size / 1e6),
                       "present": self._have(w)} for w in self.wheels],
            "downloadMb": round(self.remaining_download() / 1e6),
            "neededMb": round(self.needed_bytes() / 1e6),
            "installedMb": round(_INSTALLED_BYTES / 1e6),
            "freeMb": round(self.free_bytes() / 1e6),
        }

    # -- install --------------------------------------------------------------

    def install(self, job) -> dict[str, Any]:
        """Downloads what is missing, checks every file, unpacks, and tests the
        result in a new process. ``job.report`` raises when the job is cancelled."""
        free, needed = self.free_bytes(), self.needed_bytes()
        if free < needed:
            raise GpuError(f"Not enough free disk space: the install needs about "
                           f"{_gb(needed)} and {_gb(free)} is free.")
        self.downloads.mkdir(parents=True, exist_ok=True)
        total = sum(w.size for w in self.wheels if not self._have(w)) or 1
        done = total - self.remaining_download()
        for wheel in self.wheels:
            if not self._have(wheel):
                done = self._download(wheel, job, done, total)
        for index, wheel in enumerate(self.wheels):
            job.report(0.6 + 0.1 * index / len(self.wheels), f"Checking {wheel.filename.split('-')[0]}")
            self._verify(wheel)
        folder = self._unpack(job)
        job.report(0.95, "Testing")
        shutil.rmtree(self.runtime, ignore_errors=True)
        os.replace(folder, self.runtime)
        try:
            found = self._probe_run()
        except Exception as error:  # pylint: disable=broad-exception-caught
            shutil.rmtree(self.runtime, ignore_errors=True)
            raise GpuError(f"The installed files could not be loaded: {error}") from error
        (self.runtime / "ready.json").write_text(json.dumps({
            "runtime": RUNTIME, "ok": True, "cuda": found.get("cuda", False),
            "device": found.get("device"), "torch": found.get("torch"),
            "installedAt": datetime.now().isoformat(timespec="seconds"),
        }), "utf-8")
        save_settings(useGpu=True)
        return found

    def _download(self, wheel: Wheel, job, done: int, total: int) -> int:
        """Fetches one wheel, carrying on from a partial file. Returns the bytes
        done so far across all wheels."""
        part = self.downloads / (wheel.filename + ".part")
        have = self._partial(wheel)
        headers = {"User-Agent": "AudioSphere"}
        if have:
            headers["Range"] = f"bytes={have}-"
        try:
            response = urlopen(Request(wheel.url, headers=headers), timeout=60)  # noqa: S310
        except HTTPError as error:
            if error.code != 416:  # 416: the partial file already has everything
                raise GpuError(f"Could not download {wheel.filename}: {error}") from error
            part.replace(self.downloads / wheel.filename)
            return done + have
        except OSError as error:
            raise GpuError(f"Could not download {wheel.filename}: {error}") from error
        with response:
            resumed = have > 0 and response.status == 206
            if have and not resumed:
                done -= have  # the server restarted the file
                have = 0
            expected = int(response.headers.get("Content-Length") or -1)
            received = 0
            try:
                with open(part, "ab" if resumed else "wb") as out:
                    while True:
                        chunk = response.read(1 << 20)
                        if not chunk:
                            break
                        out.write(chunk)
                        received += len(chunk)
                        done += len(chunk)
                        job.report(0.6 * min(done / total, 1.0),
                                   f"Downloading {wheel.filename.split('-')[0]}")
                if 0 <= expected != received:  # a cut connection can look like the end
                    raise http.client.IncompleteRead(b"", expected - received)
            except (OSError, http.client.HTTPException) as error:
                # what arrived stays in the .part file, so the next run carries on
                raise GpuError(f"The download of {wheel.filename} was interrupted ({error}). "
                               "Run the install again to carry on.") from error
        part.replace(self.downloads / wheel.filename)
        return done

    def _verify(self, wheel: Wheel) -> None:
        path = self.downloads / wheel.filename
        digest = hashlib.sha256()
        with open(path, "rb") as file:
            while chunk := file.read(1 << 22):
                digest.update(chunk)
        if digest.hexdigest() != wheel.sha256:
            path.unlink(missing_ok=True)
            raise GpuError(f"{wheel.filename} is not the expected file (its checksum differs), "
                           "so it was removed. Run the install again, or replace the file.")

    def _unpack(self, job) -> Path:
        target = self.root / (RUNTIME + ".installing")
        shutil.rmtree(target, ignore_errors=True)
        target.mkdir(parents=True)
        base = target.resolve()
        archives = [zipfile.ZipFile(self.downloads / w.filename) for w in self.wheels]
        try:
            members = [(z, i) for z in archives for i in z.infolist()
                       if not i.filename.startswith(_SKIP)]
            total = sum(i.file_size for _, i in members) or 1
            done = 0
            for archive, info in members:
                destination = (target / info.filename).resolve()
                if not destination.is_relative_to(base):
                    raise GpuError(f"{info.filename} would be unpacked outside its folder.")
                if info.is_dir():
                    destination.mkdir(parents=True, exist_ok=True)
                    continue
                destination.parent.mkdir(parents=True, exist_ok=True)
                with archive.open(info) as source, open(destination, "wb") as out:
                    while chunk := source.read(1 << 20):
                        out.write(chunk)
                        done += len(chunk)
                        job.report(0.7 + 0.25 * min(done / total, 1.0), "Unpacking")
        except BaseException:
            shutil.rmtree(target, ignore_errors=True)  # a cancelled or failed install leaves nothing
            raise
        finally:
            for archive in archives:
                archive.close()
        return target

    def _probe_in_new_process(self) -> dict[str, Any]:
        from audiosphere.engine.media import NO_WINDOW  # pylint: disable=import-outside-toplevel

        answer = self.root / "probe.json"
        answer.unlink(missing_ok=True)
        command = ([sys.executable] if getattr(sys, "frozen", False)
                   else [sys.executable, "-m", "audiosphere.cli"]) + ["--gpu-probe", str(answer)]
        env = {**os.environ, "AUDIOSPHERE_GPU_ROOT": str(self.root)}
        subprocess.run(command, capture_output=True, timeout=600, creationflags=NO_WINDOW,
                       env=env, check=False)
        try:
            found = json.loads(answer.read_text("utf-8"))
        except (OSError, ValueError):
            raise GpuError("the test run did not finish") from None
        finally:
            answer.unlink(missing_ok=True)
        if "error" in found:
            raise GpuError(found["error"])
        return found

    # -- remove ---------------------------------------------------------------

    def remove(self) -> None:
        """Deletes the unpacked GPU files (the downloaded wheels stay)."""
        shutil.rmtree(self.runtime, ignore_errors=True)
        shutil.rmtree(self.root / (RUNTIME + ".installing"), ignore_errors=True)

    def delete_downloads(self) -> None:
        shutil.rmtree(self.downloads, ignore_errors=True)
