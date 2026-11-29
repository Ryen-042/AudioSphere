"""Builds the AudioSphere app folder: ``dist/AudioSphere/AudioSphere.exe``.

    .venv\\Scripts\\python.exe packaging\\build.py

Nothing is downloaded. It copies the ffmpeg already on PATH, builds the UI if
needed, then runs PyInstaller, which copies every model in the project's
``models/`` folder into the package. That folder is the one permanent store of
model weights (never cleaned by a build):

    models/denoiser.safetensors          Voice Isolator (checked against the pinned checksum)
    models/separation/                   vocal/music separators and their config files

This one package runs on CPU-only and NVIDIA machines alike: GPU support is
downloaded later from the app's Options (see audiosphere/gpu.py). After the first
build, ``update.py`` brings a package up to date without rebuilding it.
"""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))  # run from anywhere, installed or not
STAGE = ROOT / "build" / "stage"
MODELS = ROOT / "models"


def stage_ffmpeg() -> None:
    (STAGE / "bin").mkdir(parents=True, exist_ok=True)
    for name in ("ffmpeg", "ffprobe"):
        found = shutil.which(name)
        if found is None:
            raise SystemExit(f"{name} is not on PATH; it is bundled from there.")
        shutil.copy2(found, STAGE / "bin" / f"{name}.exe")
        print(f"staged {name}: {found}")


def check_models() -> None:
    """The model store must be complete, and the Voice Isolator weights genuine."""
    from audiosphere.engine.methods import METHODS  # pylint: disable=import-outside-toplevel
    from inworld.voice_isolation import registry  # pylint: disable=import-outside-toplevel

    entry = registry.MODELS["voice-isolator-v1"]
    weights = MODELS / entry["filename"]
    if not weights.is_file():
        raise SystemExit(f"{weights} is missing. Copy the Voice Isolator weights there.")
    if registry.sha256_file(str(weights)) != entry["sha256"]:
        raise SystemExit("The Voice Isolator weights do not match the pinned checksum.")
    for method in METHODS.values():
        if method.model_file and not (MODELS / "separation" / method.model_file).is_file():
            raise SystemExit(f"{method.model_file} is missing from {MODELS / 'separation'}.")
    print("models:", ", ".join(sorted(p.name for p in MODELS.rglob("*") if p.is_file())))


def build_ui() -> None:
    if (ROOT / "ui" / "dist" / "index.html").exists():
        return
    npm = shutil.which("npm") or "npm"
    subprocess.run([npm, "run", "build"], cwd=ROOT / "ui", check=True)


def main() -> None:
    build_ui()
    shutil.rmtree(STAGE, ignore_errors=True)
    stage_ffmpeg()
    check_models()
    subprocess.run(
        [sys.executable, "-m", "PyInstaller", "--noconfirm", "--clean",
         "--workpath", str(ROOT / "build" / "pyi"), "--distpath", str(ROOT / "dist"),
         str(ROOT / "packaging" / "audiosphere.spec")],
        check=True,
    )
    print("built:", ROOT / "dist" / "AudioSphere" / "AudioSphere.exe")
    if "--installer" in sys.argv:  # no longer part of the normal workflow
        build_installer()


def build_installer() -> None:
    candidates = [shutil.which("iscc")] + [
        str(Path(base) / "Inno Setup 6" / "ISCC.exe")
        for base in (os.environ.get("ProgramFiles(x86)"), os.environ.get("ProgramFiles"),
                     os.environ.get("LOCALAPPDATA") and Path(os.environ["LOCALAPPDATA"]) / "Programs")
        if base
    ]
    iscc = next((c for c in candidates if c and Path(c).is_file()), None)
    if iscc is None:
        raise SystemExit("Inno Setup 6 (ISCC.exe) was not found; install it to build the installer.")
    subprocess.run([iscc, str(ROOT / "packaging" / "installer.iss")], check=True)


if __name__ == "__main__":
    main()
