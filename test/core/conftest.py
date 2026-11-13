"""Load the offline network guard before any test runs. pytest puts test/fixtures on sys.path (pyproject.toml)."""

import netguard  # noqa: F401  # pylint: disable=unused-import
