"""The object the UI calls through the pywebview bridge.

pywebview exposes every public attribute of this object to JavaScript, so
everything that is not an API method is underscore-prefixed. The UI never
supplies file paths: paths come from native dialogs and stay on this side,
and the UI refers to audio files by source id.
"""

from __future__ import annotations

import base64
import binascii
import json
import math
import os
import re
import subprocess
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

import webview

from dataclasses import replace

from audiosphere import gpu, paths, prefs
from audiosphere.engine import benchmark, custom, isolate, media, methods, presets, render, separate, tags
from audiosphere.engine.jobs import Jobs
from audiosphere.engine.media import Source
from audiosphere.engine.preview import PreviewServer
from audiosphere.engine.project import Clip, parse_clips
from audiosphere.history import History, new_id
from audiosphere.paths import combined_dir, isolated_dir

PROJECT_VERSION = 1
_MAX_PARTS = 100
_MAX_LIBRARY_EXPORT = 500
_MAX_LAYERS = 6


def _clock(seconds: float) -> str:
    """Seconds as m:ss.s, for names."""
    return f"{int(seconds // 60)}:{seconds % 60:04.1f}"


class _Slice:
    """One part's share of a multi-part job's progress."""

    def __init__(self, job, index: int, count: int):
        self._job, self._index, self._count = job, index, count

    def report(self, progress: float, stage: str | None = None) -> None:
        self._job.report((self._index + progress) / self._count, stage)
_SOURCE_ID = re.compile(r"^s(\d+)\Z")
_AUDIO_TYPES = (
    "Audio and video files (*.wav;*.mp3;*.flac;*.m4a;*.aac;*.ogg;*.opus;"
    "*.wma;*.mp4;*.mov;*.mkv;*.webm)",
    "All files (*.*)",
)
_PROJECT_TYPES = ("AudioSphere project (*.asproj)",)
MAX_MARKERS = 200

_IMAGE_TYPES = ("Pictures (*.jpg;*.jpeg;*.png;*.webp;*.bmp;*.gif)", "All files (*.*)")
_MAX_PICTURE_FILE = 30_000_000


def _first(chosen: Any) -> str | None:
    """A dialog result as one path (pywebview returns str or a sequence)."""
    if isinstance(chosen, (list, tuple)):
        return str(chosen[0]) if chosen else None
    return str(chosen) if chosen else None


class Api:

    def __init__(self, isolator: isolate.Isolator | None = None,
                 separator: separate.StemSeparator | None = None,
                 models_dir: Path = separate.MODELS_DIR,
                 gpu_runtime: gpu.GpuRuntime | None = None):
        self._window: webview.Window | None = None
        self._gpu = gpu_runtime or gpu.GpuRuntime()
        self._isolator = isolator or isolate.Isolator()
        self._models_dir = models_dir
        self._separator = separator or separate.StemSeparator(models_dir)
        self._jobs = Jobs()
        self._lock = threading.Lock()  # guards the source registry
        self._sources: dict[str, Source] = {}
        self._names: dict[str, str] = {}
        # isolated voice source id -> the source it was made from (for A/B)
        self._origin: dict[str, str] = {}
        # seconds into the origin where an isolated *part* starts (else absent)
        self._offset: dict[str, float] = {}
        # any file made by Isolate -> the file it was made from (voice and background)
        self._parent: dict[str, str] = {}
        self._history = History()
        self._session: str | None = None  # the history entry of the project being edited, once it has one
        self._preview = PreviewServer()
        # Library auditioning has its own server, so playing a file there can
        # never evict the stream the timeline is playing.
        self._library_preview = PreviewServer()
        # ... and so does the synced playback of several of them
        self._layer_preview = PreviewServer()
        # a project waiting for missing files: (document, relocated paths)
        self._pending: tuple[dict[str, Any], dict[str, str], Any] | None = None
        self._dirty = False  # the timeline has edits that are not saved in a project
        self._next_id = 1
        self._combined = 0  # numbers the "Combined n" files
        self._made = 0  # numbers the files isolation writes
        # What an export writes into the file: text details and a JPEG cover (see ``tags``)
        self._meta_fields = tags.empty_fields()
        self._meta_cover: bytes | None = None
        self._meta_from: str | None = None  # the file they were taken from
        self._meta_auto = False  # they were taken from a file by the app, not set by the person
        self._markers: list[dict[str, Any]] = []  # named points on the timeline (chapters)
        self._tag_lines: dict[str, str] = {}  # source id -> "Title \u2014 Artist" of an imported file

    def _attach(self, window: webview.Window) -> None:
        self._window = window

    def _confirm_discard(self, question: str) -> bool:
        """True if nothing would be lost, or the person agrees to it. With autosave
        on the work is kept in the history, so nothing is asked."""
        if not self._dirty or self._window is None or prefs.get_prefs()["autosave"]:
            return True
        return bool(self._window.create_confirmation_dialog(
            "Unsaved changes",
            f"{question}\n\nThe timeline has changes that are not saved in a project, "
            "and autosave is off, so they will be lost."))

    def _on_closing(self) -> bool:
        if self._jobs.busy() and self._window is not None and not self._window.create_confirmation_dialog(
                "Tasks are running",
                "AudioSphere is still working on something (or has tasks waiting). "
                "Closing now cancels them. Close anyway?"):
            return False
        return self._confirm_discard("Close AudioSphere?")

    def _require_idle(self) -> None:
        """Opening or replacing a project swaps the library out from under running
        tasks, so it waits for them (they can be cancelled)."""
        if self._jobs.busy():
            raise ValueError("Wait for the running tasks to finish, or cancel them, first.")

    # ----- source registry (internal) ------------------------------------

    def _info(self, source: Source) -> dict[str, Any]:
        return {
            "id": source.id,
            "name": self._names[source.id],
            "duration": source.info.duration,
            "sampleRate": source.info.sample_rate,
            "channels": source.info.channels,
            "origin": self._origin.get(source.id),
            "madeFrom": self._parent.get(source.id),
            "details": self._tag_lines.get(source.id),
            # seconds into that original where this file starts (isolated parts)
            "originOffset": self._offset.get(source.id, 0.0),
            # made by AudioSphere (isolation output), as opposed to imported
            "generated": Path(source.path).parent in (isolated_dir(), combined_dir()),
        }

    def _register(self, path: str, name: str | None = None,
                  source_id: str | None = None) -> Source:
        path = os.path.abspath(path)
        info = media.probe(path)  # outside the lock: it runs a subprocess
        with self._lock:
            for existing in self._sources.values():
                if os.path.normcase(existing.path) == os.path.normcase(path):
                    return existing
            if source_id is None:
                source_id = f"s{self._next_id}"
            match = _SOURCE_ID.match(source_id)
            if match is None:
                raise ValueError(f"Invalid source id {source_id!r}.")
            self._next_id = max(self._next_id, int(match.group(1)) + 1)
            source = Source(source_id, path, info)
            self._sources[source_id] = source
            self._names[source_id] = name or Path(path).name
        self._remember_details(source)
        return source

    @staticmethod
    def _detail_line(fields: dict[str, str]) -> str | None:
        parts = [fields.get("title", ""), fields.get("artist", "")]
        return " \u2014 ".join(p for p in parts if p) or None

    def _remember_details(self, source: Source) -> None:
        """Notes what an imported file's title and artist are, for the library to show."""
        if self._info(source)["generated"]:
            return
        line = self._detail_line(tags.read_tags(source.path))
        with self._lock:
            if line:
                self._tag_lines[source.id] = line
            else:
                self._tag_lines.pop(source.id, None)

    def _source(self, source_id: str) -> Source:
        with self._lock:
            source = self._sources.get(source_id)
        if source is None:
            raise ValueError("Unknown audio file.")
        return source

    def _import_paths(self, paths: list[str]) -> dict[str, Any]:
        sources, errors = [], []
        for path in paths:
            try:
                source = self._register(path)
                self._adopt_details(source)
                sources.append(self._info(source))
            except (media.MediaError, OSError) as error:
                errors.append(f"{Path(path).name}: {error}")
        return {"sources": sources, "errors": errors}

    # ----- files dropped on the window (internal) ------------------------

    def _on_drop(self, event: dict[str, Any]) -> None:
        """Handles files dropped on the window (called by pywebview on its own
        thread). Paths are read here and never reach the UI; the outcome is
        pushed to it as a ``audiosphere:drop`` event."""
        files = (event.get("dataTransfer") or {}).get("files") or []
        paths = [f["pywebviewFullPath"] for f in files
                 if isinstance(f, dict) and
                 isinstance(f.get("pywebviewFullPath"), str)]
        if not paths:
            return
        try:
            projects = [p for p in paths if p.lower().endswith(".asproj")]
            if not projects:
                result: dict[str, Any] = {"imported": self._import_paths(paths)}
            else:
                self._require_idle()
                if not self._confirm_discard("Open this project?"):
                    return
                result = {"opened": self._open_file(projects[0])}
        except ValueError as error:
            result = {"error": str(error)}
        if self._window is not None:
            self._window.evaluate_js(
                "window.dispatchEvent(new CustomEvent('audiosphere:drop', "
                f"{{detail: {json.dumps(result)}}}))")

    # ----- API: environment and files ------------------------------------

    def hardware(self) -> dict[str, str]:
        return isolate.hardware()

    def import_audio(self) -> dict[str, Any]:
        """Asks for audio files and registers them. Cancelling imports none."""
        assert self._window is not None
        chosen = self._window.create_file_dialog(webview.FileDialog.OPEN,
                                                 allow_multiple=True,
                                                 file_types=_AUDIO_TYPES)
        return self._import_paths([str(p) for p in chosen or []])

    def get_peaks(self, source_id: str) -> list[float]:
        source = self._source(source_id)
        return media.peaks(source.path, source.info.channels)

    # ----- API: preview --------------------------------------------------

    def set_preview(self, clips: Any, mode: str) -> str:
        """Publishes the timeline for playback and returns the URL that plays
        it. ``mode`` is "processed" (as exported) or "original" (each isolated
        voice swapped back for the file it was made from, for A/B)."""
        if mode not in ("processed", "original"):
            raise ValueError(f"Unknown preview mode {mode!r}.")
        sources = self._sources_snapshot()
        parsed = parse_clips(clips, sources)
        origin = self._origins()
        if mode == "original":
            parsed = [self._to_original(c, origin) for c in parsed]
        else:
            parsed = self._with_dry(parsed, origin)
        return self._preview.publish(parsed, sources)

    def _origins(self) -> dict[str, tuple[str, float]]:
        """isolated source id -> (the source it came from, offset in seconds)."""
        with self._lock:
            return {
                v: (o, self._offset.get(v, 0.0)) for v, o in self._origin.items()
            }

    @staticmethod
    def _to_original(clip: Clip, origin: dict[str, tuple[str, float]]) -> Clip:
        """The same moment of the file an isolated voice was made from."""
        found = origin.get(clip.source)
        if found is None:
            return clip
        source, offset = found
        return replace(clip, source=source, start=clip.start + offset,
                       end=clip.end + offset)

    @staticmethod
    def _with_dry(clips: list[Clip],
                  origin: dict[str, tuple[str, float]]) -> list[Clip]:
        """Points voice clips at the file they were isolated from, for the
        dry/wet mix."""
        return [
            replace(c, dry=origin[c.source][0], dry_offset=origin[c.source][1])
            if c.wet < 1.0 and c.source in origin else c for c in clips
        ]

    def remove_source(self, source_id: str) -> None:
        """Takes a file out of the library. The file on disk is left alone. The
        UI only asks when no clip uses it; a file other files were made from
        stays, because their A/B and dry/wet mix need it."""
        with self._lock:
            if source_id not in self._sources:
                raise ValueError("Unknown audio file.")
            derived = [self._names[v] for v, o in self._origin.items() if o == source_id]
            if derived:
                raise ValueError(f"\"{derived[0]}\" was made from this file. Remove that file first.")
            del self._sources[source_id]
            del self._names[source_id]
            self._tag_lines.pop(source_id, None)
            self._origin.pop(source_id, None)
            self._offset.pop(source_id, None)
            self._parent.pop(source_id, None)
            for child in [c for c, p in self._parent.items() if p == source_id]:
                del self._parent[child]  # its group is gone: it stands alone

    # ----- API: details (title, artist, cover, ...) ----------------------

    @staticmethod
    def _data_url(cover: bytes | None) -> str | None:
        return None if cover is None else "data:image/jpeg;base64," + base64.b64encode(cover).decode("ascii")

    def get_metadata(self) -> dict[str, Any]:
        """The details the exported file gets: ``fields``, ``cover`` (a picture the UI can
        show, or None) and ``from`` (the file they were taken from, if any)."""
        with self._lock:
            fields, cover, origin = dict(self._meta_fields), self._meta_cover, self._meta_from
        return {"fields": fields, "cover": self._data_url(cover), "from": origin}

    def set_metadata(self, fields: Any) -> dict[str, Any]:
        clean = tags.clean_fields(fields)
        with self._lock:
            self._meta_fields, self._meta_auto = clean, False
        return self.get_metadata()

    def choose_cover(self) -> dict[str, Any]:
        """Asks for a picture and makes it the cover (a small JPEG). Cancelling changes nothing."""
        assert self._window is not None
        chosen = _first(self._window.create_file_dialog(webview.FileDialog.OPEN, file_types=_IMAGE_TYPES))
        if chosen is not None:
            try:
                if os.path.getsize(chosen) > _MAX_PICTURE_FILE:
                    raise ValueError("That picture is too large.")
                data = Path(chosen).read_bytes()
            except OSError as error:
                raise ValueError(f"Could not read the picture: {error}") from error
            cover = tags.normalize_cover(data)
            with self._lock:
                self._meta_cover, self._meta_auto = cover, False
        return self.get_metadata()

    def file_details(self, source_id: str) -> dict[str, Any]:
        """The details written in an imported file, and whether they can be changed in the
        file: ``name``, ``fields``, ``cover``, ``writable`` and, if not, ``reason``."""
        source = self._source(source_id)
        if self._info(source)["generated"]:
            raise ValueError("This file was made by AudioSphere. Its exports use the details of the file it was made from.")
        reason = tags.rewritable(source.path)
        return {"name": self._names[source_id], "fields": tags.read_tags(source.path),
                "cover": self._data_url(tags.read_cover(source.path)), "writable": reason is None, "reason": reason}

    def choose_picture(self) -> str | None:
        """Asks for a picture and returns it as a small JPEG the page can show (None if the
        dialog was cancelled). Nothing is changed until the person saves."""
        assert self._window is not None
        chosen = _first(self._window.create_file_dialog(webview.FileDialog.OPEN, file_types=_IMAGE_TYPES))
        if chosen is None:
            return None
        try:
            if os.path.getsize(chosen) > _MAX_PICTURE_FILE:
                raise ValueError("That picture is too large.")
            data = Path(chosen).read_bytes()
        except OSError as error:
            raise ValueError(f"Could not read the picture: {error}") from error
        return self._data_url(tags.normalize_cover(data))

    @staticmethod
    def _cover_choice(cover: Any) -> object:
        """A cover as the page sends it: "keep", None (remove) or a JPEG data URL."""
        if cover == "keep":
            return tags.KEEP
        if cover is None:
            return None
        prefix = "data:image/jpeg;base64,"
        if isinstance(cover, str) and cover.startswith(prefix):
            try:
                data = base64.b64decode(cover[len(prefix):], validate=True)
            except (binascii.Error, ValueError):
                data = b""
            if data[:2] == b"\xff\xd8" and len(data) <= tags.MAX_COVER_BYTES:
                return data
        raise ValueError("The cover picture is not valid.")

    def write_file_details(self, source_id: str, fields: Any, cover: Any = "keep") -> dict[str, Any]:
        """Writes the details into the imported file itself (the audio is not re-encoded).
        Asks first, naming the file. ``cover``: "keep", None to remove it, or a picture from
        ``choose_picture``. Returns ``{"saved": False}`` if declined, else ``{"saved": True,
        "file": <file_details>, "metadata": <the project's details>}``."""
        source = self._source(source_id)
        if self._info(source)["generated"]:
            raise ValueError("Only files you imported can be changed.")
        clean, choice = tags.clean_fields(fields), self._cover_choice(cover)
        reason = tags.rewritable(source.path)
        if reason:
            raise ValueError(reason)
        self._require_idle()
        if self._window is not None and not self._window.create_confirmation_dialog(
                "Change the file?",
                f"This writes the details into the file itself:\n\n{source.path}\n\n"
                "The audio is not changed. Continue?"):
            return {"saved": False}
        tags.write_file(source.path, clean, choice)
        self._remember_details(source)
        with self._lock:
            if self._meta_from == self._names.get(source_id):  # the project's details came from this file: they follow it
                self._meta_fields, self._meta_cover = dict(clean), tags.read_cover(source.path)
        return {"saved": True, "file": self.file_details(source_id), "metadata": self.get_metadata(),
                "source": self._info(source)}

    def use_file_details(self, source_id: str, fields: Any, cover: Any = "keep") -> dict[str, Any]:
        """Makes these details (as edited, with the file's own cover for "keep") the project's,
        which exports write. The file itself is not touched."""
        source = self._source(source_id)
        clean, choice = tags.clean_fields(fields), self._cover_choice(cover)
        picture = tags.read_cover(source.path) if choice is tags.KEEP else choice
        with self._lock:
            self._meta_fields, self._meta_cover, self._meta_from = clean, picture, self._names.get(source_id)
            self._meta_auto = False
        return self.get_metadata()

    @staticmethod
    def _check_markers(raw: Any) -> list[dict[str, Any]]:
        if not isinstance(raw, list) or len(raw) > MAX_MARKERS:
            raise ValueError("The markers are malformed.")
        found: list[dict[str, Any]] = []
        for item in raw:
            time = item.get("time") if isinstance(item, dict) else None
            name = item.get("name", "") if isinstance(item, dict) else None
            if (isinstance(time, bool) or not isinstance(time, (int, float)) or not math.isfinite(time)
                    or not 0 <= time <= 1e6 or not isinstance(name, str) or len(name) > 120):
                raise ValueError("A marker needs a time and a name of at most 120 characters.")
            found.append({"time": round(float(time), 3), "name": name.strip()})
        found.sort(key=lambda m: m["time"])
        return [m for i, m in enumerate(found) if i == 0 or m["time"] - found[i - 1]["time"] >= 0.01]

    def get_markers(self) -> list[dict[str, Any]]:
        """The markers: ``{"time": seconds on the timeline, "name": text}``, in time order."""
        with self._lock:
            return [dict(m) for m in self._markers]

    def set_markers(self, markers: Any) -> list[dict[str, Any]]:
        """Replaces the markers (they become chapters in MP3 and M4A exports)."""
        clean = self._check_markers(markers)
        with self._lock:
            self._markers = clean
        return self.get_markers()

    def remove_cover(self) -> dict[str, Any]:
        with self._lock:
            self._meta_cover, self._meta_auto = None, False
        return self.get_metadata()

    def metadata_from(self, source_id: str) -> dict[str, Any]:
        """Takes a library file's details (or, for a file made by Isolate, those of the file
        it was made from) as the project's."""
        fields, cover = self._tags_for(source_id)
        if not tags.has_details(fields, cover):
            raise ValueError("That file has no title, artist or cover to take.")
        with self._lock:
            self._meta_fields, self._meta_cover = fields, cover
            self._meta_from = self._names.get(source_id)
            self._meta_auto = False
        return self.get_metadata()

    def _tags_for(self, source_id: str) -> tuple[dict[str, str], bytes | None]:
        """The details written in a library file; a file made by Isolate has none of its own
        and uses those of the file it was made from."""
        seen: set[str] = set()
        current: str | None = source_id
        while current is not None and current not in seen:
            seen.add(current)
            with self._lock:
                source = self._sources.get(current)
                parent = self._parent.get(current) or self._origin.get(current)
            if source is not None and not self._info(source)["generated"]:
                fields, cover = tags.read_tags(source.path), tags.read_cover(source.path)
                if tags.has_details(fields, cover):
                    return fields, cover
            current = parent
        return tags.empty_fields(), None

    def _adopt_details(self, source: Source) -> None:
        """A project with no details takes those of the first file imported that has any. Details
        the app took itself (not ones the person set or a saved project brought) are replaced by
        a later file's when that file has more of them (more fields, or a cover), so a file with
        a cover and a comment is not passed over for one with only a title."""
        if self._info(source)["generated"]:
            return
        fields, cover = tags.read_tags(source.path), tags.read_cover(source.path)
        if not tags.has_details(fields, cover):
            return
        with self._lock:
            empty = not tags.has_details(self._meta_fields, self._meta_cover)
            if empty or (self._meta_auto and tags.richness(fields, cover) > tags.richness(self._meta_fields, self._meta_cover)):
                self._meta_fields, self._meta_cover = fields, cover
                self._meta_from, self._meta_auto = self._names.get(source.id), True

    @staticmethod
    def _parse_details(raw: Any) -> tuple[dict[str, str], bytes | None, str | None]:
        """The details a project file holds (a damaged part is left out, not an error)."""
        if not isinstance(raw, dict):
            return tags.empty_fields(), None, None
        try:
            fields = tags.clean_fields(raw.get("fields") or {})
        except ValueError:
            fields = tags.empty_fields()
        cover = None
        if isinstance(raw.get("cover"), str):
            try:
                data = base64.b64decode(raw["cover"], validate=True)
                cover = data if data[:2] == b"\xff\xd8" and len(data) <= tags.MAX_COVER_BYTES else None
            except (binascii.Error, ValueError):
                cover = None
        origin = raw.get("from")
        return fields, cover, origin[:200] if isinstance(origin, str) else None

    def set_group(self, source_id: str, parent_id: str | None) -> None:
        """Puts a library file under another one (a group) or, with ``None``, back
        on its own. Nothing is removed from the library."""
        with self._lock:
            if source_id not in self._sources or (
                    parent_id is not None and parent_id not in self._sources):
                raise ValueError("Unknown audio file.")
            if parent_id is None:
                self._parent.pop(source_id, None)
                return
            walk, seen = parent_id, set()
            while walk is not None and walk not in seen:  # a file cannot sit under itself
                if walk == source_id:
                    raise ValueError("A file cannot be grouped under one of its own members.")
                seen.add(walk)
                walk = self._parent.get(walk)
            self._parent[source_id] = parent_id

    def preview_source(self, source_id: str) -> str:
        """URL that plays one whole audio file, so it can be auditioned from
        the library without putting it on the timeline."""
        source = self._source(source_id)
        clip = Clip(source_id, 0.0, source.info.duration)
        return self._library_preview.publish([clip], {source_id: source})

    def preview_layers(self, layers: Any, duration: float) -> str:
        """URL that plays several whole files together, added up, each starting
        ``offset`` seconds late (``[{"source": id, "offset": seconds}, ...]``) and
        the stream ``duration`` seconds long."""
        if not isinstance(layers, list) or not 1 <= len(layers) <= _MAX_LAYERS:
            raise ValueError(f"Play between 1 and {_MAX_LAYERS} files together.")
        if (isinstance(duration, bool) or not isinstance(duration, (int, float))
                or not 0 < duration <= 24 * 3600):
            raise ValueError("The length to play must be a positive number of seconds.")
        built = []
        sources: dict[str, Source] = {}
        for item in layers:
            if not isinstance(item, dict):
                raise ValueError("Each file to play needs a source and an offset.")
            if not isinstance(item.get("source"), str):
                raise ValueError("Each file to play needs a source and an offset.")
            source = self._source(item["source"])
            offset = item.get("offset", 0.0)
            if (isinstance(offset, bool) or not isinstance(offset, (int, float))
                    or not 0 <= offset <= duration):
                raise ValueError("A file's offset must be between 0 and the length.")
            sources[source.id] = source
            built.append(render.Layer(Clip(source.id, 0.0, source.info.duration), float(offset)))
        return self._layer_preview.publish_layers(built, sources, float(duration))

    # ----- API: jobs -----------------------------------------------------

    def get_job(self, job_id: str) -> dict[str, Any]:
        return self._jobs.get(job_id)

    def get_jobs(self, job_ids: Any) -> list[dict[str, Any]]:
        """The state of several jobs at once (ones this engine does not know are left out)."""
        if not isinstance(job_ids, list):
            raise ValueError("Job ids must be a list.")
        found = []
        for job_id in job_ids:
            try:
                found.append(self._jobs.get(job_id))
            except (ValueError, TypeError):
                pass
        return found

    def cancel_job(self, job_id: str) -> None:
        self._jobs.cancel(job_id)

    def export_presets(self) -> list[dict[str, Any]]:
        return presets.as_dicts()

    def export_audio(self, clips: Any, fmt: str, speed: float = 1.0, options: Any = None) -> str | None:
        """Asks where to save, then renders (``speed`` times faster, same pitch;
        ``options``: loudness in LUFS, mono, bitrate). Returns a job id, or None if
        the user cancelled the dialog."""
        return self._export(clips, fmt, "AudioSphere export", speed, options)

    def export_source(self, source_id: str, fmt: str, speed: float = 1.0, options: Any = None) -> str | None:
        """Exports one whole audio file (for example an isolated voice) without
        putting it on the timeline. Returns like ``export_audio``."""
        source = self._source(source_id)
        clips = [{"source": source_id, "start": 0.0, "end": source.info.duration}]
        return self._export(clips, fmt, self._file_stem(source_id), speed, options, source_id)

    def _file_stem(self, source_id: str) -> str:
        """A library name as a Windows file name: "clip.wav (voice)" -> "clip (voice)"."""
        name = self._names[source_id]
        name = re.sub(r"\.[A-Za-z0-9]{1,5}(?= \()", "", name)  # an extension in the middle
        name = re.sub(r"\.(wav|mp3|flac|m4a|aac|ogg|opus|wma|mp4|mov|mkv|webm)$", "", name, flags=re.I)
        name = re.sub(r'[<>:"/\\|?*]', "_", name).strip(" .")
        return name or "audio"

    def _export(self, clips: Any, fmt: str, filename: str, speed: float, options: Any = None,
                source_id: str | None = None) -> str | None:
        assert self._window is not None
        if fmt not in render.FORMATS:
            raise ValueError(f"Unsupported format {fmt!r}.")
        render.check_speed(speed)
        render.check_options(options)
        parse_clips(clips, self._sources_snapshot())  # fail before the dialog
        path = _first(
            self._window.create_file_dialog(
                webview.FileDialog.SAVE,
                save_filename=f"{filename}.{fmt}",
                file_types=(f"{fmt.upper()} audio (*.{fmt})",)))
        if path is None:
            return None
        if not path.lower().endswith(f".{fmt}"):
            path += f".{fmt}"
        return self._start_export(clips, fmt, path, speed, options, source_id)

    def _sources_snapshot(self) -> dict[str, Source]:
        with self._lock:
            return dict(self._sources)

    def _export_details(self, options: Any, source_id: str | None) -> tuple[dict[str, str], bytes | None]:
        """What to write into an exported file: nothing if the options say so; for the timeline
        the project's details; for one library file its own (or its original's)."""
        if isinstance(options, dict) and options.get("details", True) is False:
            return {}, None
        if source_id is not None:
            return self._tags_for(source_id)
        with self._lock:
            return dict(self._meta_fields), self._meta_cover

    def _chapters(self, options: Any, clips: list[Clip], speed: float, source_id: str | None) -> list[tuple[float, str]]:
        """The markers inside the exported timeline, as chapters of the (faster) result."""
        if source_id is not None or not (isinstance(options, dict) and options.get("chapters")):
            return []
        length = sum(c.duration for c in clips)
        with self._lock:
            marks = [dict(m) for m in self._markers]
        return [(m["time"] / speed, m["name"] or f"Chapter {i + 1}") for i, m in enumerate(marks) if m["time"] < length - 0.05]

    def _start_export(self, clips: Any, fmt: str, path: str, speed: float = 1.0,
                      options: Any = None, source_id: str | None = None) -> str:
        speed = render.check_speed(speed)
        loudness, mono, bitrate = render.check_options(options)
        sources = self._sources_snapshot()
        parsed = self._with_dry(parse_clips(clips, sources), self._origins())
        fields, cover = self._export_details(options, source_id)
        chapters = self._chapters(options, parsed, speed, source_id)

        def work(job):
            render.render(parsed, sources, path, fmt, job, speed, loudness, mono, bitrate, fields, cover, chapters)
            return {"path": path}

        return self._jobs.start("export", work)

    def export_library(self, source_ids: Any, fmt: str, speed: float = 1.0, options: Any = None) -> str | None:
        """Exports each of the given library files, as it is, into a folder the person
        picks (a name already taken there gets a number). Returns a job id, or None
        if the dialog was cancelled. The result is ``{"folder", "done", "failed"}``."""
        assert self._window is not None
        if fmt not in render.FORMATS:
            raise ValueError(f"Unsupported format {fmt!r}.")
        speed = render.check_speed(speed)
        loudness, mono, bitrate = render.check_options(options)
        if not isinstance(source_ids, list) or not source_ids or len(source_ids) > _MAX_LIBRARY_EXPORT:
            raise ValueError("Choose the files to export.")
        wanted = [self._source(source_id) for source_id in dict.fromkeys(source_ids)]
        folder = _first(self._window.create_file_dialog(webview.FileDialog.FOLDER))
        if folder is None:
            return None
        taken: set[str] = set()
        plan = []
        for source in wanted:
            stem = self._file_stem(source.id)
            name, number = stem, 1
            while name.lower() in taken or os.path.exists(os.path.join(folder, f"{name}.{fmt}")):
                number += 1
                name = f"{stem} ({number})"
            taken.add(name.lower())
            plan.append((source, os.path.join(folder, f"{name}.{fmt}"), *self._export_details(options, source.id)))
        origins = self._origins()

        def work(job):
            failed = []
            for index, (source, path, fields, cover) in enumerate(plan):
                clips = self._with_dry(parse_clips(
                    [{"source": source.id, "start": 0.0, "end": source.info.duration}], {source.id: source}), origins)
                try:
                    render.render(clips, {source.id: source}, path, fmt, _Slice(job, index, len(plan)),
                                  speed, loudness, mono, bitrate, fields, cover)
                except (media.MediaError, OSError, ValueError) as error:
                    failed.append({"name": self._names[source.id], "error": str(error)})
            return {"folder": folder, "done": len(plan) - len(failed), "failed": failed}

        return self._jobs.start("export", work)

    def measure_loudness(self, clips: Any, speed: float = 1.0, options: Any = None) -> str:
        """Measures how loud the timeline is as it would be exported. Returns the job
        id; the result is ``{"integrated", "truePeak", "range"}`` (LUFS, dBTP, LU)."""
        speed = render.check_speed(speed)
        _, mono, _ = render.check_options(options)
        sources = self._sources_snapshot()
        parsed = self._with_dry(parse_clips(clips, sources), self._origins())

        def work(job):
            found = render.measure_loudness(parsed, sources, job, speed, mono)
            # -inf (silence) is not JSON: say None
            return {key: (value if value == value and abs(value) != float("inf") else None)
                    for key, value in found.items()}

        return self._jobs.start("measure", work)

    def isolation_methods(self) -> list[dict[str, Any]]:
        """The ways to isolate audio, with what each does, its pros and cons and
        its measured CPU speed, for the UI to show before a person chooses."""
        found = [*methods.METHODS.values(), *custom.scan(self._models_dir)]
        return [method.describe() for method in found]

    def _method(self, method_id: str) -> methods.Method:
        if not method_id.startswith(custom.PREFIX):
            return methods.get(method_id)
        chosen = custom.get(self._models_dir, method_id)
        if chosen.problem:
            raise ValueError(chosen.problem)
        return chosen

    def models_folder(self) -> str:
        """The folder to copy extra isolation models into."""
        return str(self._models_dir)

    def data_folder(self) -> str:
        """The folder holding the history, settings and downloaded files."""
        return str(paths.data_dir())

    def open_data_folder(self) -> None:
        os.startfile(paths.data_dir())  # type: ignore[attr-defined]  # Windows only

    def open_models_folder(self) -> None:
        os.startfile(self._models_dir)  # type: ignore[attr-defined]  # Windows only

    def benchmark_model(self, source_id: str, method: str) -> str:
        """Tests a custom model on a stretch of one library file and saves what
        was measured, with a description written from it. Returns the job id;
        the result is ``{"methods": [...]}`` (the list ``isolation_methods``
        gives)."""
        chosen = self._method(method)
        if not chosen.custom or chosen.model_file is None:
            raise ValueError("Only models you added can be tested.")
        source = self._source(source_id)
        device = self.hardware()["device"]
        model_file = chosen.model_file

        def work(job):
            facts = benchmark.measure(self._separator, self._models_dir, model_file,
                                      source, job, device)
            custom.write(self._models_dir, model_file,
                         benchmark.describe(model_file, facts), facts)
            return {"methods": self.isolation_methods()}

        return self._jobs.start("benchmark", work)

    def description_prompt(self, method: str) -> str:
        """Text to paste into an AI chat so it writes the description of a
        tested custom model (see ``apply_description``)."""
        chosen = self._method(method)
        facts = custom.read_facts(self._models_dir, chosen.model_file or "")
        if not chosen.custom or "secondsPerSecond" not in facts:
            raise ValueError("Test the model first: the prompt carries what the test measured.")
        return benchmark.ai_prompt(chosen.model_file or "", facts)

    def apply_description(self, method: str, reply: str) -> list[dict[str, Any]]:
        """Uses an AI chat's reply as a custom model's description. The
        measured speed stays as measured. Returns the methods list."""
        chosen = self._method(method)
        facts = custom.read_facts(self._models_dir, chosen.model_file or "")
        if not chosen.custom or "secondsPerSecond" not in facts:
            raise ValueError("Test the model first, then paste the description.")
        custom.write(self._models_dir, chosen.model_file or "",
                     benchmark.parse_ai_reply(reply), facts)
        return self.isolation_methods()

    # ----- API: GPU components -------------------------------------------

    def gpu_status(self) -> dict[str, Any]:
        """The graphics card, whether the GPU files are installed and in use, the
        sizes involved and where the downloaded files are."""
        return self._gpu.status()

    def gpu_install(self) -> str:
        """Downloads what is missing, installs the GPU files and tests them; returns
        the job id. Files already in the downloads folder are used, not fetched."""
        if self._jobs.active("download"):
            raise ValueError("The GPU files are already being installed.")
        return self._jobs.start("download", lambda job: {"found": self._gpu.install(job)})

    def gpu_set_enabled(self, enabled: bool) -> None:
        """Use the GPU files (or not) from the next start."""
        gpu.save_settings(useGpu=bool(enabled))

    def gpu_remove(self) -> None:
        """Deletes the installed GPU files (the downloaded wheels stay)."""
        self._gpu.remove()

    def gpu_delete_downloads(self) -> None:
        self._gpu.delete_downloads()

    def restart_app(self) -> None:
        """Starts AudioSphere again and closes this window (GPU changes apply at
        start-up). Unsaved edits are lost, so the UI asks first."""
        self._require_idle()
        command = ([sys.executable] if getattr(sys, "frozen", False)
                   else [sys.executable, "-m", "audiosphere"])
        # the packaged program must not inherit this copy's start-up state
        subprocess.Popen(command, close_fds=True, creationflags=media.NO_WINDOW,
                         env={**os.environ, "PYINSTALLER_RESET_ENVIRONMENT": "1"})
        self._dirty = False  # the automatic copy brings the work back; no question
        if self._window is not None:
            self._window.destroy()

    def open_gpu_downloads(self) -> None:
        self._gpu.downloads.mkdir(parents=True, exist_ok=True)
        os.startfile(self._gpu.downloads)  # type: ignore[attr-defined]  # Windows only

    def _run_method(self, method: methods.Method, source: Source, voice_path: str,
                    background_path: str, job, start: float = 0.0,
                    end: float | None = None) -> None:
        if method.model_file is None:
            self._isolator.run(source, voice_path, background_path, job, start, end)
        else:
            self._separator.run(method.model_file, source, voice_path,
                                background_path, job, start, end)

    def _output_stem(self, source: Source) -> str:
        """A file name stem no other result has, even for the same file made twice in
        the same second (two methods compared): the second would otherwise reuse the first."""
        with self._lock:
            self._made += 1
            number = self._made
        return f"{Path(source.path).stem}-{source.id}-{int(time.time())}-{number}"

    @staticmethod
    def _labels(chosen: methods.Method, compare: bool) -> tuple[str, str]:
        """The words in the names of the two files a method makes. When several methods are
        compared they carry the method's short name, so the results can be told apart."""
        tag = f" \u00b7 {chosen.short or chosen.name}" if compare else ""
        return f"{chosen.outputs[0]}{tag}", f"{chosen.outputs[1]}{tag}"

    def isolate(self, source_id: str, method: str = methods.CLEAN_VOICE, compare: bool = False) -> str:
        """Starts isolation of one source with the chosen method; returns the
        job id. The job's result holds the new ``voice`` (the wanted part) and
        ``background`` (what was removed) sources."""
        chosen = self._method(method)
        source = self._source(source_id)
        name = self._names[source_id]
        stem = self._output_stem(source)
        voice_path = str(isolated_dir() / f"{stem}.voice.wav")
        background_path = str(isolated_dir() / f"{stem}.background.wav")

        def work(job):
            self._run_method(chosen, source, voice_path, background_path, job)
            kept_label, removed_label = self._labels(chosen, compare)
            voice = self._register(voice_path, f"{name} ({kept_label})")
            background = self._register(background_path, f"{name} ({removed_label})")
            with self._lock:
                self._origin[voice.id] = source_id
                self._parent[voice.id] = self._parent[background.id] = source_id
            return {
                "voice": self._info(voice),
                "background": self._info(background),
            }

        return self._jobs.start("isolate", work)

    def combine_clips(self, clips: Any) -> str:
        """Renders the given clips, in order, into one new audio file (exactly
        what they sound like on the timeline) and adds it to the library. Returns
        the job id; the result is ``{"source": ...}``."""
        sources = self._sources_snapshot()
        parsed = self._with_dry(parse_clips(clips, sources), self._origins())
        if len(parsed) < 2:
            raise ValueError("Select at least two clips to combine.")
        path = str(combined_dir() / f"combined-{int(time.time())}-{len(parsed)}.wav")

        def work(job):
            render.render(parsed, sources, path, "wav32f", job)
            with self._lock:
                self._combined += 1
                number = self._combined
            source = self._register(path, f"Combined {number}")
            return {"source": self._info(source)}

        return self._jobs.start("combine", work)

    def isolate_parts(self, parts: Any, method: str = methods.CLEAN_VOICE, compare: bool = False) -> str:
        """Isolates just the given ranges (``[{source, start, end}, ...]``,
        seconds) instead of whole files, so a part of a recording can be cleaned
        without cutting it out and re-importing it. Returns the job id; the
        result is ``{"parts": [{"voice": ..., "background": ...}, ...]}`` in the
        same order."""
        chosen = self._method(method)
        sources = self._sources_snapshot()
        wanted = parse_clips(parts, sources)
        if len(wanted) > _MAX_PARTS:
            raise ValueError(f"Isolate at most {_MAX_PARTS} parts at a time.")

        def work(job):
            made = []
            for index, part in enumerate(wanted):
                source = sources[part.source]
                name = re.sub(r"\.[A-Za-z0-9]{1,5}(?= |$)", "",
                              self._names[part.source], count=1)
                label = f"{name} [{_clock(part.start)}\u2013{_clock(part.end)}]"
                stem = f"{self._output_stem(source)}-{index}"
                voice_path = str(isolated_dir() / f"{stem}.voice.wav")
                background_path = str(isolated_dir() / f"{stem}.background.wav")
                self._run_method(chosen, source, voice_path, background_path,
                                 _Slice(job, index, len(wanted)), part.start,
                                 part.end)
                kept_label, removed_label = self._labels(chosen, compare)
                voice = self._register(voice_path, f"{label} ({kept_label})")
                background = self._register(background_path, f"{label} ({removed_label})")
                with self._lock:
                    # a part of an isolated voice still compares with the true
                    # original
                    base = self._origin.get(part.source)
                    self._origin[voice.id] = base or part.source
                    self._parent[voice.id] = self._parent[background.id] = part.source
                    self._offset[voice.id] = (
                        self._offset.get(part.source, 0.0) +
                        part.start if base else part.start)
                made.append({
                    "voice": self._info(voice),
                    "background": self._info(background),
                })
            return {"parts": made}

        return self._jobs.start("isolate", work)

    # ----- API: projects and their history -------------------------------
    # A project is a history entry: opening one and editing keeps updating that
    # same entry. "Save" also writes a .asproj file and links it to the entry;
    # opening that file later continues the entry.

    def get_prefs(self) -> dict[str, Any]:
        return prefs.get_prefs()

    def set_prefs(self, changes: Any) -> dict[str, Any]:
        return prefs.set_prefs(changes)

    def set_dirty(self, dirty: bool) -> None:
        """The UI says whether the timeline has edits that are not in a saved file
        (used for the close and open warnings when autosave is off)."""
        self._dirty = bool(dirty)

    def autosave(self, clips: Any) -> None:
        """Updates this project's history entry (creating it on the first call)."""
        if prefs.get_prefs()["autosave"]:
            self._write_entry(clips, dirty=True)

    _KEEP = object()

    def _write_entry(self, clips: Any, dirty: bool, saved_path: Any = _KEEP) -> None:
        if self._session is None:
            self._session = new_id()
        if saved_path is self._KEEP:
            try:
                saved_path = self._history.read(self._session).get("savedPath")
            except ValueError:
                saved_path = None
        sources = self._sources_snapshot()
        document = self._document(clips, sources, title=self._title(sources),
                                  savedPath=saved_path, dirty=dirty, offered=False)
        self._history.write(self._session, document)
        self._history.prune(prefs.get_prefs()["historyLimit"], protect=self._session)

    def history(self) -> list[dict[str, Any]]:
        """The projects, newest first: ``id``, ``title`` (the first file imported),
        ``modified`` (seconds since 1970), ``dirty`` (edits not in its saved file),
        ``saved`` and ``file`` (the saved file's name, if any)."""
        self._history.migrate_old()
        return [{k: v for k, v in e.items() if k != "offered"} for e in self._history.entries()]

    def recovery_info(self) -> dict[str, Any] | None:
        """The project to offer at start-up: the newest one, if it was left with
        unsaved edits. Each project is offered once."""
        self._history.migrate_old()
        entries = self._history.entries()
        if not entries or not entries[0]["dirty"] or entries[0]["offered"]:
            return None
        self._history.update(entries[0]["id"], offered=True)
        return {k: v for k, v in entries[0].items() if k != "offered"}

    def open_history(self, history_id: str) -> dict[str, Any] | None:
        """Opens a project from the history and carries on with it (same result as
        ``open_project``, plus ``dirty``). ``None`` if the person declined."""
        self._history.read(history_id)  # fails for an unknown or damaged entry
        self._require_idle()
        if not self._confirm_discard("Open this project?"):
            return None
        return self._open_entry(history_id)

    def _open_entry(self, entry_id: str) -> dict[str, Any]:
        dirty = self._history.read(entry_id)["dirty"] is True

        def adopt(result: dict[str, Any]) -> dict[str, Any]:
            self._session = entry_id
            self._history.update(entry_id, offered=True)
            return {**result, "dirty": dirty}

        return self._read_project(str(self._history.path_of(entry_id)), adopt)

    def delete_history(self, history_id: str) -> None:
        """Deletes a project's autosaved copy (its saved file and audio stay)."""
        self._history.delete(history_id)
        if self._session == history_id:
            self._session = None

    def clear_history(self) -> None:
        self._history.clear()
        self._session = None

    def new_project(self) -> bool:
        """Empties the library for a fresh project. False if the person declined."""
        self._require_idle()
        if not self._confirm_discard("Start a new project?"):
            return False
        with self._lock:
            self._sources, self._names = {}, {}
            self._origin, self._offset, self._parent = {}, {}, {}
            self._next_id = 1
            self._meta_fields, self._meta_cover, self._meta_from = tags.empty_fields(), None, None
            self._meta_auto = False
            self._markers = []
            self._tag_lines = {}
        self._session, self._dirty = None, False
        return True

    def save_project(self, clips: Any) -> str | None:
        assert self._window is not None
        parse_clips(clips, self._sources_snapshot())
        path = _first(
            self._window.create_file_dialog(
                webview.FileDialog.SAVE,
                save_filename="Untitled.asproj",
                file_types=_PROJECT_TYPES))
        if path is None:
            return None
        if not path.lower().endswith(".asproj"):
            path += ".asproj"
        self._write_project(clips, path)
        # the project's entry follows the file (an existing one for this file is reused)
        self._session = self._history.find(path) or self._session
        self._write_entry(clips, dirty=False, saved_path=os.path.abspath(path))
        return path

    def _title(self, sources: dict[str, Source]) -> str:
        """The file the work began with: the first imported one (else the first)."""
        ordered = sorted(sources.values(), key=lambda s: int(s.id[1:]))
        imported = [s for s in ordered if not self._info(s)["generated"]]
        chosen = (imported or ordered or [None])[0]
        return self._names[chosen.id] if chosen else "Untitled"

    def _document(self, clips: Any, sources: dict[str, Source], **extra: Any) -> dict[str, Any]:
        parse_clips(clips, sources)
        return {
            **extra,
            "version": PROJECT_VERSION,
            "sources": [{
                "id": s.id,
                "path": s.path,
                "name": self._names[s.id],
                "origin": self._origin.get(s.id),
                "madeFrom": self._parent.get(s.id) if self._parent.get(s.id) in sources else None,
                "originOffset": self._offset.get(s.id, 0.0),
            } for s in sources.values()],
            "clips": clips,
            "metadata": {
                "fields": dict(self._meta_fields),
                "cover": base64.b64encode(self._meta_cover).decode("ascii") if self._meta_cover else None,
                "from": self._meta_from,
            },
            "markers": [dict(m) for m in self._markers],
        }

    def _write_project(self, clips: Any, path: str) -> None:
        document = self._document(clips, self._sources_snapshot())
        temporary = path + ".part"
        try:
            Path(temporary).write_text(json.dumps(document, indent=1),
                                       encoding="utf-8")
            os.replace(temporary, path)
        finally:
            if os.path.exists(temporary):
                os.unlink(temporary)

    def open_project(self) -> dict[str, Any] | None:
        assert self._window is not None
        self._require_idle()
        if not self._confirm_discard("Open another project?"):
            return None
        path = _first(
            self._window.create_file_dialog(webview.FileDialog.OPEN,
                                            file_types=_PROJECT_TYPES))
        return None if path is None else self._open_file(path)

    def _open_file(self, path: str) -> dict[str, Any]:
        """Opens a saved project file and carries on in its history entry. If that
        entry has newer unsaved edits, those are opened instead (and the result says so)."""
        path = os.path.abspath(path)
        entry = self._history.find(path)
        if entry is not None and self._history.read(entry)["dirty"] is True:
            opened = self._open_entry(entry)
            if "sources" in opened:
                opened["note"] = "Opened your autosaved changes, which are newer than the saved file."
            return opened

        def adopt(result: dict[str, Any]) -> dict[str, Any]:
            self._session = self._history.find(path)
            self._write_entry(result["clips"], dirty=False, saved_path=path)
            return {**result, "dirty": False}

        return self._read_project(path, adopt)

    def _read_project(self, path: str, adopt: Any = None) -> dict[str, Any]:
        try:
            document = json.loads(Path(path).read_text(encoding="utf-8"))
        except (OSError, ValueError) as error:
            raise ValueError(f"Could not read the project: {error}") from error
        if (not isinstance(document, dict) or
                document.get("version") != PROJECT_VERSION):
            raise ValueError("This is not a supported AudioSphere project.")
        entries = document.get("sources")
        if not isinstance(entries, list) or not all(
                isinstance(e, dict) and isinstance(e.get("path"), str) and
                isinstance(e.get("id"), str) for e in entries):
            raise ValueError("The project's audio file list is malformed.")
        for entry in entries:
            if _SOURCE_ID.match(entry["id"]) is None:
                raise ValueError(f"Invalid source id {entry['id']!r}.")
        return self._open_document(document, {}, adopt)

    def relink(self, source_id: str) -> dict[str, Any]:
        """Asks for the new location of a file the project being opened could
        not find. Files that sat in the same folder are found beside it. Returns
        what ``open_project`` returns: the project, or the files still missing."""
        assert self._window is not None
        pending = self._pending
        if pending is None:
            raise ValueError("No project is waiting for its missing files.")
        document, moved, adopt = pending
        if not any(e["id"] == source_id for e in document["sources"]):
            raise ValueError("Unknown audio file.")
        chosen = _first(
            self._window.create_file_dialog(webview.FileDialog.OPEN,
                                            file_types=_AUDIO_TYPES))
        if chosen is not None:
            moved = {**moved, source_id: chosen}
            beside = Path(chosen).parent
            for other in document["sources"]:
                if other["id"] in moved or os.path.exists(other["path"]):
                    continue
                candidate = beside / Path(other["path"]).name
                if candidate.is_file():
                    moved[other["id"]] = str(candidate)
        return self._open_document(document, moved, adopt)

    def _open_document(self, document: dict[str, Any], moved: dict[str, str],
                       adopt: Any = None) -> dict[str, Any]:
        """Loads a project whose source list is well-formed. ``moved`` maps
        source ids to paths the user located instead of the saved ones. If
        files are still missing nothing is loaded: they are returned, and the
        document waits for ``relink``."""
        missing, loaded = [], []
        for entry in document["sources"]:
            file = moved.get(entry["id"], entry["path"])
            name, origin = entry.get("name"), entry.get("origin")
            # projects saved before groups existed: a voice sits in the group of its original
            made_from = entry["madeFrom"] if "madeFrom" in entry else origin
            offset = entry.get("originOffset")
            offset = float(offset) if isinstance(offset, (int, float)) and \
                not isinstance(offset, bool) and offset >= 0 and \
                offset == offset and offset != float("inf") else 0.0
            name = name if isinstance(name, str) else None
            try:
                info = media.probe(file)
            except (media.MediaError, OSError):
                missing.append({
                    "id": entry["id"],
                    "name": name or Path(entry["path"]).name
                })
                continue
            loaded.append((entry["id"], os.path.abspath(file), info, name,
                           origin if isinstance(origin, str) else None,
                           offset, made_from if isinstance(made_from, str) else None))
        if missing:
            self._pending = (document, moved, adopt)
            return {"missing": missing}
        self._pending = None

        # Validate before touching the registry: a bad project changes nothing.
        staged = {}
        origins = {}
        highest = 0
        offsets = {}
        parents = {}
        for source_id, source_path, info, name, origin, offset, made_from in loaded:
            if made_from is not None:
                parents[source_id] = made_from
            highest = max(highest, int(source_id[1:]))  # ids are "s<number>"
            staged[source_id] = (Source(source_id, source_path, info),
                                 name or Path(source_path).name)
            if origin is not None:
                origins[source_id] = origin
                offsets[source_id] = offset
        # An origin that points at a source the project no longer has is dropped.
        origins = {v: o for v, o in origins.items() if o in staged}
        parents = {c: p for c, p in parents.items() if p in staged}
        clips = document.get("clips")
        parse_clips(clips, {i: s for i, (s, _) in staged.items()})
        details = self._parse_details(document.get("metadata"))
        try:
            markers = self._check_markers(document.get("markers", []))
        except ValueError:
            markers = []  # a damaged list does not stop the project opening

        with self._lock:
            self._sources = {i: s for i, (s, _) in staged.items()}
            self._names = {i: n for i, (_, n) in staged.items()}
            self._origin = origins
            self._parent = parents
            self._meta_fields, self._meta_cover, self._meta_from = details
            self._meta_auto = False
            self._markers = markers
            self._tag_lines = {}
            self._offset = {v: o for v, o in offsets.items() if v in origins}
            self._next_id = highest + 1
        with ThreadPoolExecutor(max_workers=4) as pool:  # one ffprobe per file: not one after the other
            list(pool.map(self._remember_details, [source for source, _ in staged.values()]))
        for source, _ in staged.values():  # a project saved without details takes those of its files
            self._adopt_details(source)
        loaded_project = {
            "sources": [self._info(s) for s, _ in staged.values()],
            "clips": clips,
            "markers": [dict(m) for m in markers],
        }
        return adopt(loaded_project) if adopt else loaded_project
