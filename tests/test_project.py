import pytest

from audiosphere.engine.project import parse_clips
from conftest import ramp


@pytest.fixture
def sources(make_source):
    source = make_source(ramp(2.0))
    return {source.id: source}, source.id


def clip(source_id, **kw):
    return {"source": source_id, "start": 0.0, "end": 1.0, "gainDb": 0.0, **kw}


def test_valid_clips_parse(sources):
    registry, sid = sources
    parsed = parse_clips([clip(sid), clip(sid, start=1.0, end=2.0, gainDb=-6)],
                         registry)
    assert [c.gain_db for c in parsed] == [0.0, -6.0]
    assert parsed[1].duration == pytest.approx(1.0)


def test_end_is_clamped_to_source_duration_within_tolerance(sources):
    registry, sid = sources
    parsed = parse_clips([clip(sid, start=1.0, end=2.001)], registry)
    assert parsed[0].end == pytest.approx(2.0, abs=1e-3)


@pytest.mark.parametrize("bad", [
    {"start": -0.1},
    {"end": 2.5},
    {"start": 1.0, "end": 1.0},
    {"start": 0.5, "end": 0.5005},
    {"gainDb": 25},
    {"gainDb": -61},
    {"wet": 1.01},
    {"wet": -0.1},
    {"wet": "1"},
    {"wet": float("nan")},
    {"start": float("nan")},
    {"end": float("inf")},
    {"start": "0"},
    {"start": True},
    {"source": "s999"},
    {"source": None},
])
def test_invalid_clips_are_rejected(sources, bad):
    registry, sid = sources
    with pytest.raises(ValueError):
        parse_clips([clip(sid, **bad)], registry)


@pytest.mark.parametrize("raw", [None, [], {}, "x", [1], [None]])
def test_malformed_lists_are_rejected(sources, raw):
    registry, _ = sources
    with pytest.raises(ValueError):
        parse_clips(raw, registry)
