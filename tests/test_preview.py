import http.client
import struct
import subprocess
from urllib.parse import urlparse

import numpy as np
import pytest
import soundfile

from audiosphere.engine import preview, render
from audiosphere.engine.preview import PreviewServer, wav_header
from audiosphere.engine.project import Clip
from conftest import ramp

RATE = 48000


def fetch(url, headers=None, method="GET", host=None):
    parts = urlparse(url)
    conn = http.client.HTTPConnection(parts.hostname, parts.port, timeout=30)
    conn.putrequest(method, parts.path, skip_host=host is not None)
    if host is not None:
        conn.putheader("Host", host)
    for key, value in (headers or {}).items():
        conn.putheader(key, value)
    conn.endheaders()
    response = conn.getresponse()
    body = response.read()
    result = (response.status, dict(response.getheaders()), body)
    conn.close()
    return result


@pytest.fixture
def timeline(make_source):
    """A mixed timeline: mono + stereo, different rates, gain, a reorder."""
    mono = make_source(ramp(3.0))
    tone = (0.4 * np.sin(2 * np.pi * 330 * np.arange(88200) / 44100)).astype("f4")
    stereo = make_source(np.stack((tone, -tone), axis=1), rate=44100)
    sources = {mono.id: mono, stereo.id: stereo}
    clips = [
        Clip(stereo.id, 0.5, 1.5, -3.0),
        Clip(mono.id, 1.0, 2.5),
        Clip(mono.id, 0.0, 1.0, 2.0),
        Clip(stereo.id, 0.0, 0.4),
    ]
    return clips, sources


@pytest.fixture
def server():
    return PreviewServer()


def test_preview_is_the_export(timeline, server, tmp_path):
    clips, sources = timeline
    url = server.publish(clips, sources)
    status, headers, data = fetch(url)
    assert status == 200 and headers["Content-Type"] == "audio/wav"
    assert headers["Accept-Ranges"] == "bytes"
    assert int(headers["Content-Length"]) == len(data)

    rate, channels = render.stream_layout(clips, sources)
    assert data[:44] == wav_header(render.total_frames(clips, rate), channels, rate)
    pcm = np.frombuffer(data[44:], dtype="<i2").reshape(-1, channels)

    exported = render.render(clips, sources, str(tmp_path / "e.wav"), "wav")
    expected, expected_rate = soundfile.read(exported, dtype="int16")
    expected = expected.reshape(-1, channels)
    assert expected_rate == rate and pcm.shape == expected.shape
    assert np.abs(pcm.astype(int) - expected.astype(int)).max() <= 2  # LSB rounding


@pytest.mark.parametrize("first,last", [
    (0, 43),            # header only
    (0, 99),            # header + a few samples
    (44, None),         # all audio
    (1001, 5003),       # unaligned bytes inside the first clip
    (43, 45),           # straddles header and data
])
def test_ranges_match_the_full_stream(timeline, server, first, last):
    clips, sources = timeline
    url = server.publish(clips, sources)
    _, _, full = fetch(url)
    spec = f"bytes={first}-{'' if last is None else last}"
    status, headers, part = fetch(url, {"Range": spec})
    end = len(full) - 1 if last is None else last
    assert status == 206
    assert headers["Content-Range"] == f"bytes {first}-{end}/{len(full)}"
    assert int(headers["Content-Length"]) == len(part)
    assert part == full[first:end + 1]


def test_ranges_inside_join_fades_and_at_every_clip_start(timeline, server):
    clips, sources = timeline
    url = server.publish(clips, sources)
    _, _, full = fetch(url)
    rate, channels = render.stream_layout(clips, sources)
    bpf = channels * 2
    join = 0
    for clip in clips[:-1]:
        join += round(clip.duration * rate)
        for offset in (-300, -1, 0, 1, 77, 150):  # across the 5 ms fade zone
            start = 44 + (join + offset) * bpf + 1  # +1: not frame aligned
            status, _, part = fetch(url, {"Range": f"bytes={start}-{start + 4000}"})
            assert status == 206 and part == full[start:start + 4001], (join, offset)


def test_suffix_range_and_end_of_file(timeline, server):
    clips, sources = timeline
    url = server.publish(clips, sources)
    _, _, full = fetch(url)
    status, _, tail = fetch(url, {"Range": "bytes=-1000"})
    assert status == 206 and tail == full[-1000:]
    status, _, last = fetch(url, {"Range": f"bytes={len(full) - 1}-"})
    assert status == 206 and last == full[-1:]


@pytest.mark.parametrize("spec", ["bytes=999999999-", "bytes=10-5", "bytes=-",
                                  "bytes=abc", "items=0-1", "bytes=0-1,5-9"])
def test_unsatisfiable_or_malformed_ranges(timeline, server, spec):
    clips, sources = timeline
    url = server.publish(clips, sources)
    status, _, _ = fetch(url, {"Range": spec})
    assert status == 416


def test_head_returns_headers_only(timeline, server):
    clips, sources = timeline
    url = server.publish(clips, sources)
    _, get_headers, full = fetch(url)
    status, headers, body = fetch(url, method="HEAD")
    assert status == 200 and body == b""
    assert int(headers["Content-Length"]) == len(full) == int(get_headers["Content-Length"])


def test_wrong_token_unknown_version_bad_path_and_wrong_host(timeline, server):
    clips, sources = timeline
    url = server.publish(clips, sources)
    parts = urlparse(url)
    token, version = parts.path.split("/")[2], parts.path.split("/")[3]
    base = f"http://127.0.0.1:{parts.port}"
    assert fetch(f"{base}/preview/WRONGTOKEN/{version}")[0] == 404
    assert fetch(f"{base}/preview/{token}/999.wav")[0] == 404
    assert fetch(f"{base}/preview/{token}/../../etc/passwd")[0] == 404
    assert fetch(f"{base}/")[0] == 404
    assert fetch(url, host="evil.example.com")[0] == 403  # DNS-rebinding guard
    assert fetch(url, host=f"localhost:{parts.port}")[0] == 403
    assert fetch(url)[0] == 200


def test_only_recent_versions_are_kept(timeline, server):
    clips, sources = timeline
    urls = [server.publish(clips, sources) for _ in range(preview._KEEP_VERSIONS + 2)]
    assert fetch(urls[0])[0] == 404
    assert fetch(urls[-1])[0] == 200


def test_publish_rejects_a_timeline_too_long_for_wav(make_source, server, monkeypatch):
    src = make_source(ramp(1.0))
    monkeypatch.setattr(render, "total_frames", lambda *_: 2**31)
    with pytest.raises(ValueError, match="too long"):
        server.publish([Clip(src.id, 0, 1.0)], {src.id: src})


def test_closing_a_stream_early_kills_the_decoder(make_source, monkeypatch):
    src = make_source(ramp(20.0))
    clips = [Clip(src.id, 0, 20.0)]
    started = []
    real = subprocess.Popen

    def recording(*args, **kwargs):
        process = real(*args, **kwargs)
        started.append(process)
        return process

    monkeypatch.setattr(render.subprocess, "Popen", recording)
    version = preview._Version(clips, {src.id: src}, RATE, 1, 20 * RATE)
    chunks = preview.body(version, 0, version.length - 1)
    next(chunks)  # header
    next(chunks)  # first audio block
    chunks.close()  # what the handler does when the player hangs up
    assert started and all(p.poll() is not None for p in started)


def test_header_is_a_valid_wav(tmp_path):
    header = wav_header(frames=100, channels=2, rate=44100)
    path = tmp_path / "h.wav"
    path.write_bytes(header + bytes(400))
    info = soundfile.info(path)
    assert (info.samplerate, info.channels, info.frames) == (44100, 2, 100)
    assert struct.unpack("<I", header[4:8])[0] == 36 + 400


def test_layers_preview_is_a_seekable_mix(make_source, server):
    tone = (0.3 * np.sin(2 * np.pi * 220 * np.arange(2 * RATE) / RATE)).astype("f4")
    a = make_source(np.stack([tone, tone], axis=1), rate=RATE)
    b = make_source(np.stack([tone * 0.5, tone * 0.5], axis=1), rate=RATE)
    sources = {a.id: a, b.id: b}
    layers = [render.Layer(Clip(a.id, 0.0, 2.0)), render.Layer(Clip(b.id, 0.0, 2.0), 0.5)]
    url = server.publish_layers(layers, sources, 3.0)
    status, headers, data = fetch(url)
    assert status == 200 and int(headers["Content-Length"]) == len(data)
    assert len(data) == preview.HEADER_BYTES + int(3.0 * RATE) * 4  # the stated length, stereo 16-bit
    pcm = np.frombuffer(data[preview.HEADER_BYTES:], "<i2").reshape(-1, 2) / 32768.0
    both = int(1.0 * RATE)  # 1.0 s: both layers sound
    assert abs(pcm[both, 0] - (tone[both] + 0.5 * tone[both - RATE // 2])) < 2e-4
    # a seek (a Range request) lands on the same samples
    first = preview.HEADER_BYTES + 4 * 70000
    status, _, part = fetch(url, {"Range": f"bytes={first}-{first + 4000 - 1}"})
    assert status == 206 and part == data[first:first + 4000]
