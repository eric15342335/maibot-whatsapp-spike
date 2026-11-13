# Task Plan: MaiBot WhatsApp group adapter (offline)

## Goal

Typed Node/TS adapter + offline acceptance tests per CLAUDE_IMPLEMENTATION_PLAN.md. No real WhatsApp session.

## Next Step

Triage Codex review findings in logs/reviews/, fix confirmed ones, rerun check + core gate + Stryker.

## Current Phase

Phase 5

## Phases

### Phase 0: Spike (prior work)

- [x] Inspect pinned upstreams, isolated text bridge, wire test, upstream gateway tests
- **Status:** complete

### Phase 1: Reproduce baseline

- [x] Docker toolchain; spike e2e 1/1; upstream gateway 2/2
- **Status:** complete (spike files since deleted)

### Phase 2: Read pinned source contracts

- [x] MaiBot gateway, routing, echo, legacy driver; Baileys alt ids, lid-mapping, disconnect codes
- **Status:** complete (see findings.md)

### Phase 3: Implement TS adapter

- [x] src/ config, store, translate, adapter, maibot, live, main
- [x] bun lock (7-day age floor), tsc 7 noEmit, oxfmt/oxlint/knip
- **Status:** complete

### Phase 4: Tests

- [x] units, inbound, outbound, lifecycle, e2e (real gateway), network guard
- [x] Core gate 4/4 (real MaiBot routing + legacy driver)
- [x] Python lint: ruff, mypy strict, pylint, pyscn
- [x] Stryker run 1: 63.37% (gaps found) -> added test/units.test.ts
- **Status:** complete

### Phase 5: Review and delivery

- [x] README, .env.example, .gitignore; secrets/PII scan clean
- [x] Codex reviews: 22 done, triaged in findings.md
- [x] Fix confirmed findings; rerun everything
- [ ] Final report
- **Status:** in_progress

## Decisions Made

| Decision | Rationale |
|----------|-----------|
| Docker for all tests, node_modules in volume `mwa-node-modules` | User choice; MaiBot IPC needs Unix sockets |
| bun + uv, deps at least 7 days old | User choice; supply-chain buffer |
| Functional core (translate.ts) / imperative shell (adapter.ts) | Pure checks are table-testable |
| At-most-once inbound and outbound; uncertain sends never retried | Duplicate group posts are worse than a lost reply |
| Stryker tsconfigFile points at a missing file | TS 7 removed the API Stryker's preprocessor calls |

## Errors Encountered

| Error | Attempt | Resolution |
|-------|---------|------------|
| WSL: curl 23 / MSYS paths / no python3-venv | 1-3 | Switched to Docker per user; WSL files removed |
| Core gate outbound receipt failed (NoneType len) | 1 | Call `await reply.process()` first, as MaiBot does |
| uv cutoff blocked MaiBot's own first-party pins | 1 | `--exclude-newer-package` for those two only |
| bun could not resolve newest oxlint/oxfmt inside 7-day window | 1 | Pinned previous releases |
| Stryker: TS7 API missing, then `ps` missing | 2 | Skip TS preprocessor; add procps to image |
