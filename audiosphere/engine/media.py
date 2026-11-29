"""ffmpeg/ffprobe access: probing, decoding and waveform peaks."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
from dataclasses import dataclass

import numpy as np

from audiosphere.paths import resource_dir

# Keep console windows from flashing when the GUI app spawns ffmpeg.
NO_WINDOW = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0

PEAK_RATE = 100  # waveform buckets per second of audio
_PEAK_DECODE_RATE = 8000  # peaks are drawn from a cheap 8 kHz mono decode


class MediaError(Exception):
    """A file could not be read as audio, or ffmpeg is unavailable."""


@dataclass(frozen=True)
class MediaInfo:
    duration: float  # seconds
    sample_rate: int
    channels: int


@dataclass(frozen=True)
class Source:
    """An imported audio file the project can draw clips from."""
    id: str
    path: str
    info: MediaInfo


def tool(name: str) -> str:
    """Path of an ffmpeg-family executable."""
    bundled = resource_dir() / "bin" / f"{name}.exe"
    found = str(bundled) if bundled.is_file() else shutil.which(name)
    if found is None:
        raise MediaError(f"{name} was not found. Install ffmpeg and add it "
                         "to PATH.")
    return found


def probe(path: str) -> MediaInfo:
    """Duration, sample rate and channel count of the first audio stream."""
    result = subprocess.run(
        [
            tool("ffprobe"), "-v", "error", "-select_streams", "a:0",
            "-show_entries",
            "stream=sample_rate,channels,duration:format=duration", "-of",
            "json", path
        ],
        capture_output=True,
        text=True,
        creationflags=NO_WINDOW,
    )
    if result.returncode != 0:
        raise MediaError(result.stderr.strip() or "Unreadable media file.")
    data = json.loads(result.stdout or "{}")
    streams = data.get("streams") or []
    if not streams:
        raise MediaError("The file has no audio stream.")
    stream = streams[0]
    raw = stream.get("duration") or (data.get("format") or {}).get("duration")
    try:
        duration = float(raw)
        info = MediaInfo(duration, int(stream["sample_rate"]),
                         int(stream["channels"]))
    except (TypeError, ValueError, KeyError) as error:
        raise MediaError("The file's audio details could not be read.") from error
    if not duration > 0:
        raise MediaError("The file contains no audio.")
    return info


def _mono_filter(channels: int) -> list[str]:
    """ffmpeg args that average all channels into one.

    ffmpeg's own ``-ac 1`` sums at 1/sqrt(2), which is up to 3 dB louder than
    the original for correlated stereo and can clip; a plain average keeps
    levels, like the isolator library's own mono conversion.
    """
    if channels <= 1:
        return []
    weight = 1 / channels
    mix = "+".join(f"{weight:.8f}*c{i}" for i in range(channels))
    return ["-af", f"pan=mono|c0={mix}"]


def decode_mono(path: str, sample_rate: int, channels: int,
                start: float = 0.0, end: float | None = None) -> np.ndarray:
    """The file (or its ``start``..``end`` seconds) as float32 mono (channels
    averaged) at ``sample_rate``."""
    return _decode(path, sample_rate, 1, _mono_filter(channels), start, end)


def decode_stereo(path: str, sample_rate: int, start: float = 0.0,
                  end: float | None = None) -> np.ndarray:
    """The file (or its ``start``..``end`` seconds) as float32 stereo, shape
    ``(samples, 2)``, at ``sample_rate`` (mono files are duplicated)."""
    return _decode(path, sample_rate, 2, [], start, end)


def _decode(path: str, sample_rate: int, out_channels: int, audio_filter: list[str],
            start: float, end: float | None) -> np.ndarray:
    # Decode from a whole second at least a second early and drop the lead-in:
    # MP3/AAC decoders give wrong samples for the first frames after a seek.
    lead = max(0, int(start) - 1) if start > 0 else 0
    window = ["-ss", str(lead)] if lead else []
    if end is not None:
        window += ["-t", f"{end - lead:.6f}"]
    result = subprocess.run(
        [
            tool("ffmpeg"), "-v", "error", "-nostdin", *window, "-i", path, "-vn",
            *audio_filter, "-ac", str(out_channels), "-ar",
            str(sample_rate), "-f", "f32le", "-"
        ],
        capture_output=True,
        creationflags=NO_WINDOW,
    )
    if result.returncode != 0:
        raise MediaError(result.stderr.decode(errors="replace").strip())
    audio = np.frombuffer(result.stdout, dtype="<f4").copy()
    audio = audio.reshape(-1, out_channels)
    first = round(start * sample_rate) - lead * sample_rate
    audio = (audio[first:] if end is None else
             audio[first:first + round(end * sample_rate) - round(start * sample_rate)])
    return audio[:, 0] if out_channels == 1 else audio


def peaks(path: str, channels: int) -> list[float]:
    """Waveform overview as flat ``[min0, max0, min1, max1, ...]``.

    One pair per ``1 / PEAK_RATE`` second, decoded in a streaming pass so
    long files never sit in memory whole.
    """
    per_bucket = _PEAK_DECODE_RATE // PEAK_RATE
    block_bytes = per_bucket * 4096 * 4
    process = subprocess.Popen(
        [
            tool("ffmpeg"), "-v", "error", "-nostdin", "-i", path, "-vn",
            *_mono_filter(channels), "-ac", "1", "-ar",
            str(_PEAK_DECODE_RATE), "-f", "f32le", "-"
        ],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        creationflags=NO_WINDOW,
    )
    out: list[np.ndarray] = []
    leftover = np.empty(0, dtype="<f4")
    assert process.stdout is not None
    while True:
        raw = process.stdout.read(block_bytes)
        if not raw:
            break
        data = np.concatenate((leftover, np.frombuffer(raw[:len(raw) // 4 * 4],
                                                       dtype="<f4")))
        whole = len(data) // per_bucket * per_bucket
        leftover = data[whole:]
        if whole:
            out.append(_min_max(data[:whole].reshape(-1, per_bucket)))
    if len(leftover):
        out.append(_min_max(leftover.reshape(1, -1)))
    error = process.stderr.read().decode(errors="replace").strip()  # type: ignore[union-attr]
    if process.wait() != 0:
        raise MediaError(error or "Could not decode the file.")
    if not out:
        return []
    return np.round(np.concatenate(out).ravel(), 3).tolist()


def _min_max(buckets: np.ndarray) -> np.ndarray:
    return np.stack((buckets.min(axis=1), buckets.max(axis=1)), axis=1)
