"""Load the offline network guard before any test runs. pytest puts test/fixtures on sys.path (pyproject.toml).

Also apply deploy/maibot_patches.py to the MaiBot copy in this container, so the core gate tests the patched code
that runs in the deployment. Each test container starts from the image again, so this never piles up.
"""

import importlib.util
import os
from pathlib import Path

import netguard  # noqa: F401  # pylint: disable=unused-import

_spec = importlib.util.spec_from_file_location(
    "maibot_patches", Path(__file__).resolve().parents[2] / "deploy" / "maibot_patches.py"
)
assert _spec is not None
assert _spec.loader is not None
_patches = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_patches)
_patches.patch(Path(os.environ.get("MAIBOT_ROOT", "/opt/MaiBot")))
