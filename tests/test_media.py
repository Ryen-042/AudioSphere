import numpy as np
import pytest

from audiosphere.engine import media
from conftest import ramp


def test_probe_reports_format(make_source):
    source = make_source(np.zeros((24000, 2)), rate=24000)
    assert source.info.sample_rate == 24000
    assert source.info.channels == 2
    assert source.info.duration == pytest.approx(1.0, abs=1e-3)


def test_probe_rejects_non_audio(tmp_path):
    path = tmp_path / "notes.txt"
    path.write_text("not audio")
    with pytest.raises(media.MediaError):
        media.probe(str(path))


def test_probe_rejects_missing_file(tmp_path):
    with pytest.raises(media.MediaError):
        media.probe(str(tmp_path / "nope.wav"))


def test_decode_mono_averages_channels(make_source):
    stereo = np.stack((np.full(4800, 0.5), np.full(4800, -0.1)), axis=1)
    source = make_source(stereo, rate=48000)
    mono = media.decode_mono(source.path, 48000, source.info.channels)
    assert len(mono) == 4800
    assert np.allclose(mono, 0.2, atol=1e-4)  # (0.5 + -0.1) / 2, not * 0.707


def test_peaks_follow_the_signal(make_source):
    # 1 s silence then 1 s of +/-0.5 square wave
    square = np.where(np.arange(48000) % 2 == 0, 0.5, -0.5)
    source = make_source(np.concatenate((np.zeros(48000), square)))
    flat = media.peaks(source.path, 1)
    pairs = np.array(flat).reshape(-1, 2)
    assert len(pairs) == pytest.approx(200, abs=2)  # 100 buckets per second
    assert np.abs(pairs[:90]).max() < 0.01  # silent half
    # a fast square wave averages out after the 8 kHz decode but never
    # exceeds the original range
    assert np.abs(pairs[110:]).max() <= 0.51
    assert (pairs[:, 0] <= pairs[:, 1]).all()


def test_peaks_handle_a_long_ramp_in_blocks(make_source):
    source = make_source(ramp(30))
    pairs = np.array(media.peaks(source.path, 1)).reshape(-1, 2)
    assert len(pairs) == pytest.approx(3000, abs=2)
    assert pairs[0, 0] == pytest.approx(-0.9, abs=0.01)
    assert pairs[-1, 1] == pytest.approx(0.9, abs=0.01)
    assert (np.diff(pairs[:, 1]) >= -0.002).all()  # monotone ramp
