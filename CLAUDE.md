# Ride Buddy — instructions for Claude

Start every session by reading, in order:
1. `docs/PROJECT_STATUS.md` — vision, founder decisions, what is done, what is next, what the founder must provide.
2. `docs/ARCHITECTURE.md` — system design and roadmap.
3. `docs/CONTRACTS.md` — shared units, schemas, file format, live protocol and APIs (all modules must conform).

Working rules:
- Follow the founder decisions in PROJECT_STATUS §2 (quality first; no leaderboards or speed rankings; pocket-first accuracy with honest confidence; research → build → test → audit → fix for every step).
- Each module stays in its own directory (`core/`, `backend/worker/`, `backend/db/`, `app/`). Record research with sources in `docs/research/`.
- Contract changes go into `docs/CONTRACTS.md` with a changelog entry.
- Never claim tests pass without running them; report exact commands and results.
- Never ask for secrets in chat; secrets go in GitHub repo secrets or the environment settings.
- At the end of each work session, update `docs/PROJECT_STATUS.md` (status tables, next steps, change log) and commit + push.
