"""Renders an edit list: to a file (export) or as a block stream (preview).

Each clip is decoded by its own small ffmpeg call, shaped in NumPy (gain and a
short fade at *internal* joins, so cuts never click and the project's first
and last samples stay untouched) and handed on block by block. Export streams
the blocks into one encoder process; the live preview streams the very same
blocks to the player, so what you hear is what you export. Memory stays at one
block regardless of clip length, the number of clips is unbounded (no
command-line length limit), and progress and cancellation are per block.
"""

from __future__ import annotations

import os
import subprocess
from collections.abc import Iterator, Mapping, Sequence
from dataclasses import dataclass, replace

import numpy as np

from audiosphere.engine.jobs import Job
from audiosphere.engine.media import NO_WINDOW, MediaError, Source, tool
from audiosphere.engine.project import Clip

JOIN_FADE_SECONDS = 0.005
MIN_SPEED, MAX_SPEED = 0.5, 3.0  # export speed limits (times normal)
_BLOCK_SECONDS = 5.0

# format -> (ffmpeg muxer, encoder args). The muxer is explicit because the
# file is written as "<name>.part" and renamed once complete.
FORMATS: dict[str, tuple[str, list[str]]] = {
    "wav": ("wav", ["-c:a", "pcm_s16le"]),
    # internal: lossless intermediate for combined clips (not offered for export)
    "wav32f": ("wav", ["-c:a", "pcm_f32le"]),
    "flac": ("flac", ["-c:a", "flac"]),
    "mp3": ("mp3", ["-c:a", "libmp3lame", "-q:a", "2"]),
    "m4a": ("ipod", ["-c:a", "aac", "-b:a", "192k"]),
    "ogg": ("ogg", ["-c:a", "libvorbis", "-q:a", "5"]),
}


def check_speed(speed: object) -> float:
    """``speed`` as a float, or ``ValueError`` if it is not a usable export speed."""
    if (isinstance(speed, bool) or not isinstance(speed, (int, float))
            or not MIN_SPEED <= speed <= MAX_SPEED):
        raise ValueError(f"Speed must be between {MIN_SPEED}x and {MAX_SPEED}x.")
    return float(speed)


def tempo_args(speed: float) -> list[str]:
    """ffmpeg arguments that make the audio ``speed`` times faster at the same
    pitch (none for normal speed). One ``atempo`` step handles 0.5 to 2, so a
    faster speed is a chain of steps."""
    if speed == 1.0:
        return []
    steps, left = [], speed
    while left > 2.0:
        steps.append(2.0)
        left /= 2.0
    steps.append(left)
    return ["-af", ",".join(f"atempo={step:.6f}" for step in steps)]


def stream_layout(clips: list[Clip], sources: Mapping[str, Source]) -> tuple[int, int]:
    """(sample rate, channels) every clip is converted to: the highest source
    rate, stereo unless every clip's source is mono."""
    used = [sources[c.source] for c in clips]
    used += [sources[c.dry] for c in clips if c.blends and c.dry]
    rate = max(s.info.sample_rate for s in used)
    channels = 1 if all(s.info.channels == 1 for s in used) else 2
    return rate, channels


def total_frames(clips: list[Clip], rate: int) -> int:
    return sum(_samples(c, rate) for c in clips)


def to_pcm16(block: np.ndarray) -> np.ndarray:
    """Float blocks as 16-bit samples, scaled and clipped like ffmpeg's own."""
    return np.clip(np.rint(block * 32768.0), -32768, 32767).astype("<i2")


def render(clips: list[Clip], sources: Mapping[str, Source], out_path: str,
           fmt: str, job: Job | None = None, speed: float = 1.0) -> str:
    """Writes the clips, in order, to ``out_path`` and returns that path. The
    result plays ``speed`` times faster (same pitch) and is that much shorter."""
    if fmt not in FORMATS:
        raise ValueError(f"Unsupported format {fmt!r}.")
    speed = check_speed(speed)
    rate, channels = stream_layout(clips, sources)
    total = total_frames(clips, rate)
    muxer, codec = FORMATS[fmt]
    partial = out_path + ".part"

    encoder = subprocess.Popen(
        [
            tool("ffmpeg"), "-v", "error", "-nostdin", "-y", "-f", "f32le",
            "-ar",
            str(rate), "-ac",
            str(channels), "-i", "-", *tempo_args(speed), *codec, "-f", muxer, partial
        ],
        stdin=subprocess.PIPE,
        stderr=subprocess.PIPE,
        creationflags=NO_WINDOW,
    )
    assert encoder.stdin is not None and encoder.stderr is not None
    done = 0
    try:
        for block in iter_blocks(clips, sources, rate, channels):
            encoder.stdin.write(block.tobytes())
            done += len(block)
            if job is not None:
                job.report(done / total, "Exporting")
        encoder.stdin.close()
        error = encoder.stderr.read().decode(errors="replace").strip()
        if encoder.wait() != 0:
            raise MediaError(error or "Export failed.")
        os.replace(partial, out_path)
    except BrokenPipeError as error:  # the encoder died: its stderr says why
        detail = encoder.stderr.read().decode(errors="replace").strip()
        raise MediaError(detail or "The encoder stopped unexpectedly.") from error
    finally:
        if encoder.poll() is None:  # cancelled or failed mid-run
            encoder.kill()
            encoder.wait()
        if os.path.exists(partial):
            os.unlink(partial)
    return out_path


def iter_blocks(clips: list[Clip], sources: Mapping[str, Source], rate: int,
                channels: int, start_frame: int = 0,
                block_seconds: float = _BLOCK_SECONDS) -> Iterator[np.ndarray]:
    """The whole timeline as float32 blocks [frames, channels], from
    ``start_frame`` on. Starting mid-clip yields exactly the samples a full
    render has from that point (including the rest of a join fade)."""
    last = len(clips) - 1
    position = 0
    for index, clip in enumerate(clips):
        n = _samples(clip, rate)
        if start_frame < position + n:
            # A join between pieces that were one continuous stretch of audio
            # (a plain split) is seamless: only real cuts get a fade.
            yield from _mixed_blocks(clip, sources, rate, channels,
                                     fade_in=index > 0 and
                                     not _continues(clips[index - 1], clip),
                                     fade_out=index < last and
                                     not _continues(clip, clips[index + 1]),
                                     skip=max(0, start_frame - position),
                                     block_seconds=block_seconds)
        position += n


def _mixed_blocks(clip: Clip, sources: Mapping[str, Source], rate: int,
                  channels: int, **options) -> Iterator[np.ndarray]:
    """The clip's blocks; for a voice mixed with its original, the blend of
    the two (both decode the same range, so their blocks line up)."""
    wet = _clip_blocks(clip, sources[clip.source], rate, channels, **options)
    if not clip.blends:
        yield from wet
        return
    assert clip.dry is not None
    dry = _clip_blocks(replace(clip, source=clip.dry, dry=None,
                              start=clip.start + clip.dry_offset,
                              end=clip.end + clip.dry_offset),
                       sources[clip.dry], rate, channels, **options)
    try:
        for w, d in zip(wet, dry):
            yield (clip.wet * w + (1.0 - clip.wet) * d).astype("<f4")
    finally:
        wet.close()
        dry.close()


def _fade_curve(x: np.ndarray) -> np.ndarray:
    """Gain along a fade, x from 0 (silent) to 1 (full): a smooth S-curve."""
    return (0.5 - 0.5 * np.cos(np.pi * x)).astype("<f4")


def _continues(first: Clip, second: Clip) -> bool:
    """True when ``second`` carries on exactly where ``first`` stops."""
    return (first.source == second.source and first.gain_db == second.gain_db
            and first.wet == second.wet and first.dry == second.dry
            and first.dry_offset == second.dry_offset
            and first.fade_out == 0.0 and second.fade_in == 0.0  # a fade at the seam is not seamless
            and abs(first.end - second.start) < 1e-6)


def _samples(clip: Clip, rate: int) -> int:
    """Length in samples. Counted between the clip's edges on the file's own
    sample grid, so clips that follow one another in the source tile exactly."""
    return max(1, round(clip.end * rate) - round(clip.start * rate))


def _clip_blocks(clip: Clip, source: Source, rate: int, channels: int, *,
                 fade_in: bool, fade_out: bool, skip: int = 0,
                 block_seconds: float = _BLOCK_SECONDS) -> Iterator[np.ndarray]:
    """The clip as float32 blocks [frames, channels], gain and fades applied,
    leaving out its first ``skip`` samples.

    The clip is exactly ``_samples`` long: a decode that comes up a sample
    short is zero-padded, one that runs long is cut.
    """
    n = _samples(clip, rate)
    fade = min(round(JOIN_FADE_SECONDS * rate), n // 2)
    # the clip's own fades (a smooth curve); together they never run past its length
    fade_in_n = min(round(clip.fade_in * rate), n)
    fade_out_n = min(round(clip.fade_out * rate), n - fade_in_n)
    gain = 10 ** (clip.gain_db / 20)
    block = max(1, round(block_seconds * rate))

    # Always start decoding at least a second before the first sample we need,
    # on a whole second, and throw the lead-in away. A whole second keeps the
    # resampler's sample grid in phase with a decode from the file's start (it
    # is a whole number of samples at any rate); the lead-in lets the decoder
    # settle (MP3 and AAC produce wrong samples for the first frames after a
    # seek, which would otherwise be a glitch at every cut).
    first = round(clip.start * rate) + skip
    lead_start = max(0, first // rate - 1)
    discard = first - lead_start * rate
    command = [
        tool("ffmpeg"), "-v", "error", "-nostdin", "-ss", f"{lead_start:.6f}",
        "-t", f"{(discard + n - skip) / rate:.6f}", "-i", source.path, "-vn"
    ]
    if channels == 2 and source.info.channels == 1:
        # ffmpeg's own mono->stereo upmix is 3 dB quieter; duplicate instead.
        command += ["-af", "pan=stereo|c0=c0|c1=c0"]
    command += ["-ac", str(channels), "-ar", str(rate), "-f", "f32le", "-"]
    process = subprocess.Popen(command,
                               stdout=subprocess.PIPE,
                               stderr=subprocess.PIPE,
                               creationflags=NO_WINDOW)
    assert process.stdout is not None and process.stderr is not None
    try:
        while discard > 0:  # the pre-roll: decoded, never heard
            chunk = min(discard, block) * channels * 4
            if len(process.stdout.read(chunk)) < chunk:
                break  # the decode ended early; the loop below pads silence
            discard -= chunk // (channels * 4)
        position = skip
        while position < n:
            count = min(block, n - position)
            raw = process.stdout.read(count * channels * 4)
            data = np.frombuffer(raw[:len(raw) // (channels * 4) * channels * 4],
                                 dtype="<f4").reshape(-1, channels)
            if len(data) < count:  # decode ended early: pad with silence
                if position == skip and len(data) == 0:
                    error = process.stderr.read().decode(errors="replace")
                    if process.wait() != 0:
                        raise MediaError(error.strip() or
                                         "Could not decode the audio.")
                data = np.concatenate(
                    (data, np.zeros((count - len(data), channels), "<f4")))
            index = np.arange(position, position + count)
            envelope = np.full(count, gain, dtype="<f4")
            if fade_in and fade:
                envelope *= np.minimum(index / fade, 1.0)
            if fade_out and fade:
                envelope *= np.minimum((n - 1 - index) / fade, 1.0)
            if fade_in_n:
                envelope *= _fade_curve(np.minimum(index / fade_in_n, 1.0))
            if fade_out_n:
                envelope *= _fade_curve(np.minimum((n - 1 - index) / fade_out_n, 1.0))
            yield (data * envelope[:, None]).astype("<f4")
            position += count
    finally:
        if process.poll() is None:
            process.kill()
        process.wait()


@dataclass(frozen=True)
class Layer:
    """One file in a layered preview: all of it, starting ``offset`` seconds late."""

    clip: Clip
    offset: float = 0.0


_KNEE = 0.9  # a sum of layers is left alone below this level


def soft_limit(block: np.ndarray) -> np.ndarray:
    """Keeps a sum of layers inside +-1 without a harsh clip: unchanged up to the
    knee, then eased towards 1."""
    magnitude = np.abs(block)
    over = magnitude > _KNEE
    if not over.any():
        return block
    room = 1.0 - _KNEE
    limited = block.copy()
    limited[over] = np.sign(block[over]) * (_KNEE + room * np.tanh((magnitude[over] - _KNEE) / room))
    return limited


class _Feed:
    """A layer's audio, handed out as exact-size slices of the shared timeline."""

    def __init__(self, layer: Layer, sources: Mapping[str, Source], rate: int,
                 channels: int, start_frame: int, block_seconds: float):
        self._lead = round(layer.offset * rate)
        self._channels = channels
        self._position = start_frame  # the next frame of the shared timeline
        self._blocks = iter_blocks([layer.clip], sources, rate, channels,
                                   max(0, start_frame - self._lead), block_seconds)
        self._rest = np.zeros((0, channels), np.float32)
        self._done = False

    def take(self, n: int) -> np.ndarray:
        out = np.zeros((n, self._channels), np.float32)
        before = min(n, max(0, self._lead - self._position))  # silence before it starts
        filled = before
        while filled < n and not self._done:
            if len(self._rest) == 0:
                try:
                    self._rest = next(self._blocks)
                except StopIteration:
                    self._done = True
                    break
            use = min(n - filled, len(self._rest))
            out[filled:filled + use] = self._rest[:use]
            self._rest = self._rest[use:]
            filled += use
        self._position += n
        return out

    def close(self) -> None:
        self._blocks.close()


def iter_layers(layers: Sequence[Layer], sources: Mapping[str, Source], rate: int,
                channels: int, frames: int, start_frame: int = 0,
                block_seconds: float = _BLOCK_SECONDS) -> Iterator[np.ndarray]:
    """The layers added together as float32 blocks [frames, channels], from
    ``start_frame`` to ``frames`` (silence where a layer has ended or not begun)."""
    feeds = [_Feed(layer, sources, rate, channels, start_frame, block_seconds) for layer in layers]
    size = max(1, round(block_seconds * rate))
    position = start_frame
    try:
        while position < frames:
            n = min(size, frames - position)
            mix = feeds[0].take(n)
            for feed in feeds[1:]:
                mix += feed.take(n)
            yield soft_limit(mix)
            position += n
    finally:
        for feed in feeds:
            feed.close()
