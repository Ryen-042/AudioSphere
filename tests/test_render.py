import json
import os
import subprocess

import numpy as np
import pytest
import soundfile

from audiosphere.engine import media
from audiosphere.engine.jobs import Job, JobCancelled
from audiosphere.engine.media import MediaError
from audiosphere.engine.project import Clip
from audiosphere.engine.render import (FORMATS, chapter_file, JOIN_FADE_SECONDS, Layer, iter_layers, render,
                                        soft_limit, tempo_args)
from conftest import ramp

RATE = 48000
FADE = int(JOIN_FADE_SECONDS * RATE) + 8  # samples to skip around a join
TOL = 2.5 / 32768  # 16-bit WAV quantization


def read(path):
    data, rate = soundfile.read(path, dtype="float32")
    return data, rate


def expect(source_data, start, end):
    return source_data[int(start * RATE):int(end * RATE)]


def assert_matches(actual, expected, skip_edges=()):
    """Equal within quantization, ignoring fade zones at the given indices."""
    n = min(len(actual), len(expected))
    assert abs(len(actual) - len(expected)) <= 2
    mask = np.ones(n, dtype=bool)
    for edge in skip_edges:
        mask[max(edge - FADE, 0):edge + FADE] = False
    assert np.abs(actual[:n][mask] - expected[:n][mask]).max() < TOL


def test_single_clip_is_a_sample_exact_cut(make_source, tmp_path):
    src = make_source(ramp(4.0))
    out = render([Clip(src.id, 1.0, 3.0)], {src.id: src}, str(tmp_path / "o.wav"),
                 "wav")
    data, rate = read(out)
    assert rate == RATE and data.ndim == 1
    assert_matches(data, expect(ramp(4.0), 1.0, 3.0))


def test_split_delete_reorder_insert(make_source, tmp_path):
    """The user's whole editing model, checked sample by sample."""
    a, b = ramp(4.0), ramp(2.0)[::-1].copy()
    sa, sb = make_source(a), make_source(b)
    sources = {sa.id: sa, sb.id: sb}
    # a[0:1] + b[0:2] (insert) + a[2:3] (middle part deleted, 1:2) + a[3:4]
    # then reorder: last part first
    clips = [
        Clip(sa.id, 3.0, 4.0),
        Clip(sa.id, 0.0, 1.0),
        Clip(sb.id, 0.0, 2.0),
        Clip(sa.id, 2.0, 3.0),
    ]
    out = render(clips, sources, str(tmp_path / "o.wav"), "wav")
    data, _ = read(out)
    expected = np.concatenate([
        expect(a, 3, 4), expect(a, 0, 1), b[:2 * RATE], expect(a, 2, 3)
    ])
    joins = [RATE, 2 * RATE, 4 * RATE]
    assert_matches(data, expected, skip_edges=joins)


def test_gain_scales_amplitude(make_source, tmp_path):
    tone = (0.5 * np.sin(2 * np.pi * 440 * np.arange(RATE) / RATE)).astype("f4")
    src = make_source(tone)
    out = render([Clip(src.id, 0.0, 1.0, gain_db=-6.0206)], {src.id: src},
                 str(tmp_path / "o.wav"), "wav")
    data, _ = read(out)
    assert np.abs(data).max() == pytest.approx(0.25, abs=0.002)


def test_joins_are_faded_but_project_edges_are_not(make_source, tmp_path):
    src = make_source(np.full(RATE * 2, 0.5, dtype=np.float32))
    # a real cut (a gap in the source between the pieces) is faded
    out = render([Clip(src.id, 0.0, 0.8), Clip(src.id, 1.0, 1.2)],
                 {src.id: src}, str(tmp_path / "o.wav"), "wav")
    data, _ = read(out)
    join = int(0.8 * RATE)
    assert data[0] == pytest.approx(0.5, abs=TOL)  # first sample untouched
    assert data[-1] == pytest.approx(0.5, abs=TOL)  # last sample untouched
    assert np.abs(data[join - 4:join + 4]).min() < 0.1  # dips at the join
    assert data[join - FADE * 2] == pytest.approx(0.5, abs=TOL)  # recovered


def test_a_plain_split_is_seamless_and_a_change_of_gain_is_not(make_source, tmp_path):
    src = make_source(np.full(RATE * 2, 0.5, dtype=np.float32))
    out = render([Clip(src.id, 0.0, 1.0), Clip(src.id, 1.0, 2.0)],
                 {src.id: src}, str(tmp_path / "o.wav"), "wav")
    data, _ = read(out)
    assert np.abs(data - 0.5).max() < TOL  # no dip anywhere
    out = render([Clip(src.id, 0.0, 1.0), Clip(src.id, 1.0, 2.0, gain_db=-6.0)],
                 {src.id: src}, str(tmp_path / "g.wav"), "wav")
    data, _ = read(out)
    assert np.abs(data[RATE - 4:RATE + 4]).min() < 0.1  # different gain: faded


def test_mixed_rates_and_channels_become_one_stream(make_source, tmp_path):
    mono = make_source(np.full(44100, 0.3), rate=44100)  # 1.0 s mono
    stereo = make_source(np.full((48000 * 2, 2), 0.2), rate=48000)  # 2.0 s
    out = render([Clip(mono.id, 0, 1.0), Clip(stereo.id, 0, 2.0)],
                 {mono.id: mono, stereo.id: stereo}, str(tmp_path / "o.wav"),
                 "wav")
    data, rate = read(out)
    assert rate == 48000 and data.shape[1] == 2
    assert len(data) == pytest.approx(3 * 48000, abs=4)
    # Levels survive the conversion: ffmpeg's own mono->stereo upmix would
    # have made the mono part 3 dB quieter (0.3 -> 0.21).
    mono_part, stereo_part = data[10000:40000], data[60000:140000]
    assert np.allclose(mono_part, 0.3, atol=0.003)
    assert np.allclose(stereo_part, 0.2, atol=0.003)


@pytest.mark.parametrize("fmt", sorted(FORMATS))
def test_every_format_renders_and_probes_back(make_source, tmp_path, fmt):
    src = make_source(ramp(3.0))
    out = render([Clip(src.id, 0.5, 2.5)], {src.id: src},
                 str(tmp_path / f"o.{fmt}"), fmt)
    assert media.probe(out).duration == pytest.approx(2.0, abs=0.15)


def test_unknown_format_is_rejected(make_source, tmp_path):
    src = make_source(ramp(1.0))
    with pytest.raises(ValueError):
        render([Clip(src.id, 0, 1)], {src.id: src}, str(tmp_path / "o.xyz"),
               "xyz")


def test_cancelled_export_leaves_no_files(make_source, tmp_path):
    src = make_source(ramp(5.0))
    job = Job("j1", "export")
    job.cancel_event.set()
    out = tmp_path / "o.wav"
    with pytest.raises(JobCancelled):
        render([Clip(src.id, 0, 5.0)], {src.id: src}, str(out), "wav", job)
    assert os.listdir(tmp_path) == [os.path.basename(src.path)]


def test_failed_export_leaves_no_files_and_keeps_existing_output(
        make_source, tmp_path):
    src = make_source(ramp(1.0))
    out = tmp_path / "o.wav"
    out.write_bytes(b"previous export")
    broken = media.Source(src.id, str(tmp_path / "gone.wav"), src.info)
    with pytest.raises(MediaError):
        render([Clip(src.id, 0, 1.0)], {src.id: broken}, str(out), "wav")
    assert out.read_bytes() == b"previous export"
    assert sorted(os.listdir(tmp_path)) == ["o.wav", os.path.basename(src.path)]


def test_progress_reaches_the_end(make_source, tmp_path):
    src = make_source(ramp(5.0))
    job = Job("j1", "export")
    render([Clip(src.id, 0, 5.0)], {src.id: src}, str(tmp_path / "o.wav"), "wav",
           job)
    assert job.snapshot()["progress"] > 0.9


def test_many_clips_use_a_script_not_the_command_line(make_source, tmp_path):
    src = make_source(ramp(10.0))
    clips = [Clip(src.id, i * 0.01, i * 0.01 + 0.2) for i in range(300)]
    out = render(clips, {src.id: src}, str(tmp_path / "o.wav"), "wav")
    data, _ = read(out)
    assert len(data) == pytest.approx(300 * 0.2 * RATE, abs=300 * 3)


def test_voice_mix_blends_voice_and_original(make_source, tmp_path):
    original = ramp(1.0)
    voice = original * 0.25  # stands in for an isolated voice
    o, v = make_source(original), make_source(voice)
    out = str(tmp_path / "mix.wav")
    render([Clip(v.id, 0.0, 1.0, wet=0.5, dry=o.id)], {o.id: o, v.id: v}, out, "wav")
    # 0.5 * 0.25x + 0.5 * 1x = 0.625x
    assert_matches(read(out)[0], original * 0.625)


def test_voice_mix_extremes_and_missing_original(make_source, tmp_path):
    original = ramp(0.5)
    o, v = make_source(original), make_source(original * 0.25)
    sources = {o.id: o, v.id: v}
    for clip, factor in ((Clip(v.id, 0, 0.5, wet=1.0, dry=o.id), 0.25),
                         (Clip(v.id, 0, 0.5, wet=0.0, dry=o.id), 1.0),
                         (Clip(v.id, 0, 0.5, wet=0.0), 0.25)):  # no original: unchanged
        out = str(tmp_path / f"x{factor}.wav")
        render([clip], sources, out, "wav")
        assert_matches(read(out)[0], original * factor)


def test_voice_mix_layout_follows_the_original(make_source):
    from audiosphere.engine.render import stream_layout
    stereo = make_source(np.zeros((4800, 2)), rate=44100)
    mono = make_source(np.zeros(4800))
    assert stream_layout([Clip(mono.id, 0, 0.1)], {mono.id: mono}) == (48000, 1)
    mixed = Clip(mono.id, 0, 0.1, wet=0.5, dry=stereo.id)
    assert stream_layout([mixed], {mono.id: mono, stereo.id: stereo}) == (48000, 2)


@pytest.fixture
def mp3(tmp_path):
    """A 3 s MP3 of a changing tone plus noise (so any misplaced sample shows),
    and its full decode as the reference."""
    import subprocess
    t = np.arange(RATE * 3) / RATE
    rng = np.random.default_rng(1)
    wave = (0.4 * np.sin(2 * np.pi * (200 + 120 * t) * t) +
            0.05 * rng.standard_normal(len(t))).astype(np.float32)
    wav = str(tmp_path / "t.wav")
    soundfile.write(wav, wave, RATE, subtype="FLOAT")
    path = str(tmp_path / "t.mp3")
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", wav, "-b:a", "96k", path], check=True)
    source = media.Source("s1", path, media.probe(path))
    full = media.decode_mono(path, RATE, 1)
    return source, full


def test_cutting_inside_an_mp3_matches_a_continuous_decode(mp3, tmp_path):
    # MP3 decoders produce garbage for the first frames after a seek; a cut must
    # not inherit that.
    source, full = mp3
    out = render([Clip("s1", 0.998, 1.996)], {"s1": source}, str(tmp_path / "o.wav"), "wav")
    data, _ = read(out)
    a, b = round(0.998 * RATE), round(1.996 * RATE)
    assert len(data) == b - a
    assert np.abs(data[10:-10] - full[a + 10:b - 10]).max() < 2e-4


def test_splitting_an_mp3_is_seamless(mp3, tmp_path):
    source, full = mp3
    out = render([Clip("s1", 0.0, 1.234), Clip("s1", 1.234, 2.5), Clip("s1", 2.5, 3.0)],
                 {"s1": source}, str(tmp_path / "o.wav"), "wav")
    data, _ = read(out)
    n = min(len(data), len(full))
    assert abs(len(data) - round(3.0 * RATE)) <= 1
    assert np.abs(data[:n] - full[:n]).max() < 2e-4  # joins included: no dip, no glitch


def test_isolation_input_cut_from_an_mp3_matches_a_continuous_decode(mp3):
    source, full = mp3
    part = media.decode_mono(source.path, RATE, 1, 1.3, 2.4)
    a, b = round(1.3 * RATE), round(2.4 * RATE)
    assert len(part) == b - a
    assert np.abs(part[10:-10] - full[a + 10:b - 10]).max() < 2e-4


def full(source):
    return [Clip(source.id, 0.0, source.info.duration)]


def dominant_hz(path):
    data, rate = soundfile.read(path, dtype="float32")
    data = data[:, 0] if data.ndim > 1 else data
    spectrum = np.abs(np.fft.rfft(data * np.hanning(len(data))))
    return np.argmax(spectrum) * rate / len(data)


@pytest.mark.parametrize("speed", [0.5, 1.5, 2.0, 3.0])
def test_export_speed_shortens_the_file_and_keeps_the_pitch(make_source, tmp_path, speed):
    t = np.arange(4 * RATE) / RATE
    source = make_source(0.5 * np.sin(2 * np.pi * 440 * t))
    out = str(tmp_path / "fast.wav")
    render(full(source), {source.id: source}, out, "wav", speed=speed)
    assert media.probe(out).duration == pytest.approx(4.0 / speed, abs=0.06)
    assert dominant_hz(out) == pytest.approx(440, abs=8)


def test_normal_speed_adds_no_filter_and_fast_speeds_are_chained():
    assert tempo_args(1.0) == []
    assert tempo_args(2.0) == ["-af", "atempo=2.000000"]
    assert tempo_args(0.5) == ["-af", "atempo=0.500000"]
    assert tempo_args(3.0) == ["-af", "atempo=2.000000,atempo=1.500000"]


@pytest.mark.parametrize("bad", [0.4, 3.1, 0, -1, True, "2", None, float("nan")])
def test_unusable_export_speeds_are_rejected(make_source, tmp_path, bad):
    source = make_source(ramp(1.0))
    with pytest.raises(ValueError, match="Speed must be"):
        render(full(source), {source.id: source}, str(tmp_path / "x.wav"), "wav", speed=bad)
    assert not os.path.exists(str(tmp_path / "x.wav"))


def stereo(make_source, seconds, hz, level=0.3):
    t = np.arange(int(seconds * RATE)) / RATE
    tone = (level * np.sin(2 * np.pi * hz * t)).astype("f4")
    return make_source(np.stack([tone, tone * 0.5], axis=1), rate=RATE)


def mixed(layers, sources, frames, start=0):
    return np.concatenate(list(iter_layers(layers, sources, RATE, 2, frames, start, 0.7)))


def test_layers_are_added_with_their_offsets_and_padded_to_the_length(make_source):
    a, b = stereo(make_source, 2.0, 220), stereo(make_source, 1.0, 330)
    sources = {a.id: a, b.id: b}
    layers = [Layer(Clip(a.id, 0.0, 2.0)), Layer(Clip(b.id, 0.0, 1.0), 0.5)]
    frames = int(3.0 * RATE)
    result = mixed(layers, sources, frames)
    expected = np.zeros((frames, 2), "f4")
    expected[:2 * RATE] += soundfile.read(a.path, dtype="float32")[0]
    expected[RATE // 2:RATE // 2 + RATE] += soundfile.read(b.path, dtype="float32")[0]
    assert result.shape == (frames, 2)
    assert np.abs(result - expected).max() < 1e-5
    assert not result[2 * RATE:].any()  # silence after the last layer ends, up to the length


def test_starting_in_the_middle_of_a_mix_gives_the_same_samples(make_source):
    a, b = stereo(make_source, 2.0, 220), stereo(make_source, 1.5, 330)
    sources = {a.id: a, b.id: b}
    layers = [Layer(Clip(a.id, 0.0, 2.0)), Layer(Clip(b.id, 0.0, 1.5), 0.4)]
    frames = int(2.5 * RATE)
    whole = mixed(layers, sources, frames)
    for start in (1, 19200, 40000, 100000):  # before, at and inside the offset layer
        assert np.array_equal(mixed(layers, sources, frames, start), whole[start:]), start


def test_a_loud_sum_is_eased_not_clipped():
    below = np.array([[0.5, -0.89]], "f4")
    assert np.array_equal(soft_limit(below), below)
    loud = np.linspace(-3, 3, 601, dtype="f4").reshape(-1, 1)
    out = soft_limit(loud)
    assert np.abs(out).max() <= 1.0
    assert (np.diff(out[:, 0]) >= 0).all()  # still rising: nothing folds back
    assert out[-1, 0] > 0.99 and out[0, 0] < -0.99


def test_a_clip_fades_in_and_out_along_a_smooth_curve(make_source, tmp_path):
    src = make_source(np.full(RATE * 4, 0.5, dtype=np.float32))
    out = render([Clip(src.id, 0.0, 3.0, fade_in=1.0, fade_out=0.5)], {src.id: src},
                 str(tmp_path / "o.wav"), "wav")
    data, _ = read(out)
    assert data[0] == pytest.approx(0.0, abs=TOL)                      # starts silent
    assert data[RATE // 2] == pytest.approx(0.25, abs=0.002)           # halfway up: half the level
    assert data[RATE] == pytest.approx(0.5, abs=TOL)                   # full after the fade
    assert data[2 * RATE] == pytest.approx(0.5, abs=TOL)               # untouched in the middle
    assert data[3 * RATE - 1 - RATE // 4] == pytest.approx(0.25, abs=0.002)
    assert data[-1] == pytest.approx(0.0, abs=TOL)                     # ends silent
    assert np.all(np.diff(data[:RATE]) >= -1e-6)                       # never dips on the way up


def test_fades_that_overlap_are_shortened_not_an_error(make_source, tmp_path):
    src = make_source(np.full(RATE, 0.5, dtype=np.float32))
    out = render([Clip(src.id, 0.0, 1.0, fade_in=0.8, fade_out=0.8)], {src.id: src},
                 str(tmp_path / "o.wav"), "wav")
    data, _ = read(out)
    assert len(data) == RATE and np.abs(data).max() <= 0.5 + TOL and data[0] == pytest.approx(0.0, abs=TOL)


def test_a_fade_at_a_seam_makes_it_a_real_join_and_seeking_into_a_fade_matches(make_source, tmp_path):
    from audiosphere.engine.render import iter_blocks
    src = make_source(np.full(RATE * 2, 0.5, dtype=np.float32))
    clips = [Clip(src.id, 0.0, 1.0, fade_out=0.25), Clip(src.id, 1.0, 2.0, fade_in=0.25)]
    out = render(clips, {src.id: src}, str(tmp_path / "o.wav"), "wav")
    data, _ = read(out)
    assert data[RATE - 1] == pytest.approx(0.0, abs=0.01) and data[RATE] == pytest.approx(0.0, abs=0.01)
    start = RATE - RATE // 8  # in the middle of the fade out
    seeked = np.concatenate(list(iter_blocks(clips, {src.id: src}, RATE, 1, start_frame=start)))[:, 0]
    assert np.abs(seeked[:2000] - data[start:start + 2000]).max() < TOL


def test_fade_values_are_checked(make_source):
    from audiosphere.engine.project import parse_clips
    src = make_source(np.zeros(RATE, dtype=np.float32))
    sources = {src.id: src}
    ok = parse_clips([{"source": src.id, "start": 0, "end": 1, "gainDb": 0, "fadeIn": 0.5, "fadeOut": 0.25}], sources)[0]
    assert (ok.fade_in, ok.fade_out) == (0.5, 0.25)
    assert parse_clips([{"source": src.id, "start": 0, "end": 1}], sources)[0].fade_in == 0.0  # old projects
    for bad in ({"fadeIn": -1}, {"fadeOut": 2}, {"fadeIn": "x"}, {"fadeIn": float("nan")}):
        with pytest.raises(ValueError):
            parse_clips([{"source": src.id, "start": 0, "end": 1, **bad}], sources)


def tone(seconds, level, hz=440):
    return (level * np.sin(2 * np.pi * hz * np.arange(int(seconds * RATE)) / RATE)).astype("f4")


def loudness_of_file(path):
    from audiosphere.engine.media import Source
    from audiosphere.engine.render import measure_loudness
    source = Source("s1", path, media.probe(path))
    return measure_loudness([Clip("s1", 0.0, source.info.duration)], {"s1": source})


def test_the_loudness_of_the_timeline_can_be_measured(make_source):
    from audiosphere.engine.render import measure_loudness
    quiet, loud = make_source(tone(6, 0.05)), make_source(tone(6, 0.4))
    low = measure_loudness([Clip(quiet.id, 0, 6)], {quiet.id: quiet})
    high = measure_loudness([Clip(loud.id, 0, 6)], {loud.id: loud})
    assert high["integrated"] - low["integrated"] == pytest.approx(20 * np.log10(8), abs=0.3)  # 18 dB louder
    assert -40 < low["integrated"] < high["integrated"] < 0 and high["truePeak"] < 0
    silent = make_source(np.zeros(RATE * 3, dtype="f4"))
    assert measure_loudness([Clip(silent.id, 0, 3)], {silent.id: silent})["integrated"] == float("-inf")


@pytest.mark.parametrize("target", [-16.0, -23.0])
def test_export_can_set_the_loudness(make_source, tmp_path, target):
    src = make_source(tone(8, 0.05))
    out = render([Clip(src.id, 0, 8)], {src.id: src}, str(tmp_path / "o.wav"), "wav", loudness=target)
    assert loudness_of_file(out)["integrated"] == pytest.approx(target, abs=0.7)
    data, rate = read(out)
    assert rate == RATE and len(data) == 8 * RATE  # same rate and length as without it


def test_loudness_reports_both_passes_and_silence_is_left_alone(make_source, tmp_path):
    src = make_source(tone(4, 0.1))
    job = Job("j1", "export")
    seen = []
    original = job.report
    job.report = lambda progress, stage=None: (seen.append((round(progress, 2), stage)), original(progress, stage))[1]
    render([Clip(src.id, 0, 4)], {src.id: src}, str(tmp_path / "o.wav"), "wav", job, loudness=-16.0)
    stages = [stage for _, stage in seen]
    assert stages.index("Exporting") > stages.index("Measuring loudness")
    assert max(p for p, s in seen if s == "Measuring loudness") <= 0.45 and seen[-1][0] == 1.0
    quiet = make_source(np.zeros(RATE * 2, dtype="f4"))
    out = render([Clip(quiet.id, 0, 2)], {quiet.id: quiet}, str(tmp_path / "s.wav"), "wav", loudness=-16.0)
    assert np.abs(read(out)[0]).max() == 0.0  # nothing to measure: written as it is


def test_mono_mixes_both_channels_into_one_and_a_bitrate_fixes_the_size(make_source, tmp_path):
    left, right = tone(4, 0.4), tone(4, 0.1, 660)
    src = make_source(np.stack([left, right], axis=1))
    out = render([Clip(src.id, 0, 4)], {src.id: src}, str(tmp_path / "m.wav"), "wav", mono=True)
    data, _ = read(out)
    assert data.ndim == 1 or data.shape[1] == 1
    assert np.abs(data.reshape(-1) - 0.5 * (left + right)).max() < 0.01  # the plain average
    small = render([Clip(src.id, 0, 4)], {src.id: src}, str(tmp_path / "s.mp3"), "mp3", bitrate="64k")
    large = render([Clip(src.id, 0, 4)], {src.id: src}, str(tmp_path / "l.mp3"), "mp3", bitrate="256k")
    assert os.path.getsize(large) > 2.5 * os.path.getsize(small)
    assert abs(media.probe(small).duration - 4.0) < 0.2


def test_export_options_are_checked():
    from audiosphere.engine.render import check_options, codec_args
    assert check_options(None) == (None, False, None)
    assert check_options({"loudness": -16, "mono": True, "bitrate": "96k"}) == (-16.0, True, "96k")
    for bad in ({"loudness": 3}, {"loudness": "x"}, {"loudness": True}, {"mono": 1}, {"bitrate": "1k"}, {"extra": 1}, "x"):
        with pytest.raises(ValueError):
            check_options(bad)
    assert codec_args("mp3", "64k") == ["-c:a", "libmp3lame", "-b:a", "64k"]
    assert codec_args("flac", "64k") == ["-c:a", "flac"]  # a lossless format has no bitrate
    assert codec_args("mp3") == ["-c:a", "libmp3lame", "-q:a", "2"]


def test_chapter_file_escapes_and_chains():
    text = chapter_file([(0.0, "Intro"), (2.5, "A=B; #1")], 10.0)
    assert "START=0\nEND=2500\ntitle=Intro" in text
    assert "START=2500\nEND=10000" in text and r"title=A\=B\; \#1" in text


@pytest.mark.parametrize("fmt", ["mp3", "m4a"])
def test_chapters_are_written_into_the_file(make_source, tmp_path, fmt):
    src = make_source(ramp(6.0))
    out = render([Clip(src.id, 0.0, 6.0)], {src.id: src}, str(tmp_path / f"o.{fmt}"), fmt,
                 chapters=[(0.5, "One"), (3.0, "Two")])
    shown = subprocess.run([media.tool("ffprobe"), "-v", "error", "-show_chapters", "-of", "json", out],
                           capture_output=True, text=True, check=True).stdout
    chapters = json.loads(shown)["chapters"]
    assert [c["tags"]["title"] for c in chapters] == ["One", "Two"]
    assert float(chapters[1]["start_time"]) == pytest.approx(3.0, abs=0.05)
