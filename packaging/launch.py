"""Entry point of the packaged app. Everything else is in ``audiosphere.cli``,
which ships as plain files next to the program, so an update does not rebuild
the program."""

import multiprocessing
import sys

if __name__ == "__main__":
    multiprocessing.freeze_support()  # numba/torch may spawn workers
    from audiosphere.cli import main

    sys.exit(main(sys.argv))
