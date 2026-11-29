"""The person's settings file (``settings.json`` in the data folder).

It also holds what other parts keep there (``useGpu``). The preferences the UI may
read and change are listed in ``PREFS``: each has a default and a check, so a
damaged file or a bad request never gets a wrong value into the app.
"""

from __future__ import annotations

import json
import re
from typing import Any, Callable

from audiosphere import paths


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


def _flag(value: Any) -> bool:
    return isinstance(value, bool)


def _whole(low: int, high: int, nullable: bool = False) -> Callable[[Any], bool]:
    def check(value: Any) -> bool:
        if value is None:
            return nullable
        return isinstance(value, int) and not isinstance(value, bool) and low <= value <= high
    return check


def _number(low: float, high: float, nullable: bool = False) -> Callable[[Any], bool]:
    def check(value: Any) -> bool:
        if value is None:
            return nullable
        return isinstance(value, (int, float)) and not isinstance(value, bool) and low <= value <= high
    return check


def _one_of(choices: tuple[str, ...], nullable: bool = False) -> Callable[[Any], bool]:
    return lambda value: (nullable and value is None) or (isinstance(value, str) and value in choices)


def _text(limit: int) -> Callable[[Any], bool]:
    return lambda value: isinstance(value, str) and len(value) <= limit


def _keys(value: Any) -> bool:
    """Shortcut keys the person changed: action name -> key combination ("Ctrl+Shift+Z")."""
    return (isinstance(value, dict) and len(value) <= 40
            and all(isinstance(k, str) and re.fullmatch(r"[A-Za-z]{1,24}", k)
                    and isinstance(v, str) and 0 < len(v) <= 40 for k, v in value.items()))


# name -> (default, check)
PREFS: dict[str, tuple[Any, Callable[[Any], bool]]] = {
    "autosave": (True, _flag),                    # keep autosaved projects (the history)
    "historyLimit": (20, _whole(5, 100)),         # how many autosaved projects are kept
    "libraryWidth": (320, _whole(220, 700)),      # px
    "libraryHidden": (False, _flag),
    "trackHeight": (None, _whole(110, 700, True)),  # px of the main waveform; None = fill the space
    # the export dialog's last choices
    "exportFormat": ("wav", _one_of(("wav", "flac", "mp3", "m4a", "ogg"))),
    "exportSpeed": (1.0, _number(0.5, 3.0)),
    "exportLoudness": (None, _number(-30.0, -5.0, True)),  # LUFS; None = leave the level
    "exportMono": (False, _flag),
    "exportDetails": (True, _flag),  # write the title, cover and so on into the file
    "exportBitrate": (None, _one_of(("64k", "96k", "128k", "192k", "256k", "320k"), True)),
    "theme": ("system", _one_of(("system", "dark", "light"))),
    "isolateMethod": ("", _text(120)),  # the method the Isolate dialog opens on
    "silenceMin": (0.4, _number(0.1, 5.0)),   # seconds of quiet the silence trimmer treats as a pause
    "silenceKeep": (0.15, _number(0.0, 2.0)),  # seconds of quiet it leaves at each cut
    "shortcuts": ({}, _keys),
    "exportPreset": ("custom", _one_of(("custom", "podcast", "voice", "streaming", "archive"))),
}


def get_prefs() -> dict[str, Any]:
    saved = load_settings()
    return {name: saved[name] if name in saved and check(saved[name]) else default
            for name, (default, check) in PREFS.items()}


def set_prefs(changes: Any) -> dict[str, Any]:
    """Saves the given preferences (all or none) and returns every preference."""
    if not isinstance(changes, dict):
        raise ValueError("Preferences must be an object.")
    for name, value in changes.items():
        if name not in PREFS:
            raise ValueError(f"Unknown preference {name!r}.")
        if not PREFS[name][1](value):
            raise ValueError(f"Invalid value for {name!r}.")
    if changes:
        save_settings(**changes)
    return get_prefs()
