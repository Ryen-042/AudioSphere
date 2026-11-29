"""Where AudioSphere keeps files it creates (never inside the install dir)."""

import os
import sys
from pathlib import Path


def resource_dir() -> Path:
    """Where the read-only parts live: the installed app's folder when packaged
    (``bin/``, ``models/``, ``ui/dist/``), the repository root in development."""
    frozen = getattr(sys, "_MEIPASS", None)
    return Path(frozen) if frozen else Path(__file__).resolve().parent.parent


def data_dir() -> Path:
    """The per-user data folder, created on first use."""
    base = os.environ.get("LOCALAPPDATA") or Path.home() / ".local" / "share"
    path = Path(base) / "AudioSphere"
    path.mkdir(parents=True, exist_ok=True)
    return path


def combined_dir() -> Path:
    """Audio made by combining timeline clips into one file."""
    path = data_dir() / "combined"
    path.mkdir(exist_ok=True)
    return path


def isolated_dir() -> Path:
    """Voice/background files produced by the isolator."""
    path = data_dir() / "isolated"
    path.mkdir(exist_ok=True)
    return path


def gpu_dir() -> Path:
    """GPU components the person downloaded (see ``audiosphere.gpu``); kept across
    app updates."""
    path = data_dir() / "gpu"
    path.mkdir(exist_ok=True)
    return path


def history_dir() -> Path:
    """One automatic copy per editing session (see ``Api.autosave``)."""
    path = data_dir() / "history"
    path.mkdir(exist_ok=True)
    return path


def recovery_file() -> Path:
    """The single automatic copy older versions kept (moved into the history)."""
    return data_dir() / "recovery.asproj"


def settings_file() -> Path:
    return data_dir() / "settings.json"
