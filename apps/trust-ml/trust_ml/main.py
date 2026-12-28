"""Runs the service on a Unix socket in Consent Layer's key directory.

Nobody but you can open that directory, so no other user and no web page can ask the service, or put
another one in its place. It has no network port.
"""

import os
import signal
import socket
import stat
import sys
from pathlib import Path

import uvicorn

from trust_ml.app import app

SOCKET = "trust-model.sock"


def key_directory() -> Path:
    """As in core `secrets.ts`: XDG_CONFIG_HOME counts only if it is a full path."""
    base = os.environ.get("XDG_CONFIG_HOME", "")
    config = Path(base) if base.startswith("/") else Path.home() / ".config"
    return config / "consent-layer"


def listen(directory: Path) -> socket.socket:
    """Stops with a message if somebody else could reach the socket, or if it is in use."""
    try:
        found = directory.lstat()
    except FileNotFoundError:
        sys.exit("The key directory is missing. Run pnpm consent:setup.")
    if (
        not stat.S_ISDIR(found.st_mode)
        or found.st_uid != os.getuid()
        or stat.S_IMODE(found.st_mode) & 0o077
    ):
        sys.exit("The key directory must be yours, and closed to others. Run pnpm consent:doctor.")
    path = directory / SOCKET
    listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        left = path.lstat()
    except FileNotFoundError:
        pass
    else:
        if not stat.S_ISSOCK(left.st_mode):
            sys.exit(f"{SOCKET} in the key directory is not a socket. Look at it, then remove it.")
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as probe:
            if probe.connect_ex(str(path)) == 0:
                sys.exit("The trust model runs already.")
        # Left over from a run that was killed.
        path.unlink()
    before = os.umask(0o177)
    try:
        listener.bind(str(path))
        # At once: a second start takes a socket that nobody listens on for a leftover.
        listener.listen(16)
    finally:
        os.umask(before)
    return listener


def main() -> None:
    directory = key_directory()
    listener = listen(directory)
    # uvicorn stops, then sends itself the signal again: end normally then, and tidy up.
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    signal.signal(signal.SIGINT, lambda *_: sys.exit(130))
    print("The trust model runs. Stop it with Ctrl-C.", flush=True)
    try:
        # A request holds numbers and flags about your decisions: none of them is logged.
        uvicorn.Server(
            uvicorn.Config(app, access_log=False, log_level="warning", limit_concurrency=8)
        ).run(sockets=[listener])
    finally:
        (directory / SOCKET).unlink(missing_ok=True)


if __name__ == "__main__":
    main()
