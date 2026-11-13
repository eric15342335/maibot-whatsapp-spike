"""deploy/compose.yml: both services rotate their Docker json-file logs, so `docker logs` cannot fill the disk."""

import re
from pathlib import Path

COMPOSE = Path(__file__).resolve().parents[2] / "deploy" / "compose.yml"
LOGGING = re.compile(
    r'^ {4}logging:\n {6}driver: json-file\n {6}options:\n {8}max-size: "10m"\n {8}max-file: "5"$',
    re.MULTILINE,
)


def service_blocks() -> dict[str, str]:
    """Split the services section into name -> text, using the two-space indent of the file."""
    text = COMPOSE.read_text(encoding="utf-8")
    section = text.split("\nservices:\n", 1)[1].split("\nvolumes:\n", 1)[0]
    parts = re.split(r"^ {2}(\w+):\n", section, flags=re.MULTILINE)
    return dict(zip(parts[1::2], parts[2::2], strict=True))


def test_both_services_are_found() -> None:
    assert sorted(service_blocks()) == ["adapter", "maibot"]


def test_each_service_rotates_json_file_logs() -> None:
    for name, block in service_blocks().items():
        assert LOGGING.search(block), f"service {name} lacks the json-file rotation options"
