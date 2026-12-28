import os
import stat
import subprocess
import sys
import time
from collections.abc import Iterator
from pathlib import Path

import httpx
import pytest

from tests.test_model import CALL, colleagues
from trust_ml.main import SOCKET, key_directory, listen


@pytest.fixture
def home(tmp_path: Path) -> Path:
    keys = tmp_path / "consent-layer"
    keys.mkdir(mode=0o700)
    return keys


@pytest.fixture
def service(home: Path) -> Iterator[subprocess.Popen[str]]:
    process = subprocess.Popen(
        [sys.executable, "-m", "trust_ml.main"],
        env={**os.environ, "XDG_CONFIG_HOME": str(home.parent)},
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    )
    until = time.monotonic() + 20
    while not (home / SOCKET).exists():
        assert process.poll() is None, process.communicate()[0]
        assert time.monotonic() < until
        time.sleep(0.05)
    yield process
    process.terminate()
    process.communicate(timeout=20)


def client(home: Path) -> httpx.Client:
    return httpx.Client(
        transport=httpx.HTTPTransport(uds=str(home / SOCKET), retries=5), base_url="http://model"
    )


def body() -> dict[str, object]:
    return {"history": [it.model_dump() for it in colleagues(40)], "call": CALL.model_dump()}


def test_answers_on_its_socket_and_says_nothing_about_your_calls(
    home: Path, service: subprocess.Popen[str]
) -> None:
    assert stat.S_IMODE((home / SOCKET).lstat().st_mode) == 0o600
    with client(home) as http:
        assert http.get("/health").json() == {"ok": True}
        answer = http.post("/predict", json=body())
        assert answer.status_code == 200
        assert set(answer.json()) == {"p_approve", "uncertainty"}
        wrong = http.post("/predict", json={**body(), "email": "sam@example.com"})
        assert wrong.status_code == 422
        for path in ("/docs", "/openapi.json"):
            assert http.get(path).status_code == 404
    service.terminate()
    said = service.communicate(timeout=20)[0]
    assert said == "The trust model runs. Stop it with Ctrl-C.\n"
    assert not (home / SOCKET).exists()


def test_a_second_one_stops_and_a_killed_one_leaves_no_trouble(
    home: Path, service: subprocess.Popen[str]
) -> None:
    with pytest.raises(SystemExit, match="runs already"):
        listen(home)
    service.kill()
    service.wait()
    assert (home / SOCKET).exists()
    listen(home).close()


@pytest.mark.usefixtures("home")
def test_refuses_a_directory_that_others_can_open(home: Path) -> None:
    home.chmod(0o750)
    with pytest.raises(SystemExit, match="closed to others"):
        listen(home)
    home.chmod(0o700)
    link = home.parent / "link"
    link.symlink_to(home)
    with pytest.raises(SystemExit, match="must be yours"):
        listen(link)
    with pytest.raises(SystemExit, match="consent:setup"):
        listen(home / "missing")
    (home / SOCKET).write_text("mine")
    with pytest.raises(SystemExit, match="not a socket"):
        listen(home)
    assert (home / SOCKET).read_text() == "mine"


def test_the_key_directory_is_the_one_of_the_other_programs(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("HOME", "/home/you")
    for value, expected in (
        ("/etc", "/etc/consent-layer"),
        ("relative", "/home/you/.config/consent-layer"),
        ("", "/home/you/.config/consent-layer"),
    ):
        monkeypatch.setenv("XDG_CONFIG_HOME", value)
        assert key_directory() == Path(expected)


def test_a_socket_address_can_be_too_long(tmp_path: Path) -> None:
    long = tmp_path / ("x" * 120)
    long.mkdir(mode=0o700)
    with pytest.raises((OSError, SystemExit)):
        listen(long)
