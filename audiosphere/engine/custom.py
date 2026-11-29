"""Isolation models people add themselves.

Any ``.onnx`` model (MDX-Net) or ``.ckpt`` model with its ``.yaml`` config that
is copied into the models folder shows up as an isolation method. What the app
knows about it is kept in ``<model file>.json`` next to it: the description
(written from a benchmark, or pasted from an AI chat) and the measured facts.
"""

from __future__ import annotations

import json
import re
from pathlib import Path

from audiosphere.engine import methods

PREFIX = "custom:"
EXTENSIONS = (".onnx", ".ckpt")
LIMITS = {"name": 50, "summary": 140, "does": 400}  # characters
LIST_LIMIT = 4  # most pros, and most cons
_ITEM_LIMIT = 140


def method_id(model_file: str) -> str:
    return PREFIX + model_file


def sidecar(models_dir: Path, model_file: str) -> Path:
    return models_dir / (model_file + ".json")


def _text(value: object, limit: int, what: str) -> str:
    if not isinstance(value, str):
        raise ValueError(f"The {what} must be text.")
    value = re.sub(r"\s+", " ", value).strip()
    if not value or len(value) > limit or not value.isprintable():
        raise ValueError(f"The {what} must be 1 to {limit} readable characters.")
    return value


def clean_description(data: object) -> dict:
    """The description fields out of ``data``, checked. Raises ``ValueError``
    saying what is wrong (the text may come from outside the app)."""
    if not isinstance(data, dict):
        raise ValueError("The description must be a JSON object.")
    clean: dict = {key: _text(data.get(key), limit, key) for key, limit in LIMITS.items()}
    for key in ("pros", "cons"):
        items = data.get(key)
        if not isinstance(items, list) or not 1 <= len(items) <= LIST_LIMIT:
            raise ValueError(f"The {key} must be a list of 1 to {LIST_LIMIT} short sentences.")
        clean[key] = [_text(item, _ITEM_LIMIT, key) for item in items]
    return clean


def _read(models_dir: Path, model_file: str) -> tuple[dict | None, dict]:
    """(description, facts) from the sidecar; what is missing or damaged is
    simply absent."""
    try:
        data = json.loads(sidecar(models_dir, model_file).read_text("utf-8"))
        facts = data["facts"] if isinstance(data["facts"], dict) else {}
    except (OSError, ValueError, KeyError, TypeError):
        return None, {}
    try:
        return clean_description(data.get("description")), facts
    except ValueError:
        return None, facts


def read_facts(models_dir: Path, model_file: str) -> dict:
    return _read(models_dir, model_file)[1]


def write(models_dir: Path, model_file: str, description: dict, facts: dict) -> None:
    path = sidecar(models_dir, model_file)
    temporary = path.with_name(path.name + ".part")
    temporary.write_text(json.dumps({"description": description, "facts": facts},
                                    indent=2), "utf-8")
    temporary.replace(path)


def read_description(models_dir: Path, model_file: str) -> dict | None:
    return _read(models_dir, model_file)[0]


def _problem(models_dir: Path, model_file: str) -> str | None:
    if model_file.lower().endswith(".ckpt"):
        config = Path(model_file).with_suffix(".yaml").name
        if not (models_dir / config).is_file():
            return f"Needs its settings file: copy {config} into the same folder."
    return None


def load(models_dir: Path, model_file: str) -> methods.Method:
    description, facts = _read(models_dir, model_file)
    speed = facts.get("cpuSecondsPerSecond")
    if not isinstance(speed, (int, float)) or isinstance(speed, bool) or speed <= 0:
        speed = None
    if description is None:
        stem = Path(model_file).stem
        description = {
            "name": f"Custom – {stem}",
            "summary": f"A model you added ({model_file}); not tested yet.",
            "does": ("A stem-separation model from the models folder. It should give "
                     "the vocals and the music as two stereo files. Test it to measure "
                     "its speed and check that it works here."),
            "pros": [],
            "cons": ["Not tested yet: its speed is unknown and it may not work in this app"],
        }
    return methods.Method(
        id=method_id(model_file), name=description["name"],
        summary=description["summary"], does=description["does"],
        pros=tuple(description["pros"]), cons=tuple(description["cons"]),
        cpu_seconds_per_second=speed, outputs=("vocals", "music"),
        model_file=model_file, custom=True, problem=_problem(models_dir, model_file),
        short=Path(model_file).stem)


def scan(models_dir: Path) -> list[methods.Method]:
    """The models in the folder that are not one of the built-in methods."""
    own = {m.model_file for m in methods.METHODS.values()}
    try:
        files = sorted(p.name for p in models_dir.iterdir()
                       if p.is_file() and p.suffix.lower() in EXTENSIONS)
    except OSError:
        return []
    return [load(models_dir, name) for name in files if name not in own]


def get(models_dir: Path, chosen: str) -> methods.Method:
    """The custom method with this id. Raises ``ValueError`` for anything that
    is not a model file in the folder (the id comes from the UI)."""
    name = chosen.removeprefix(PREFIX)
    own = {m.model_file for m in methods.METHODS.values()}
    if (not chosen.startswith(PREFIX) or Path(name).name != name or name in own
            or Path(name).suffix.lower() not in EXTENSIONS
            or not (models_dir / name).is_file()):
        raise ValueError("Unknown isolation method.")
    return load(models_dir, name)
