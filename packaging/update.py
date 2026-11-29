"""Updates built packages in place: copies the app's code and UI into them.

    .venv\\Scripts\\python.exe packaging\\update.py [package folder ...]

With no arguments it updates ``dist\\AudioSphere``. Nothing is downloaded and
the program, the libraries and the models are not touched, so this takes
seconds. Run ``build.py`` again only when a Python dependency is added or
changed. Build the UI first (``npm run build`` in ``ui``) if it changed.
"""

from __future__ import annotations

import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def update(package: Path) -> None:
    internal = package / "_internal"
    if not (internal / "audiosphere").is_dir():
        raise SystemExit(f"{package} is not an AudioSphere package built with build.py.")
    for name in ("audiosphere", "ui/dist"):
        shutil.rmtree(internal / name)  # also drops files the new version no longer has
    shutil.copytree(ROOT / "audiosphere", internal / "audiosphere",
                    ignore=shutil.ignore_patterns("__pycache__", "*.pyc"))
    shutil.copytree(ROOT / "ui" / "dist", internal / "ui" / "dist")
    print("updated:", package)


def main() -> None:
    if not (ROOT / "ui" / "dist" / "index.html").is_file():
        npm = shutil.which("npm") or "npm"
        subprocess.run([npm, "run", "build"], cwd=ROOT / "ui", check=True)
    for package in [Path(p) for p in sys.argv[1:]] or [ROOT / "dist" / "AudioSphere"]:
        update(package)


if __name__ == "__main__":
    main()
