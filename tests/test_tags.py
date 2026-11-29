import base64
import struct
import subprocess

import numpy as np
import pytest

from audiosphere.engine import media, tags
from audiosphere.engine.project import Clip
from audiosphere.engine.render import render

RATE = 48000
DETAILS = {"title": "Episode 12", "artist": "The Host", "album": "Season 2", "albumArtist": "The Show",
           "year": "2026", "track": "3/12", "genre": "Speech", "comment": "Recorded in March"}


def picture(width=1600, height=1200, codec="mjpeg"):
    """A picture ffmpeg can make out of nothing: (a JPEG or PNG) of one colour."""
    result = subprocess.run(
        [media.tool("ffmpeg"), "-v", "error", "-f", "lavfi", "-i", f"color=c=red:s={width}x{height}",
         "-frames:v", "1", "-c:v", codec, "-f", "image2pipe", "-"],
        capture_output=True, creationflags=media.NO_WINDOW)
    assert result.returncode == 0 and result.stdout
    return result.stdout


@pytest.fixture
def clip(make_source):
    src = make_source((0.2 * np.sin(2 * np.pi * 440 * np.arange(RATE * 2) / RATE)).astype("f4"))
    return [Clip(src.id, 0.0, 2.0)], {src.id: src}


def export(clip, tmp_path, fmt, **kw):
    clips, sources = clip
    return render(clips, sources, str(tmp_path / f"out.{fmt}"), fmt, **kw)


@pytest.mark.parametrize("fmt", ["mp3", "m4a", "flac", "ogg", "wav"])
def test_details_are_written_and_read_back_in_every_format(clip, tmp_path, fmt):
    cover = tags.normalize_cover(picture())
    path = export(clip, tmp_path, fmt, tags=DETAILS, cover=cover)
    found = tags.read_tags(path)
    expected = dict(DETAILS)
    if fmt == "wav":
        expected["albumArtist"] = ""  # a WAV file has no place for it
    assert found == expected
    picture_back = tags.read_cover(path)
    if fmt == "wav":
        assert picture_back is None  # no place for a picture either
    else:
        assert picture_back is not None and picture_back[:2] == b"\xff\xd8"
        assert tags.jpeg_size(picture_back) == (1000, 750)
    assert abs(media.probe(path).duration - 2.0) < 0.25  # the audio is untouched by all this


def test_a_file_without_details_reads_as_empty(clip, tmp_path):
    path = export(clip, tmp_path, "mp3")
    assert tags.read_tags(path) == tags.empty_fields() and tags.read_cover(path) is None
    assert tags.read_tags(str(tmp_path / "missing.mp3")) == tags.empty_fields()  # unreadable: empty, not an error


def test_blank_details_write_nothing_and_a_cover_alone_is_enough(clip, tmp_path):
    only_cover = export(clip, tmp_path, "mp3", tags=tags.empty_fields(), cover=tags.normalize_cover(picture(200, 200)))
    assert tags.read_tags(only_cover) == tags.empty_fields() and tags.read_cover(only_cover) is not None


def test_any_picture_becomes_a_small_jpeg():
    png = tags.normalize_cover(picture(2400, 2400, "png"))
    assert png[:2] == b"\xff\xd8" and tags.jpeg_size(png) == (1000, 1000)
    small = tags.normalize_cover(picture(300, 200))
    assert tags.jpeg_size(small) == (300, 200)  # never enlarged
    with pytest.raises(media.MediaError):
        tags.normalize_cover(b"this is not a picture")
    with pytest.raises(ValueError):
        tags.normalize_cover(b"")


def test_details_from_the_ui_are_checked():
    assert tags.clean_fields({"title": "  A  "})["title"] == "A"
    assert tags.clean_fields({})["artist"] == ""
    for bad in ({"nope": "x"}, {"title": 3}, {"title": "x" * 501}, "x", None):
        with pytest.raises(ValueError):
            tags.clean_fields(bad)
    assert tags.has_details(tags.empty_fields(), None) is False
    assert tags.has_details({**tags.empty_fields(), "album": "x"}, None) and tags.has_details(tags.empty_fields(), b"x")


def test_an_ogg_cover_is_a_flac_picture_block_with_its_real_size():
    jpeg = tags.normalize_cover(picture(640, 480))
    block = base64.b64decode(tags.picture_comment(jpeg))
    kind, mime_length = struct.unpack(">II", block[:8])
    assert kind == 3 and block[8:8 + mime_length] == b"image/jpeg"
    width, height = struct.unpack(">II", block[8 + mime_length + 4:8 + mime_length + 12])
    assert (width, height) == (640, 480) and block.endswith(jpeg)


def test_arguments_for_each_format():
    args = tags.metadata_args("mp3", {"title": "A", "albumArtist": "B", "year": ""}, None)
    assert args == ["-metadata", "title=A", "-metadata", "album_artist=B", "-id3v2_version", "3"]
    assert tags.cover_map_args("wav") == [] and tags.cover_map_args("ogg") == []
    assert "attached_pic" in tags.cover_map_args("flac") and "title=Album cover" in tags.cover_map_args("mp3")
    assert any(a.startswith("METADATA_BLOCK_PICTURE=") for a in tags.metadata_args("ogg", {}, tags.normalize_cover(picture(64, 64))))
