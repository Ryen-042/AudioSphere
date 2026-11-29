"""Desktop shell: a native WebView2 window hosting the UI."""

from __future__ import annotations

import os

import webview
from webview.dom import DOMEventHandler

from audiosphere.api import Api
from audiosphere.paths import resource_dir

UI_DIST = resource_dir() / "ui" / "dist" / "index.html"


def main() -> None:
    dev_url = os.environ.get("AUDIOSPHERE_DEV_URL")  # e.g. the Vite dev server
    if not dev_url and not UI_DIST.exists():
        raise SystemExit(f"UI not built: {UI_DIST} is missing. "
                         "Run `npm run build` in ui/.")
    api = Api()
    window = webview.create_window(
        "AudioSphere",
        url=dev_url or str(UI_DIST),
        js_api=api,
        width=1360,
        height=860,
        min_size=(980, 620),
        background_color="#14161a",
    )
    api._attach(window)  # pylint: disable=protected-access

    def accept_drops() -> None:
        # The page must exist before its document can be given a handler. The
        # handler runs in Python, so dropped paths never pass through the UI.
        window.dom.document.events.drop += DOMEventHandler(
            api._on_drop, prevent_default=True)  # pylint: disable=protected-access

    window.events.loaded += accept_drops
    window.events.closing += api._on_closing  # pylint: disable=protected-access
    # The UI is served over local http: module scripts do not load from file://.
    webview.start(http_server=True, debug=bool(dev_url))


if __name__ == "__main__":
    main()
