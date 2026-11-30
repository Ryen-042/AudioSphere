"""File details (title, artist, ... and cover art): reading them from audio files and
turning them into ffmpeg arguments for an export.

The details a project writes are plain text fields plus one cover picture. A cover is
always kept as a JPEG of at most ``COVER_SIDE`` pixels across, which every player reads and
which keeps a project file small.
"""

from __future__ import annotations

import base64
import json
import os
import re
import struct
import subprocess
import tempfile
from collections.abc import Mapping

from audiosphere.engine.media import NO_WINDOW, MediaError, probe, tool

# The names the UI uses -> the names ffmpeg and the file formats use.
FIELDS: dict[str, str] = {
    "title": "title",
    "artist": "artist",
    "album": "album",
    "albumArtist": "album_artist",
    "year": "date",
    "track": "track",
    "genre": "genre",
    "comment": "comment",
}
MAX_FIELD = 500
COVER_SIDE = 1000
MAX_COVER_BYTES = 4_000_000
# Formats that carry a cover picture: ffmpeg writes it as an attached picture.
ATTACHED_COVER = ("mp3", "m4a", "flac")
# Written as a tag instead: Ogg has no attached pictures, only a picture inside a comment.
TAGGED_COVER = ("ogg",)
# What other tools call the same fields (compared in lower case, spaces and dashes removed).
_ALIASES = {"albumartist": "albumArtist", "album_artist": "albumArtist", "date": "year", "year": "year",
            "tracknumber": "track", "track": "track"}


def empty_fields() -> dict[str, str]:
    return dict.fromkeys(FIELDS, "")


def clean_fields(raw: object) -> dict[str, str]:
    """The details the UI sends, checked: only known names, text, not too long. Missing
    ones become empty."""
    if not isinstance(raw, dict) or not set(raw) <= set(FIELDS):
        raise ValueError("The details are malformed.")
    fields = empty_fields()
    for name, value in raw.items():
        if not isinstance(value, str):
            raise ValueError(f"The {name} must be text.")
        value = value.replace("\x00", "").strip()
        if len(value) > MAX_FIELD:
            raise ValueError(f"The {name} is longer than {MAX_FIELD} characters.")
        fields[name] = value
    return fields


def has_details(fields: Mapping[str, str], cover: bytes | None) -> bool:
    return cover is not None or any(fields.get(name) for name in FIELDS)


def richness(fields: Mapping[str, str], cover: bytes | None) -> int:
    """How much details say: the fields filled in, and a cover counts for two."""
    return sum(1 for name in FIELDS if fields.get(name)) + (2 if cover is not None else 0)


def _run(command: list[str], data: bytes | None = None) -> subprocess.CompletedProcess[bytes]:
    return subprocess.run(command, input=data, capture_output=True, creationflags=NO_WINDOW)


def _probe(path: str) -> dict:
    result = _run([tool("ffprobe"), "-v", "error", "-show_entries",
                   "format_tags:stream=index,codec_type:stream_tags:stream_disposition=attached_pic",
                   "-of", "json", path])
    if result.returncode != 0:
        return {}
    try:
        return json.loads(result.stdout or b"{}")
    except ValueError:
        return {}


def read_tags(path: str) -> dict[str, str]:
    """The details written in an audio file (all names present, empty if the file has none).
    Formats keep them in different places (the file, or the audio stream for Ogg), under
    different capitalisation: both are merged and compared in lower case."""
    found: dict[str, str] = {}
    data = _probe(path)
    places = [(data.get("format") or {}).get("tags") or {}]
    places += [(s.get("tags") or {}) for s in data.get("streams") or [] if s.get("codec_type") == "audio"]
    for tags in places:
        for key, value in tags.items():
            if not isinstance(value, str):
                continue
            name = re.sub(r"[\s-]+", "", key.lower())
            field = next((f for f, k in FIELDS.items() if k.replace("_", "") == name), None) or _ALIASES.get(name)
            if field in FIELDS and value.strip() and field not in found:
                found[field] = value.replace("\x00", "").strip()[:MAX_FIELD]
    return {**empty_fields(), **found}


def _cover_command(source: list[str]) -> list[str]:
    scale = f"scale='min({COVER_SIDE},iw)':-2"
    return [tool("ffmpeg"), "-v", "error", "-nostdin", *source, "-frames:v", "1", "-vf", scale,
            "-c:v", "mjpeg", "-q:v", "3", "-f", "image2pipe", "-"]


def read_cover(path: str) -> bytes | None:
    """The picture attached to an audio file as a JPEG (at most ``COVER_SIDE`` across), or
    None. A video's own picture is not a cover: only an attached picture counts."""
    for stream in _probe(path).get("streams") or []:
        if stream.get("codec_type") == "video" and (stream.get("disposition") or {}).get("attached_pic") == 1:
            result = _run(_cover_command(["-i", path, "-map", f"0:{stream['index']}"]))
            if result.returncode == 0 and 0 < len(result.stdout) <= MAX_COVER_BYTES:
                return result.stdout
            return None
    return None


def normalize_cover(image: bytes) -> bytes:
    """Any picture ffmpeg can read, as a JPEG of at most ``COVER_SIDE`` across."""
    if not image:
        raise ValueError("The picture is empty.")
    result = _run(_cover_command(["-i", "pipe:0"]), image)
    if result.returncode != 0 or not result.stdout:
        raise MediaError("That file could not be read as a picture.")
    if len(result.stdout) > MAX_COVER_BYTES:
        raise ValueError("That picture is too large.")
    return result.stdout


def jpeg_size(data: bytes) -> tuple[int, int]:
    """(width, height) of a JPEG, or (0, 0) if it cannot be found."""
    i = 2
    while i + 9 < len(data):
        if data[i] != 0xFF:
            i += 1
            continue
        marker = data[i + 1]
        if marker in (0xD8, 0x01) or 0xD0 <= marker <= 0xD7:
            i += 2
            continue
        length = struct.unpack(">H", data[i + 2:i + 4])[0]
        if 0xC0 <= marker <= 0xCF and marker not in (0xC4, 0xC8, 0xCC):
            height, width = struct.unpack(">HH", data[i + 5:i + 9])
            return width, height
        i += 2 + length
    return 0, 0


def picture_comment(jpeg: bytes) -> str:
    """The cover as an Ogg comment value: a FLAC picture block, base64 encoded."""
    mime = b"image/jpeg"
    width, height = jpeg_size(jpeg)
    block = (struct.pack(">II", 3, len(mime)) + mime + struct.pack(">I", 0)  # 3 = front cover, no description
             + struct.pack(">IIII", width, height, 24, 0) + struct.pack(">I", len(jpeg)) + jpeg)
    return base64.b64encode(block).decode("ascii")


def metadata_args(fmt: str, fields: Mapping[str, str], cover: bytes | None) -> list[str]:
    """ffmpeg arguments writing the text details (and, for Ogg, the cover) into the output."""
    args: list[str] = []
    for name, key in FIELDS.items():
        value = fields.get(name, "")
        if value:
            args += ["-metadata", f"{key}={value}"]
    if fmt == "mp3":
        args += ["-id3v2_version", "3"]  # the version every player reads
    if cover is not None and fmt in TAGGED_COVER:
        args += ["-metadata", f"METADATA_BLOCK_PICTURE={picture_comment(cover)}"]
    return args


def cover_map_args(fmt: str) -> list[str]:
    """For a format that attaches pictures: the arguments that take the audio from the first
    input and the picture (the second input) as its cover; none for the other formats."""
    if fmt not in ATTACHED_COVER:
        return []
    args = ["-map", "0:a", "-map", "1:v", "-c:v", "copy", "-disposition:v:0", "attached_pic"]
    if fmt == "mp3":
        args += ["-metadata:s:v", "title=Album cover", "-metadata:s:v", "comment=Cover (front)"]
    return args


# ----- writing the details back into a file ---------------------------------

KEEP = object()  # "leave the cover as it is"
# The files whose details can be changed in place: extension -> the ffmpeg muxer that rewrites them.
_REWRITABLE = {".mp3": "mp3", ".m4a": "ipod", ".flac": "flac", ".ogg": "ogg", ".wav": "wav"}


def rewritable(path: str) -> str | None:
    """None if the details of this file can be changed in place, else why not."""
    extension = os.path.splitext(path)[1].lower()
    if extension in _REWRITABLE:
        return None
    return f"{extension or 'This kind of'} files cannot be changed here. The details can still be used for exports."


def write_file(path: str, fields: Mapping[str, str], cover: object = KEEP) -> None:
    """Writes the details into the audio file itself, without re-encoding the audio: the
    file is copied stream for stream into a temporary file beside it with the new details,
    checked, and then put in the original's place. ``cover`` is a JPEG, None (remove it)
    or ``KEEP``. Other details the file has (composer, ...) are kept."""
    extension = os.path.splitext(path)[1].lower()
    muxer = _REWRITABLE.get(extension)
    if muxer is None:
        raise ValueError(rewritable(path))
    fmt = "m4a" if muxer == "ipod" else muxer
    original = probe(path)  # fails early for a file that cannot be read
    picture = None
    if fmt in TAGGED_COVER:  # Ogg keeps the picture inside a comment: it is written again
        picture = read_cover(path) if cover is KEEP else cover
    handle, temporary = tempfile.mkstemp(prefix=".audiosphere-", suffix=extension, dir=os.path.dirname(path) or ".")
    os.close(handle)
    folder = tempfile.TemporaryDirectory(prefix="audiosphere-cover-")
    try:
        command = [tool("ffmpeg"), "-v", "error", "-nostdin", "-y", "-i", path]
        if fmt in ATTACHED_COVER and isinstance(cover, bytes):
            cover_path = os.path.join(folder.name, "cover.jpg")
            with open(cover_path, "wb") as out:
                out.write(cover)
            command += ["-i", cover_path, *cover_map_args(fmt), "-c:a", "copy"]
        elif fmt in ATTACHED_COVER and cover is KEEP:
            command += ["-map", "0", "-c", "copy"]
        else:
            command += ["-map", "0:a", "-c", "copy"]
        # Ogg keeps its comments on the audio stream, and those win over the file's: write there
        scope = "-metadata:s:a:0" if fmt == "ogg" else "-metadata"
        for name, key in FIELDS.items():  # an empty value removes the detail
            command += [scope, f"{key}={fields.get(name, '')}"]
        if fmt == "mp3":
            command += ["-id3v2_version", "3"]
        if isinstance(picture, bytes):
            command += [scope, f"METADATA_BLOCK_PICTURE={picture_comment(picture)}"]
        command += ["-f", muxer, temporary]
        result = _run(command)
        if result.returncode != 0:
            raise MediaError(result.stderr.decode(errors="replace").strip() or "The details could not be written.")
        written = probe(temporary)
        if (written.sample_rate, written.channels) != (original.sample_rate, original.channels) or \
                abs(written.duration - original.duration) > max(0.1, original.duration * 0.01):
            raise MediaError("The rewritten file does not match the original, so the original was left as it is.")
        try:
            os.replace(temporary, path)
        except PermissionError as error:
            raise MediaError("The file could not be replaced. Is it open in another program?") from error
    finally:
        folder.cleanup()
        if os.path.exists(temporary):
            os.unlink(temporary)
