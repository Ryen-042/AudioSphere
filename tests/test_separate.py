"""Stem separator tests with the real MDX-Net model (the small one) on a short
synthetic mix: a tone plus noise, in stereo."""

import shutil
from pathlib import Path

import numpy as np
import pytest
import soundfile

from audiosphere.engine import benchmark, custom
from audiosphere.engine.jobs import Job, JobCancelled
from audiosphere.engine.separate import (MODELS_DIR, SAMPLE_RATE, SeparationError, StemSeparator,
                                         split_stems)

MODEL = "Kim_Vocal_2.onnx"


@pytest.mark.parametrize("names", [
    # both names contain "vocal" through the model's own name, in either order
    ["a_(Instrumental)_Kim_Vocal_2.wav", "a_(Vocals)_Kim_Vocal_2.wav"],
    ["a_(Vocals)_Kim_Vocal_2.wav", "a_(Instrumental)_Kim_Vocal_2.wav"],
    ["a_(other)_vocals_mel_band_roformer.wav", "a_(vocals)_vocals_mel_band_roformer.wav"],
    ["a_(vocals)_vocals_mel_band_roformer.wav", "a_(other)_vocals_mel_band_roformer.wav"],
])
def test_vocals_and_music_are_told_apart_by_the_stem_tag(names):
    vocals, music = split_stems([Path(n) for n in names])
    assert vocals.name.lower().count("(vocals)") == 1
    assert vocals != music


def test_unexpected_outputs_are_rejected():
    with pytest.raises(SeparationError):
        split_stems([Path("a_(other)_m.wav"), Path("a_(drums)_m.wav")])


@pytest.fixture(scope="module")
def separator():
    if not (MODELS_DIR / MODEL).is_file():
        pytest.skip("model file not present")
    separator = StemSeparator()
    yield separator
    separator.close()


@pytest.fixture
def mix(make_source):
    t = np.arange(3 * SAMPLE_RATE) / SAMPLE_RATE
    rng = np.random.default_rng(1)
    tone = 0.3 * np.sin(2 * np.pi * 220 * t) + 0.05 * rng.standard_normal(len(t))
    return make_source(np.stack([tone, tone * 0.8], axis=1).astype(np.float32),
                       rate=SAMPLE_RATE)


@pytest.mark.slow
def test_writes_two_stereo_files_of_the_range_length(separator, mix, tmp_path):
    job = Job("j1", "isolate")
    seen = []
    original = job.report
    job.report = lambda p, s=None: (seen.append(p), original(p, s))[1]
    vocals, music = str(tmp_path / "v.wav"), str(tmp_path / "m.wav")
    separator.run(MODEL, mix, vocals, music, job, 0.5, 2.5)
    for path in (vocals, music):
        info = soundfile.info(path)
        assert info.channels == 2
        assert info.samplerate == SAMPLE_RATE
        assert info.frames == 2 * SAMPLE_RATE
    assert seen == sorted(seen), "progress never goes backwards"
    assert 0 < max(seen) < 1


@pytest.mark.slow
def test_a_cancelled_job_stops_and_leaves_no_files(separator, mix, tmp_path):
    job = Job("j2", "isolate")
    original = job.report

    def report(progress, stage=None):
        if stage == "Separating":  # cancelled while the model is working
            job.cancel_event.set()
        original(progress, stage)

    job.report = report
    vocals, music = tmp_path / "v.wav", tmp_path / "m.wav"
    with pytest.raises(JobCancelled):
        separator.run(MODEL, mix, str(vocals), str(music), job)
    assert not vocals.exists() and not music.exists()


@pytest.mark.slow
def test_a_missing_model_is_reported(mix, tmp_path):
    separator = StemSeparator(models_dir=tmp_path)
    with pytest.raises(RuntimeError, match="missing"):
        separator.run(MODEL, mix, str(tmp_path / "v.wav"), str(tmp_path / "m.wav"), Job("j3", "isolate"))


def _folder_with(tmp_path, *copies):
    """A models folder holding the UVR settings lists, plus the given files
    ({name in the folder: file in the real models folder})."""
    folder = tmp_path / "models"
    folder.mkdir()
    for name in ("mdx_model_data.json", "vr_model_data.json", "download_checks.json"):
        if not (MODELS_DIR / name).is_file():
            pytest.skip("settings lists not present")
        shutil.copy(MODELS_DIR / name, folder / name)
    for name, real in copies:
        shutil.copy(MODELS_DIR / real, folder / name)
    return folder


def test_a_model_the_uvr_list_does_not_know_is_refused_with_a_reason(tmp_path):
    folder = _folder_with(tmp_path)
    (folder / "mystery.onnx").write_bytes(b"not a real model")
    separator = StemSeparator(folder)
    with pytest.raises(SeparationError, match="no settings for"):
        separator.load("mystery.onnx")
    (folder / "lonely.ckpt").write_bytes(b"x")
    with pytest.raises(SeparationError, match="lonely.yaml"):
        separator.load("lonely.ckpt")
    separator.close()


@pytest.mark.slow
def test_a_renamed_model_loads_and_its_benchmark_measures_it(tmp_path, make_source):
    if not (MODELS_DIR / MODEL).is_file():
        pytest.skip("model file not present")
    folder = _folder_with(tmp_path, ("my renamed model.onnx", MODEL))
    t = np.arange(7 * SAMPLE_RATE) / SAMPLE_RATE
    rng = np.random.default_rng(2)
    tone = 0.3 * np.sin(2 * np.pi * 220 * t) + 0.05 * rng.standard_normal(len(t))
    source = make_source(np.stack([tone, tone * 0.8], axis=1), rate=SAMPLE_RATE)
    separator = StemSeparator(folder)
    try:
        facts = benchmark.measure(separator, folder, "my renamed model.onnx", source,
                                  Job("j3", "benchmark"), "cpu", clip_seconds=6)
    finally:
        separator.close()
    assert facts["clipSeconds"] == 6.0 and 60 < facts["sizeMb"] < 70
    assert facts["cpuSecondsPerSecond"] > 0 and facts["reconstructionDb"] < -20
    assert 0 <= facts["vocalsShare"] <= 1
    described = benchmark.describe("my renamed model.onnx", facts)
    assert custom.clean_description(described) == described
