"""Tests a stem-separation model on a piece of the person's own audio.

What it measures is what the app can know for certain: whether the model works
here, how fast it is, how big it is, and whether its two parts add back up to
the original. From that it writes a description of the model; for opinions
about quality it can instead produce a prompt to paste into any AI chat, whose
reply is pasted back (``parse_ai_reply``).
"""

from __future__ import annotations

import json
import tempfile
import time
from datetime import date
from pathlib import Path

import numpy as np
import soundfile

from audiosphere.engine import custom, methods
from audiosphere.engine.jobs import Job
from audiosphere.engine.media import Source, decode_stereo
from audiosphere.engine.separate import SAMPLE_RATE, SeparationError, StemSeparator

CLIP_SECONDS = 20.0  # long enough for a steady speed, short enough to wait for
MIN_SECONDS = 5.0
_SILENT = 1e-4  # a peak below this is silence


def _energy(data: np.ndarray) -> float:
    return float(np.sum(np.square(data, dtype=np.float64)))


def measure(separator: StemSeparator, models_dir: Path, model_file: str,
            source: Source, job: Job, device: str, clip_seconds: float = CLIP_SECONDS) -> dict:
    """Runs the model on a stretch from the middle of ``source`` and returns the
    facts. Raises ``SeparationError`` if it cannot be used."""
    duration = source.info.duration
    if duration < MIN_SECONDS:
        raise SeparationError(f"Pick a file at least {MIN_SECONDS:.0f} seconds long to test with.")
    length = min(clip_seconds, duration)
    start = max(0.0, min(duration * 0.4, duration - length))
    mix = decode_stereo(source.path, SAMPLE_RATE, start, start + length)
    if float(np.max(np.abs(mix), initial=0.0)) < _SILENT:
        raise SeparationError("That part of the file is silent. Test with a song.")

    began = time.perf_counter()
    separator.load(model_file)
    load_seconds = time.perf_counter() - began
    with tempfile.TemporaryDirectory(prefix="audiosphere-benchmark-") as folder:
        vocals_path, music_path = str(Path(folder) / "v.wav"), str(Path(folder) / "m.wav")
        began = time.perf_counter()
        separator.run(model_file, source, vocals_path, music_path, job, start, start + length)
        run_seconds = time.perf_counter() - began
        vocals, _ = soundfile.read(vocals_path, dtype="float32", always_2d=True)
        music, _ = soundfile.read(music_path, dtype="float32", always_2d=True)
    for part, data in (("vocals", vocals), ("music", music)):
        if float(np.max(np.abs(data), initial=0.0)) < _SILENT:
            raise SeparationError(f"The model returned silence for the {part}.")

    frames = min(len(mix), len(vocals), len(music))
    error = mix[:frames] - (vocals[:frames] + music[:frames])
    reconstruction_db = 10 * np.log10((_energy(error) + 1e-20) / (_energy(mix[:frames]) + 1e-20))
    vocals_energy, music_energy = _energy(vocals), _energy(music)
    seconds_per_second = run_seconds / (frames / SAMPLE_RATE)
    return {
        "device": device,
        "clipSeconds": round(frames / SAMPLE_RATE, 1),
        "loadSeconds": round(load_seconds, 1),
        "secondsPerSecond": round(seconds_per_second, 2),
        # the app's speed estimates are CPU ones
        "cpuSecondsPerSecond": round(seconds_per_second, 2) if device == "cpu" else None,
        "sizeMb": round((models_dir / model_file).stat().st_size / 1e6),
        "reconstructionDb": round(float(reconstruction_db), 1),
        "vocalsShare": round(vocals_energy / (vocals_energy + music_energy + 1e-20), 2),
        "testedOn": date.today().isoformat(),
    }


def describe(model_file: str, facts: dict) -> dict:
    """A description written from the facts alone: nothing about quality."""
    stem = Path(model_file).stem
    pros: list[str] = []
    cons: list[str] = []
    speed = facts.get("cpuSecondsPerSecond")
    fast = methods.METHODS[methods.SEPARATE_FAST].cpu_seconds_per_second
    best = methods.METHODS[methods.SEPARATE_BEST].cpu_seconds_per_second
    assert fast is not None and best is not None
    if speed is None:
        pros.append(f"Ran at {facts['secondsPerSecond']} s per second of audio on a GPU "
                    "(not measured on a CPU)")
    elif speed < fast:
        pros.append(f"Faster than both built-in separators ({speed} s per second of audio)")
    elif speed < best:
        pros.append(f"Faster than best quality ({speed} vs {best} s per second of audio)")
    else:
        cons.append(f"Slower than the built-in separators ({speed} s per second of audio)")
    size = facts["sizeMb"]
    if size < 100:
        pros.append(f"Small model file ({size} MB)")
    elif size > 500:
        cons.append(f"Large model file ({size} MB)")
    error = facts["reconstructionDb"]
    if error <= -30:
        pros.append(f"Vocals and music add back up to the original (error {error:.0f} dB)")
    elif error > -20:
        cons.append(f"Vocals and music do not add back up to the original (error {error:.0f} dB)")
    share = facts["vocalsShare"]
    if share < 0.05 or share > 0.95:
        cons.append("Almost all the sound went to one part, so it may not have "
                    "separated the test clip")
    if not pros:
        pros.append("Works in this app: it returned vocals and music")
    cons.append("Separation quality is not rated by the app: listen to the result first")
    return {
        "name": f"Custom – {stem[:38]}",
        "summary": f"A model you added ({model_file[:80]}): splits a song into vocals and music.",
        "does": ("A stem-separation model you added. Gives the vocals and the music as two "
                 "stereo files. This description comes from a test run, not from knowledge "
                 "of the model."),
        "pros": pros,
        "cons": cons,
    }


def ai_prompt(model_file: str, facts: dict) -> str:
    """Text to paste into an AI chat so it can write a better description."""
    where = "a CPU" if facts["device"] == "cpu" else "a GPU"
    builtin = "; ".join(
        f"{m.name}: {m.cpu_seconds_per_second}"
        for m in methods.METHODS.values() if m.model_file)
    return f"""I added a vocal/music separation model to an offline audio app. The app shows a short description of each model when a person picks one. Please write the description of this model.

Model file: {model_file}

What the app measured on a {facts['clipSeconds']} second song clip, on {where}:
- Speed: {facts['secondsPerSecond']} seconds of processing per second of audio (for comparison, the built-in options: {builtin})
- Model file size: {facts['sizeMb']} MB
- Output: vocals and music as two stereo 44.1 kHz files
- The vocals plus the music differ from the original by {facts['reconstructionDb']} dB (more negative is closer)
- Share of the sound energy in the vocals: {round(facts['vocalsShare'] * 100)}%

Rules:
- Use what you actually know about this model from its file name (what it was trained for, who made it, what it is good or bad at). If you do not recognise it, say nothing about audio quality and base the pros and cons only on the measurements above.
- Do not invent scores, licences or training data.
- Write for someone who is not an expert: short, plain sentences.

Reply with only this JSON and nothing else:
{{
  "name": "short name, at most {custom.LIMITS['name']} characters",
  "summary": "one sentence, at most {custom.LIMITS['summary']} characters",
  "does": "what it does and what it is made for, at most {custom.LIMITS['does']} characters",
  "pros": ["1 to {custom.LIST_LIMIT} short sentences"],
  "cons": ["1 to {custom.LIST_LIMIT} short sentences"]
}}
"""


def parse_ai_reply(text: str) -> dict:
    """The description in an AI chat's reply (it may have text or a code fence
    around it). Raises ``ValueError`` saying what is wrong."""
    first, last = text.find("{"), text.rfind("}")
    if first < 0 or last < first:
        raise ValueError("There is no JSON in that text. Paste the AI's whole reply.")
    try:
        data = json.loads(text[first:last + 1])
    except ValueError:
        raise ValueError("That text is not valid JSON. Ask the AI to reply with only the JSON.") from None
    return custom.clean_description(data)
