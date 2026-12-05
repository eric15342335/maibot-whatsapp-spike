# Agent guide

This repository holds the WhatsApp group adapter for MaiBot (TypeScript, Baileys). Human documentation is in `README.md`, and contracts and design notes are in `docs/notes.md`.

## Pick your task

| Task | Read | Run |
| --- | --- | --- |
| Operate the live bot (logs, status, groups, start, stop) | `deploy/AGENTS.md` | `deploy/wa.sh help` |
| Change adapter code | `src/` (layout table in `README.md`) | test command below |
| Change MaiBot behavior | `deploy/maibot_patches.py` (exact-match edits of the pinned source) | core gate; tests in `test/core/` |

## Test (offline, about 1 minute, Docker)

```bash
MSYS_NO_PATHCONV=1 docker run --rm -v "$(pwd -W 2>/dev/null || pwd):/work" -v mwa-node-modules:/work/node_modules maibot-wa-test sh -c 'bun install --frozen-lockfile && bun run check'
```

Build the image first if it is missing: `docker build -f Dockerfile.test -t maibot-wa-test .`

## Change pipeline (adapter code)

Run every step in order, including the reviews.

1. Reproduce the bug or describe the new behavior in a failing test (`test/*.test.ts`; MaiBot-facing shapes also go in `test/core/`).
2. Update the code in `src/`.
3. Run the Node check (command above). It must pass.
4. Run the core gate and the Python lint (commands in `README.md`, "More checks").
5. Run a read-only adversarial review with Codex and save the reports to `logs/reviews/<name>.md`:
   - Ask the owner how many reviewers and rounds to run, and use the newest Codex models.
   - Cover every changed `src/` file and every angle: privacy and security, the protocol against MaiBot source, and tests.
   - Use this command shape: `codex exec -s read-only --skip-git-repo-check --ephemeral -m <model> -c model_reasoning_effort=<effort> -C . --add-dir <maibot src copy> -o logs/reviews/<name>.md - < prompt.md`. The prompt forbids edits, network access, and test runs, and asks for severity, file:line, a failing scenario, and a fix.
   - Copy MaiBot's source out of the core image for the reviewers: `docker cp $(docker create maibot-wa-core):/opt/MaiBot/src <dir>`.
6. Check each finding against the code. Fix the real ones with a test, then repeat steps 3 and 4.
7. Commit the changes in small commits using Conventional Commits.
8. Deploy by running `deploy/wa.sh build adapter`, then `deploy/wa.sh restart`. Confirm that `whatsapp-open` appears in `deploy/wa.sh logs adapter 20`.

## Rules

- Tests run offline: `test/guard.ts` blocks non-loopback network access.
- Commands marked LIVE in `deploy/wa.sh` talk to WhatsApp; run them directly when deploying or operating the bot, and ask first only when the target group is ambiguous. See `deploy/AGENTS.md`.
- Secrets live outside the repo (path in `deploy/.env`). Keep them out of git and chat.
- Commits: small, Conventional Commits, LF line endings.
- Comments and docs: plain sentences, no em dashes.
