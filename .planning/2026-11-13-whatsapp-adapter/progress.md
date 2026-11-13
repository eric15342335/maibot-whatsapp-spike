# Progress Log

## Session: 2026-11-13

### Phase 1: Reproduce baseline
- **Status:** complete
- Tried WSL Debian (no python3-venv) → user chose Docker. Removed ~/mws in WSL + WSL artifacts.
- WSL attempt overwrote spike logs; regenerated in Docker, later deleted with the spike.
- Upstream pins == upstream HEAD on 2026-11-13 (MaiBot 03347c9, Baileys 81345be).

### Phases 2-4: Contracts, implementation, tests
- **Status:** complete
- src/ written (7 files). Tests: units, inbound, outbound, lifecycle, e2e, core gate.
- Toolchain moved to bun + uv with a 7-day dependency age floor.
- Lint: oxfmt, oxlint, tsc 7, knip, ruff, mypy strict, pylint 10/10, pyscn all clean.

### Phase 5: Review and delivery
- **Status:** in_progress
- Stryker run 1: 63.37%. Survivors showed untested regex anchors, store.link conflicts and outbound reject reasons.
  Added test/units.test.ts. Run 2: 80.32% (config 90, store 80, translate 92, adapter 64).
- Codex reviews (logs/reviews/*.md), 22 jobs, 6 at a time, read-only guarded prompt.
- Fixed from reviews so far:
  - live.ts: secureDir refused shared dirs (was chmodding every entry, e.g. $HOME); symlinks refused.
  - live.ts: pairing code per socket; stale socket never attached after verify; members reset from fresh metadata; shutdown bounded at 10 s.
  - main.ts: live mode refused on Windows (POSIX modes only).
  - translate.ts: outbound `time` required and not in the future; receiver_info must name the same group.
  - adapter.ts: kill switch re-checked after the pacing wait; learned LID/PN pair saved at once.
  - store.ts: directory fsync after rename.
  - tests: guard covers dns.resolve*/promises/Resolver and ESM named imports; e2e uses a free port and a minimal child env;
    new cases for rate window expiry, pacing order, crash with a pending send, PN-primary alt, quote collision,
    mixed batches, missing participant, default-closed send gate.
- Rejected review findings (with reason) are recorded in findings.md.

## Test Results (final, images rebuilt from digests + uv.lock)

| Test | Command | Status |
|------|---------|--------|
| Node suite | `bun run check` (maibot-wa-test) | 66/66 pass; oxfmt, oxlint, tsc, knip clean |
| Core gate | `python -m pytest -q test/core` (maibot-wa-core) | 4/4 pass |
| Upstream gateway | `pytest pytests/host/test_maim_gateway.py` | 2/2 pass |
| Python lint | ruff check/format, mypy strict, pylint, pyscn | clean, pylint 10.00/10 |
| Stryker | `bun run mutate` | 80.32% (run 2, before review fixes). Final rerun stopped (~30 min); not chased per user |
| Secrets/PII scan | grep over tracked files | clean |

Repo: git initialised on main, 17 Conventional Commits. Working tree LF only (.gitattributes).
