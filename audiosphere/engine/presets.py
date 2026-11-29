"""Ready-made export settings (shown in the export dialog; each fills in the format,
loudness, mono and bitrate, which can then be changed)."""

from __future__ import annotations

from dataclasses import asdict, dataclass
from typing import Any


@dataclass(frozen=True)
class Preset:
    id: str
    name: str
    description: str
    format: str
    loudness: float | None  # LUFS to bring the level to, or None to leave it
    mono: bool
    bitrate: str | None  # lossy formats only; None = the format's usual quality


PRESETS = (
    Preset("podcast", "Podcast", "MP3 at -16 LUFS: the usual level for podcasts.", "mp3", -16.0, False, None),
    Preset("voice", "Voice, small file", "Mono MP3 at 64 kbps and -16 LUFS: speech in a small file.",
           "mp3", -16.0, True, "64k"),
    Preset("streaming", "Streaming", "M4A at -14 LUFS: the level music and video services aim for.",
           "m4a", -14.0, False, None),
    Preset("archive", "Archive (lossless)", "FLAC with the level left as it is.", "flac", None, False, None),
)


def as_dicts() -> list[dict[str, Any]]:
    return [asdict(preset) for preset in PRESETS]
