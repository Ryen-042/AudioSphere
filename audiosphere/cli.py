"""What the packaged app does when started: use the GPU files if they are
installed, then run a command-line check or open the window."""

from __future__ import annotations

import json
import os
import sys
from pathlib import Path

from audiosphere import gpu


def main(argv: list[str]) -> int:
    probing = argv[1:2] == ["--gpu-probe"]
    # before anything imports torch (the install's test run asks for the files
    # in a given folder even though they are not marked as working yet)
    root = os.environ.get("AUDIOSPHERE_GPU_ROOT")
    gpu.activate(force=probing, root=Path(root) if root else None)
    if probing:
        # the packaged program has no console, so the answer goes to a file
        try:
            found, code = gpu.probe(), 0
        except Exception as error:  # pylint: disable=broad-exception-caught
            found, code = {"error": f"{type(error).__name__}: {error}"}, 1
        text = json.dumps(found)
        if len(argv) > 2:
            Path(argv[2]).write_text(text, "utf-8")
        else:
            print(text)
        return code
    if len(argv) == 4 and argv[1] == "--self-test":
        from audiosphere.selftest import run  # pylint: disable=import-outside-toplevel

        return run(argv[2], argv[3])
    from audiosphere.app import main as run_app  # pylint: disable=import-outside-toplevel

    run_app()
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
