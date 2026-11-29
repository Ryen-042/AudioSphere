"""Voice isolation: wraps ``inworld-voice-isolation`` with progress and cancel.

The library renders long audio in overlapping fixed windows, one
``model.forward`` per window and no progress hook. A forward hook on the model
gives per-window progress and a cancellation point (a cancelled job raises
from ``Job.report``), without forking the library.
"""

from __future__ import annotations

import os
import threading

import numpy as np
import soundfile

from audiosphere.engine import scan_numba
from audiosphere.engine.jobs import Job
from audiosphere.engine.media import Source, decode_mono
from audiosphere.paths import resource_dir

SAMPLE_RATE = 48_000  # the model's rate; output files are written at it
_BUNDLED_WEIGHTS = resource_dir() / "models" / "denoiser.safetensors"
# The weights shipped with the app (no network needed), else the Hub name,
# which downloads them on first use.
DEFAULT_MODEL = os.environ.get(
    "AUDIOSPHERE_MODEL",
    str(_BUNDLED_WEIGHTS) if _BUNDLED_WEIGHTS.is_file() else "inworld/voice-isolator")
_MODEL_SHARE = 0.95  # progress spent in the model; the rest is writing files


def chunk_count(samples: int, chunk: int, overlap: int) -> int:
    """Windows the library's offline render uses for ``samples`` of audio.

    Mirrors ``VoiceIsolatorModel.enhance``: one pass if the clip fits a
    window, otherwise windows every ``chunk - overlap`` samples plus a final
    one that ends at the clip's end.
    """
    if samples <= chunk:
        return 1
    return len(range(0, samples - chunk, chunk - overlap)) + 1


def hardware() -> dict[str, str]:
    """The device inference will use, without loading the model."""
    import torch  # pylint: disable=import-outside-toplevel

    if torch.cuda.is_available():
        return {"device": "cuda", "name": torch.cuda.get_device_name(0)}
    return {"device": "cpu", "name": "CPU"}


class Isolator:
    """Lazily loaded voice isolator; runs one isolation at a time."""

    def __init__(self, model_id: str = DEFAULT_MODEL):
        self._model_id = model_id
        self._model = None
        self._lock = threading.Lock()

    def _load(self):
        if self._model is None:
            from inworld import voice_isolation  # pylint: disable=import-outside-toplevel

            model = voice_isolation.VoiceIsolator(self._model_id)
            if model.device.type == "cpu":
                scan_numba.install()
            self._model = model
        return self._model

    def run(self, source: Source, voice_path: str, background_path: str,
            job: Job, start: float = 0.0,
            end: float | None = None) -> dict[str, str]:
        """Writes the isolated voice and the removed background as WAV files.
        Only the ``start``..``end`` seconds of the source are processed."""
        from inworld.voice_isolation.model import window_samples  # pylint: disable=import-outside-toplevel

        with self._lock:
            job.report(0.0, "Loading model")
            model = self._load()
            job.report(0.0, "Reading audio")
            audio = decode_mono(source.path, SAMPLE_RATE, source.info.channels,
                                start, end)

            config = model.model.config
            chunk, overlap = window_samples(*model.model.default_window(),
                                            config.sample_rate,
                                            config.hop_length)
            total = chunk_count(len(audio), chunk, overlap)
            done = 0

            def before(_module, _args):
                job.report(done / total * _MODEL_SHARE, "Isolating")

            def after(_module, _args, _output):
                nonlocal done
                done += 1
                job.report(done / total * _MODEL_SHARE, "Isolating")

            handles = [
                model.model.register_forward_pre_hook(before),
                model.model.register_forward_hook(after),
            ]
            try:
                voice = np.asarray(model.isolate(audio, SAMPLE_RATE),
                                   dtype=np.float32)
            finally:
                for handle in handles:
                    handle.remove()

            job.report(_MODEL_SHARE, "Saving")
            _write_wav(voice_path, voice)
            _write_wav(background_path, audio - voice)
        return {"voice": voice_path, "background": background_path}


def _write_wav(path: str, data: np.ndarray) -> None:
    """Writes float32 mono WAV atomically (no half-written file on failure)."""
    temporary = path + ".part.wav"
    try:
        soundfile.write(temporary, data, SAMPLE_RATE, subtype="FLOAT")
        os.replace(temporary, path)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)
