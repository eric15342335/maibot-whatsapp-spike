# Agent guide

WhatsApp group adapter for MaiBot (TypeScript, Baileys). Human docs: `README.md`. Contracts and review log: `docs/notes.md`.

## Pick your task

| Task | Read | Run |
| --- | --- | --- |
| Operate the live bot (logs, status, groups, start, stop) | `deploy/AGENTS.md` | `deploy/wa.sh help` |
| Change adapter code | `src/` (layout table in `README.md`) | test command below |

## Test (offline, about 1 minute, Docker)

```bash
MSYS_NO_PATHCONV=1 docker run --rm -v "$(pwd -W 2>/dev/null || pwd):/work" -v mwa-node-modules:/work/node_modules maibot-wa-test sh -c 'bun install --frozen-lockfile && bun run check'
```

Build the image first if it is missing: `docker build -f Dockerfile.test -t maibot-wa-test .`

## Rules

- Tests never touch the network: `test/guard.ts` blocks anything that is not loopback. Keep it that way.
- Anything that connects to real WhatsApp needs the user's OK. See `deploy/AGENTS.md`.
- Secrets live outside the repo (path in `deploy/.env`). Never commit or print them.
- Commits: small, Conventional Commits, LF line endings.
- Comments and docs: plain sentences, no em dashes.
