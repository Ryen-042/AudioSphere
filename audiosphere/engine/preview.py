"""Live preview: the timeline as a seekable 16-bit WAV over loopback HTTP.

The player (an ``<audio>`` element) asks for ``/preview/<token>/<version>.wav``.
The body is produced by the same block generator as Export, so what is heard
is what is exported. The WAV header declares the exact length, and HTTP
``Range`` requests map byte offsets to sample frames, so seeking is just a
new request that starts rendering at that frame.

Only this machine can reach it: it binds 127.0.0.1, the URL carries a random
per-launch token, and requests whose Host header is not our own address are
refused (which blocks DNS-rebinding from web pages).
"""

from __future__ import annotations

import re
import secrets
import struct
import threading
from collections.abc import Iterator, Mapping
from dataclasses import dataclass
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from audiosphere.engine import render
from audiosphere.engine.media import Source
from audiosphere.engine.project import Clip

HEADER_BYTES = 44
_KEEP_VERSIONS = 4
_PATH = re.compile(r"^/preview/([A-Za-z0-9_-]+)/(\d+)\.wav$")
_RANGE = re.compile(r"^bytes=(\d*)-(\d*)$")
_BLOCK_SECONDS = 1.0  # small first block: playback starts quickly


@dataclass(frozen=True)
class _Version:
    clips: list[Clip]
    sources: Mapping[str, Source]
    rate: int
    channels: int
    frames: int
    # several whole files played together (``clips`` then only names them)
    layers: tuple[render.Layer, ...] = ()

    @property
    def bytes_per_frame(self) -> int:
        return self.channels * 2

    @property
    def length(self) -> int:
        return HEADER_BYTES + self.frames * self.bytes_per_frame


def wav_header(frames: int, channels: int, rate: int) -> bytes:
    data = frames * channels * 2
    return struct.pack("<4sI4s4sIHHIIHH4sI", b"RIFF", 36 + data, b"WAVE",
                       b"fmt ", 16, 1, channels, rate, rate * channels * 2,
                       channels * 2, 16, b"data", data)


def body(version: _Version, first: int, last: int) -> Iterator[bytes]:
    """Bytes ``first..last`` (inclusive) of the version's WAV file."""
    if first < HEADER_BYTES:
        header = wav_header(version.frames, version.channels, version.rate)
        yield header[first:last + 1]
    if last < HEADER_BYTES:
        return
    start = max(first, HEADER_BYTES) - HEADER_BYTES
    frame, skip = divmod(start, version.bytes_per_frame)
    want = last + 1 - max(first, HEADER_BYTES)
    if version.layers:
        blocks = render.iter_layers(version.layers, version.sources, version.rate,
                                    version.channels, version.frames, frame, _BLOCK_SECONDS)
    else:
        blocks = render.iter_blocks(version.clips, version.sources, version.rate,
                                    version.channels, frame, _BLOCK_SECONDS)
    try:
        for block in blocks:
            raw = render.to_pcm16(block).tobytes()[skip:]
            skip = 0
            raw = raw[:want]
            yield raw
            want -= len(raw)
            if want <= 0:
                return
    finally:
        blocks.close()  # kills the decoder when the client hangs up
    if want > 0:  # cannot happen (lengths are exact); never under-deliver
        yield bytes(want)


class PreviewServer:
    """Publishes timeline snapshots and serves them to the local player."""

    def __init__(self) -> None:
        self._token = secrets.token_urlsafe(16)
        self._lock = threading.Lock()
        self._versions: dict[int, _Version] = {}
        self._next = 1
        self._httpd: ThreadingHTTPServer | None = None

    def publish(self, clips: list[Clip], sources: Mapping[str, Source]) -> str:
        """Snapshots the timeline and returns the URL that plays it."""
        rate, channels = render.stream_layout(clips, sources)
        frames = render.total_frames(clips, rate)
        version = _Version(clips, dict(sources), rate, channels, frames)
        if version.length >= 2**32:
            raise ValueError("The timeline is too long to preview.")
        return self._add(version)

    def publish_layers(self, layers: list[render.Layer], sources: Mapping[str, Source],
                       duration: float) -> str:
        """Like ``publish``, for whole files played together, ``duration`` seconds long."""
        clips = [layer.clip for layer in layers]
        rate, channels = render.stream_layout(clips, sources)
        version = _Version(clips, dict(sources), rate, channels, round(duration * rate),
                           tuple(layers))
        if version.length >= 2**32:
            raise ValueError("That is too long to preview.")
        return self._add(version)

    def _add(self, version: _Version) -> str:
        httpd = self._start()
        with self._lock:
            number = self._next
            self._next += 1
            self._versions[number] = version
            for old in sorted(self._versions)[:-_KEEP_VERSIONS]:
                del self._versions[old]
        return (f"http://127.0.0.1:{httpd.server_port}/preview/"
                f"{self._token}/{number}.wav")

    def _start(self) -> ThreadingHTTPServer:
        with self._lock:
            if self._httpd is None:
                self._httpd = _Server(("127.0.0.1", 0), _Handler)
                self._httpd.owner = self
                threading.Thread(target=self._httpd.serve_forever,
                                 name="preview-server",
                                 daemon=True).start()
            return self._httpd

    def lookup(self, token: str, number: int) -> _Version | None:
        if not secrets.compare_digest(token, self._token):
            return None
        with self._lock:
            return self._versions.get(number)


class _Server(ThreadingHTTPServer):
    daemon_threads = True
    owner: PreviewServer


class _Handler(BaseHTTPRequestHandler):
    server: _Server

    def log_message(self, *_args) -> None:  # keep the console quiet
        pass

    def do_HEAD(self) -> None:  # pylint: disable=invalid-name
        self._serve(send_body=False)

    def do_GET(self) -> None:  # pylint: disable=invalid-name
        self._serve(send_body=True)

    def _serve(self, send_body: bool) -> None:
        if self.headers.get("Host") != f"127.0.0.1:{self.server.server_port}":
            return self.send_error(403)
        match = _PATH.match(self.path)
        version = (self.server.owner.lookup(match.group(1), int(match.group(2)))
                   if match else None)
        if version is None:
            return self.send_error(404)

        total = version.length
        first, last, partial = 0, total - 1, False
        requested = self.headers.get("Range")
        if requested:
            parsed = _RANGE.match(requested.strip())
            if parsed is None or parsed.groups() == ("", ""):
                return self.send_error(416)
            begin, end = parsed.groups()
            if begin == "":  # suffix range: the last N bytes
                first, last = max(0, total - int(end)), total - 1
            else:
                first = int(begin)
                last = min(int(end), total - 1) if end else total - 1
            if first >= total or first > last:
                self.send_response(416)
                self.send_header("Content-Range", f"bytes */{total}")
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            partial = True

        self.send_response(206 if partial else 200)
        self.send_header("Content-Type", "audio/wav")
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(last - first + 1))
        if partial:
            self.send_header("Content-Range", f"bytes {first}-{last}/{total}")
        self.end_headers()
        if not send_body:
            return
        chunks = body(version, first, last)
        try:
            for chunk in chunks:
                self.wfile.write(chunk)
        except (BrokenPipeError, ConnectionError):
            pass  # the player seeked or stopped: normal
        finally:
            chunks.close()  # stops the decoder right away
