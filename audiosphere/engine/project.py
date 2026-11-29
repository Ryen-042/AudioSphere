"""The edit list: an ordered, single-track list of clips.

The UI owns editing (split, delete, insert, reorder); the engine only
validates the resulting list and renders it. Every value arrives from the UI
over the bridge, so it is checked here before it reaches ffmpeg.
"""

from __future__ import annotations

import math
from collections.abc import Mapping
from dataclasses import dataclass

from audiosphere.engine.media import Source

GAIN_MIN_DB = -60.0
GAIN_MAX_DB = 24.0
MIN_CLIP_SECONDS = 0.001
_END_TOLERANCE = 0.002  # UI times derive from a rounded probe duration


@dataclass(frozen=True)
class Clip:
    source: str  # id of an imported Source
    start: float  # seconds into the source
    end: float
    gain_db: float = 0.0
    # Share of an isolated voice in the mix (the rest is the file it was made
    # from, ``dry``). The engine sets ``dry`` from its source registry; it never
    # comes from the UI.
    wet: float = 1.0
    dry: str | None = None
    dry_offset: float = 0.0  # seconds: where the clip's range sits in ``dry``
    # Fades at the clip's own edges, in seconds of the clip's length (0 = none).
    fade_in: float = 0.0
    fade_out: float = 0.0

    @property
    def duration(self) -> float:
        return self.end - self.start

    @property
    def blends(self) -> bool:
        return self.dry is not None and self.wet < 1.0


def _number(value: object, name: str) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError(f"{name} must be a number.")
    if not math.isfinite(value):
        raise ValueError(f"{name} must be finite.")
    return float(value)


def parse_clips(raw: object, sources: Mapping[str, Source]) -> list[Clip]:
    """Validates the UI's clip list against the imported sources."""
    if not isinstance(raw, list) or not raw:
        raise ValueError("The timeline is empty: add audio before exporting.")
    clips = []
    for index, item in enumerate(raw, start=1):
        where = f"Clip {index}"
        if not isinstance(item, dict):
            raise ValueError(f"{where} is malformed.")
        source_id = item.get("source")
        source = sources.get(source_id) if isinstance(source_id, str) else None
        if source is None:
            raise ValueError(f"{where} refers to an unknown audio file.")
        start = _number(item.get("start"), f"{where} start")
        end = _number(item.get("end"), f"{where} end")
        gain = _number(item.get("gainDb", 0.0), f"{where} gain")
        if start < 0 or end > source.info.duration + _END_TOLERANCE:
            raise ValueError(f"{where} lies outside its audio file.")
        end = min(end, source.info.duration)
        if end - start < MIN_CLIP_SECONDS:
            raise ValueError(f"{where} is too short.")
        wet = _number(item.get("wet", 1.0), f"{where} voice mix")
        if not 0.0 <= wet <= 1.0:
            raise ValueError(f"{where} voice mix must be between 0 and 1.")
        if not GAIN_MIN_DB <= gain <= GAIN_MAX_DB:
            raise ValueError(f"{where} gain must be between {GAIN_MIN_DB:g} "
                             f"and {GAIN_MAX_DB:g} dB.")
        fade_in = _number(item.get("fadeIn", 0.0), f"{where} fade in")
        fade_out = _number(item.get("fadeOut", 0.0), f"{where} fade out")
        for value, label in ((fade_in, "fade in"), (fade_out, "fade out")):
            if not 0.0 <= value <= end - start + _END_TOLERANCE:
                raise ValueError(f"{where} {label} must be between 0 and the clip's length.")
        name = item.get("name")
        if name is not None and not (isinstance(name, str) and len(name) <= 120):
            raise ValueError(f"{where} name must be text of at most 120 characters.")
        clips.append(Clip(source_id, start, end, gain, wet, fade_in=fade_in, fade_out=fade_out))
    return clips
