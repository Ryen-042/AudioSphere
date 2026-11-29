"""Vocal/music separation with the models in ``models/separation``.

Wraps the ``audio-separator`` package (MelBand RoFormer and MDX-Net models).
Like the voice isolator it reports progress and can be cancelled: the package
walks the audio in chunks through ``tqdm``, which is swapped for a generator
that reports each chunk to the job (a cancelled job raises from ``report``).
"""

from __future__ import annotations

import logging
import os
import re
import shutil
import tempfile
import threading
from collections.abc import Iterable, Iterator
from pathlib import Path

import soundfile

from audiosphere.engine.jobs import Job
from audiosphere.engine.media import Source, decode_stereo
from audiosphere.paths import resource_dir

SAMPLE_RATE = 44_100  # what these models were trained at
MODELS_DIR = Path(os.environ.get("AUDIOSPHERE_SEPARATION_MODELS",
                                 resource_dir() / "models" / "separation"))
_MODEL_SHARE = 0.95  # progress spent in the model; the rest is writing files
# MDX-Net models walk the audio twice (the second pass matches the mix); the
# RoFormer walks it once. Needed only to keep the progress bar moving forward.
_PASSES = {".onnx": 2}


class SeparationError(RuntimeError):
    """The model ran but did not produce the two files."""


class StemSeparator:
    """Lazily loads one model at a time and runs one separation at a time."""

    def __init__(self, models_dir: Path = MODELS_DIR):
        self._models_dir = models_dir
        self._work: Path | None = None  # created when the first model loads
        self._loaded: tuple[str, object] | None = None
        self._lock = threading.Lock()

    def close(self) -> None:
        if self._work is not None:
            shutil.rmtree(self._work, ignore_errors=True)

    def load(self, model_file: str):
        """Loads the model (a no-op when it is already the loaded one)."""
        with self._lock:
            return self._load(model_file)

    def _load(self, model_file: str):
        if self._loaded is not None and self._loaded[0] == model_file:
            return self._loaded[1]
        if not (self._models_dir / model_file).is_file():
            raise SeparationError(
                f"The model file {model_file} is missing from {self._models_dir}.")
        _prepare_gpu()
        from audio_separator.separator import Separator  # pylint: disable=import-outside-toplevel

        self._loaded = None  # free the old model before loading the next
        if self._work is None:
            self._work = Path(tempfile.mkdtemp(prefix="audiosphere-separate-"))
        separator = Separator(
            log_level=logging.WARNING,
            model_file_dir=str(self._models_dir),
            output_dir=str(self._work),
            output_format="WAV",
            # Keep the original level: only ever turn down a clipping peak.
            normalization_threshold=1.0,
            amplification_threshold=0.0,
        )
        # The package looks a model up in its online list of known models. Ours
        # are plain files in the models folder (ours and the ones people add), so
        # say what each is from its extension instead. That also keeps loading
        # fully offline.
        separator.download_model_files = self._describe_file  # type: ignore[method-assign]
        try:
            separator.load_model(model_file)
        except SeparationError:
            raise
        except Exception as exc:  # pylint: disable=broad-exception-caught
            if "Unsupported Model File" in str(exc):
                raise SeparationError(
                    f"{model_file} is an MDX-Net model the app has no settings for "
                    "(only models in the UVR list work).") from exc
            raise SeparationError(f"{model_file} could not be loaded: {exc}") from exc
        self._loaded = (model_file, separator)
        return separator

    def _describe_file(self, model_file: str):
        """What the package's ``download_model_files`` returns, worked out from the
        file: (name, architecture, friendly name, path, config file or None)."""
        path = self._models_dir / model_file
        if path.suffix.lower() == ".onnx":  # MDX-Net: settings come from its hash
            return model_file, "MDX", path.stem, str(path), None
        config = path.with_suffix(".yaml")
        if path.suffix.lower() == ".ckpt" and config.is_file():  # RoFormer and kin
            return model_file, "MDXC", path.stem, str(path), str(config)
        raise SeparationError(
            f"{model_file} needs a {config.name} file next to it." if path.suffix.lower()
            == ".ckpt" else f"{model_file} is not an .onnx or .ckpt model.")

    def run(self, model_file: str, source: Source, wanted_path: str,
            removed_path: str, job: Job, start: float = 0.0,
            end: float | None = None) -> dict[str, str]:
        """Writes the vocals to ``wanted_path`` and the music to
        ``removed_path`` (stereo WAV). Only ``start``..``end`` is processed."""
        with self._lock:
            job.report(0.0, "Loading model")
            separator = self._load(model_file)
            job.report(0.0, "Reading audio")
            audio = decode_stereo(source.path, SAMPLE_RATE, start, end)
            if len(audio) == 0:
                raise SeparationError("There is no audio in that range.")
            assert self._work is not None  # set by _load
            input_path = self._work / "input.wav"
            soundfile.write(input_path, audio, SAMPLE_RATE, subtype="FLOAT")
            produced: list[Path] = []
            try:
                with _reporting_progress(job, _PASSES.get(Path(model_file).suffix, 1)):
                    names = separator.separate(str(input_path))  # type: ignore[attr-defined]
                produced = [self._work / name for name in names]
                job.report(_MODEL_SHARE, "Saving")
                vocals, music = split_stems(produced)
                _move(vocals, wanted_path)
                _move(music, removed_path)
            finally:
                input_path.unlink(missing_ok=True)
                for path in produced:
                    path.unlink(missing_ok=True)
        return {"voice": wanted_path, "background": removed_path}


def _prepare_gpu() -> None:
    """On the CUDA build, lets ONNX Runtime find the CUDA libraries that PyTorch
    carries. If that fails the MDX-Net model simply runs on the CPU."""
    import torch  # pylint: disable=import-outside-toplevel

    if not torch.cuda.is_available():
        return
    try:
        import onnxruntime  # pylint: disable=import-outside-toplevel

        onnxruntime.preload_dlls()
    except Exception:  # pylint: disable=broad-exception-caught
        pass


# The package names its files "<input>_(<stem>)_<model>.wav". The model's own
# name can contain "vocal" too, so only the part in parentheses says what a file is.
_STEM_TAG = re.compile(r"_\(([^)]+)\)_")


def split_stems(files: list[Path]) -> tuple[Path, Path]:
    """The (vocals, music) files out of what the package wrote."""
    vocals = [p for p in files
              if (m := _STEM_TAG.search(p.name)) and m.group(1).lower() == "vocals"]
    music = [p for p in files if p not in vocals]
    if len(vocals) != 1 or len(music) != 1:
        returned = ", ".join(m.group(1) for p in files if (m := _STEM_TAG.search(p.name)))
        raise SeparationError(
            "The model did not return vocals and music"
            + (f" (it returned: {returned})." if returned else "."))
    return vocals[0], music[0]


def _move(source: Path, target: str) -> None:
    temporary = target + ".part.wav"
    try:
        shutil.move(str(source), temporary)
        os.replace(temporary, target)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


class _reporting_progress:  # pylint: disable=invalid-name
    """While active, the package's per-chunk loops report to ``job``."""

    _modules = ("mdx_separator", "mdxc_separator")

    def __init__(self, job: Job, passes: int):
        self._job = job
        self._passes = passes
        self._saved: list[tuple[object, object]] = []

    def __enter__(self):
        import importlib  # pylint: disable=import-outside-toplevel

        loops = 0

        def progress(iterable: Iterable, *_args, **_kwargs) -> Iterator:
            nonlocal loops
            items = list(iterable)
            loop = min(loops, self._passes - 1)
            loops += 1
            for index, item in enumerate(items):
                done = (loop + index / len(items)) / self._passes
                self._job.report(done * _MODEL_SHARE, "Separating")
                yield item

        for name in self._modules:
            module = importlib.import_module(
                f"audio_separator.separator.architectures.{name}")
            self._saved.append((module, module.tqdm))
            module.tqdm = progress
        return self

    def __exit__(self, *_exc):
        for module, original in self._saved:
            module.tqdm = original
