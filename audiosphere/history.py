"""Autosaved projects: one file per project in the data folder's ``history`` folder.

An entry is a project document (the same format as a saved ``.asproj``) with a few
extra fields: ``title`` (the first file imported), ``savedPath`` (the ``.asproj``
file it was saved to, if any), ``dirty`` (it has edits that are not in that file)
and ``offered`` (the start-up offer was already made for it). Opening an entry and
editing it updates that same entry; nothing here deletes an entry except an
explicit delete and the limit on how many are kept.
"""

from __future__ import annotations

import json
import os
import re
import secrets
import time
from pathlib import Path
from typing import Any

from audiosphere import paths

_ID = re.compile("^[0-9]{8}-[0-9]{6}-[0-9a-f]{6}$")


def new_id() -> str:
    return f"{time.strftime('%Y%m%d-%H%M%S')}-{secrets.token_hex(3)}"


def _same(a: str, b: str) -> bool:
    return os.path.normcase(os.path.abspath(a)) == os.path.normcase(os.path.abspath(b))


class History:
    def path_of(self, entry_id: str) -> Path:
        if not isinstance(entry_id, str) or _ID.match(entry_id) is None:
            raise ValueError("Unknown history entry.")
        return paths.history_dir() / f"{entry_id}.asproj"

    def read(self, entry_id: str) -> dict[str, Any]:
        path = self.path_of(entry_id)
        try:
            document = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError) as error:
            raise ValueError("That history entry can no longer be read.") from error
        if not isinstance(document, dict):
            raise ValueError("That history entry can no longer be read.")
        if "dirty" not in document:  # written by an earlier version: "clean" meant not dirty
            document["dirty"] = document.get("clean") is not True
        return document

    def write(self, entry_id: str, document: dict[str, Any]) -> None:
        path = self.path_of(entry_id)
        temporary = path.with_name(path.name + ".part")
        try:
            temporary.write_text(json.dumps(document, indent=1), encoding="utf-8")
            os.replace(temporary, path)
        finally:
            temporary.unlink(missing_ok=True)

    def update(self, entry_id: str, **fields: Any) -> None:
        """Changes top-level fields without changing when the entry was last edited."""
        path = self.path_of(entry_id)
        try:
            stat = path.stat()
            document = self.read(entry_id)
            document.update(fields)
            self.write(entry_id, document)
            os.utime(path, (stat.st_atime, stat.st_mtime))
        except (OSError, ValueError):
            pass

    def delete(self, entry_id: str) -> None:
        self.path_of(entry_id).unlink(missing_ok=True)

    def clear(self) -> None:
        for path in paths.history_dir().glob("*.asproj"):
            path.unlink(missing_ok=True)

    def _ids(self) -> list[str]:
        """Entry ids, newest first."""
        found = []
        for path in paths.history_dir().glob("*.asproj"):
            if _ID.match(path.stem):
                try:
                    found.append((path.stat().st_mtime, path.stem))
                except OSError:
                    pass
        return [entry_id for _, entry_id in sorted(found, reverse=True)]

    def entries(self) -> list[dict[str, Any]]:
        """Newest first: what the UI lists (never a file path)."""
        listed = []
        for entry_id in self._ids():
            try:
                document = self.read(entry_id)
                modified = self.path_of(entry_id).stat().st_mtime
            except (OSError, ValueError):
                continue
            title, saved = document.get("title"), document.get("savedPath")
            listed.append({
                "id": entry_id,
                "title": title if isinstance(title, str) and title else "Untitled",
                "modified": modified,
                "dirty": document["dirty"] is True,
                "offered": document.get("offered") is True,
                "saved": isinstance(saved, str),
                "file": Path(saved).stem if isinstance(saved, str) else None,
            })
        return listed

    def find(self, saved_path: str) -> str | None:
        """The entry that was saved to this ``.asproj`` file, if any."""
        for entry_id in self._ids():
            try:
                saved = self.read(entry_id).get("savedPath")
            except ValueError:
                continue
            if isinstance(saved, str) and _same(saved, saved_path):
                return entry_id
        return None

    def prune(self, keep: int, protect: str | None = None) -> None:
        """Deletes the oldest entries beyond ``keep`` (never ``protect``)."""
        for entry_id in self._ids()[keep:]:
            if entry_id != protect:
                self.delete(entry_id)

    def migrate_old(self) -> None:
        """Older versions kept one ``recovery.asproj``: it becomes an entry."""
        old = paths.recovery_file()
        if old.is_file():
            stamp = time.strftime("%Y%m%d-%H%M%S", time.localtime(old.stat().st_mtime))
            os.replace(old, paths.history_dir() / f"{stamp}-{secrets.token_hex(3)}.asproj")
