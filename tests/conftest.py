import numpy as np
import pytest
import soundfile

from audiosphere.engine import media
from audiosphere.engine.media import Source


@pytest.fixture(autouse=True)
def isolated_data_folder(tmp_path_factory, monkeypatch):
    """No test may touch the real per-user folder (settings, history, isolated files)."""
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path_factory.mktemp("appdata")))


@pytest.fixture
def make_source(tmp_path):
    """Writes a float WAV and returns a registered-style Source."""
    counter = iter(range(1, 1000))

    def make(data, rate=48000, name=None) -> Source:
        data = np.asarray(data, dtype=np.float32)
        path = str(tmp_path / (name or f"src{next(counter)}.wav"))
        soundfile.write(path, data, rate, subtype="FLOAT")
        return Source(f"s{next(counter)}", path, media.probe(path))

    return make


def ramp(seconds, rate=48000):
    """Every sample value is unique, so any misplaced sample is detectable."""
    n = int(seconds * rate)
    return np.linspace(-0.9, 0.9, n, dtype=np.float32)
