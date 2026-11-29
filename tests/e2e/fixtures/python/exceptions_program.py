"""
Python program with an uncaught exception for E2E debugging tests.

Usage:
    python -m debugpy --listen 5678 --wait-for-client exceptions_program.py
"""

import time


def boom() -> None:
    """Raise an uncaught ValueError for exception breakpoint tests."""
    raise ValueError("boom: uncaught exception")


def main():
    print("Python exceptions_program started", flush=True)

    # Long enough delay so the debugger can attach and configure the
    # uncaught-exception filter before the exception fires.
    time.sleep(2.0)
    boom()


if __name__ == "__main__":
    main()
