"""Isolator wrapper tests. They load the real model (weights are cached after
first use) but stub its forward pass where the test is about bookkeeping."""

import os
from pathlib import Path

import numpy as np
import pytest
import soundfile
import torch
from inworld.voice_isolation.model import window_samples

from audiosphere.engine.isolate import SAMPLE_RATE, Isolator, chunk_count
from audiosphere.engine.jobs import Job, JobCancelled
from conftest import ramp

pytestmark = pytest.mark.slow
SAMPLE = Path(__file__).resolve().parent.parent / "spike" / "sample_14.wav"


@pytest.fixture(scope="module")
def isolator():
    isolator = Isolator()
    isolator._load()
    return isolator


@pytest.fixture
def identity_forward(isolator, monkeypatch):
    """Replaces the network's forward with a pass-through that counts calls."""
    calls = []

    def forward(self, audio):
        calls.append(audio.shape[-1])
        return audio

    monkeypatch.setattr(type(isolator._model.model), "forward", forward)
    return calls


@pytest.mark.parametrize("seconds", [1.0, 7.9, 8.0, 8.001, 10.77, 14.0, 30.5])
def test_chunk_count_matches_the_library(isolator, identity_forward, seconds,
                                         make_source):
    model = isolator._model
    config = model.model.config
    chunk, overlap = window_samples(*model.model.default_window(),
                                    config.sample_rate, config.hop_length)
    samples = int(seconds * SAMPLE_RATE)
    model.isolate(np.zeros(samples, dtype=np.float32), SAMPLE_RATE)
    assert len(identity_forward) == chunk_count(samples, chunk, overlap)


def test_run_reports_progress_and_writes_files(isolator, identity_forward,
                                               make_source, tmp_path):
    source = make_source(ramp(20.0))
    job = Job("j1", "isolate")
    seen = []
    original = job.report
    job.report = lambda p, s=None: (seen.append(p), original(p, s))[1]
    voice, background = str(tmp_path / "v.wav"), str(tmp_path / "b.wav")
    isolator.run(source, voice, background, job)

    assert seen == sorted(seen) and seen[-1] <= 0.95 + 1e-9
    assert any(0.2 < p < 0.9 for p in seen)  # moves through the middle
    v, rate = soundfile.read(voice, dtype="float32")
    b, _ = soundfile.read(background, dtype="float32")
    assert rate == SAMPLE_RATE and v.ndim == 1
    assert len(v) == len(b) == pytest.approx(20 * SAMPLE_RATE, abs=2)
    # identity "model": voice is the input, background is exactly nothing
    assert np.abs(b).max() < 1e-6 and np.abs(v).max() > 0.8


def test_cancel_stops_between_windows_and_writes_nothing(
        isolator, identity_forward, make_source, tmp_path):
    source = make_source(ramp(30.0))
    job = Job("j1", "isolate")
    original = job.report

    def report(progress, stage=None):
        if len(identity_forward) >= 1:
            job.cancel_event.set()
        original(progress, stage)

    job.report = report
    with pytest.raises(JobCancelled):
        isolator.run(source, str(tmp_path / "v.wav"), str(tmp_path / "b.wav"),
                     job)
    assert len(identity_forward) < chunk_count(30 * SAMPLE_RATE, 8 * SAMPLE_RATE,
                                               2 * SAMPLE_RATE)
    assert not [f for f in os.listdir(tmp_path) if f.endswith(".wav")
                and f != os.path.basename(source.path)]


def test_hooks_are_removed_after_a_run(isolator, identity_forward, make_source,
                                       tmp_path):
    source = make_source(ramp(2.0))
    isolator.run(source, str(tmp_path / "v.wav"), str(tmp_path / "b.wav"),
                 Job("j1", "isolate"))
    assert not isolator._model.model._forward_hooks
    assert not isolator._model.model._forward_pre_hooks


@pytest.mark.skipif(not SAMPLE.exists(), reason="spike sample not present")
def test_real_model_separates_voice_from_noise(isolator, tmp_path):
    """One real inference (3 s): outputs are consistent and not the input."""
    from audiosphere.engine.media import Source, probe

    clip = tmp_path / "clip.wav"
    data, rate = soundfile.read(SAMPLE, dtype="float32", frames=3 * 48000)
    soundfile.write(clip, data, rate, subtype="FLOAT")
    source = Source("s1", str(clip), probe(str(clip)))
    voice, background = str(tmp_path / "v.wav"), str(tmp_path / "b.wav")
    isolator.run(source, voice, background, Job("j1", "isolate"))
    v, _ = soundfile.read(voice, dtype="float32")
    b, _ = soundfile.read(background, dtype="float32")
    assert len(v) == len(data) == len(b)
    assert np.allclose(v + b, data, atol=1e-5)  # exact reconstruction
    assert not np.allclose(v, data, atol=1e-3)  # the model changed something
    assert np.isfinite(v).all()
    assert np.abs(b).mean() > 0  # something was removed


def test_run_processes_only_the_requested_range(isolator, identity_forward,
                                                make_source, tmp_path):
    source = make_source(ramp(4.0))
    voice, background = str(tmp_path / "v.wav"), str(tmp_path / "b.wav")
    isolator.run(source, voice, background, Job("j1", "isolate"), 1.0, 2.5)
    v, rate = soundfile.read(voice, dtype="float32")
    assert len(v) == pytest.approx(1.5 * SAMPLE_RATE, abs=2)
    whole, _ = soundfile.read(source.path, dtype="float32")
    # identity model: the voice is exactly the requested stretch of the input
    want = whole[round(1.0 * rate):round(2.5 * rate)]
    n = min(len(v), len(want))
    assert np.abs(v[200:n - 200] - want[200:n - 200]).max() < 1e-3
