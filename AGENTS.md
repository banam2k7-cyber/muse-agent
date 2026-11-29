# Working on Muse Agent

This folder contains source only. Start with this file and the relevant modules; do not recursively read the entire repository.

- `backend/`: Python FastAPI, protocol, browser provider, durable runs and SQLite.
- `extension/src/`: TypeScript extension, transport, local tools and journal.
- `extension/media/`: chat UI.
- `scripts/`: external-runtime setup/build/run helpers.
- `tests/`, `extension/test/`: targeted tests.
- `docs/reports/`: short historical validation reports; read only when relevant.

Dependencies, Python environment, generated JS, VSIX, test profiles and logs live outside this workspace, by default in sibling `../callapi-runtime/`. Do not read or search that folder for feature implementation. No dependency symlinks should be added inside source. `MUSE_AGENT_DEV_HOME` can override the location, but it must remain outside source.

Use `node scripts/dev.cjs build`, `typecheck`, `test`, `package`, `verify`, `deploy`, `test:host`, or `test:live`. Use `powershell -NoProfile -ExecutionPolicy Bypass -File scripts/test-backend.ps1 -q` for Python tests. Build stages source in the external runtime; it never installs dependencies in this folder.

Keep lockfiles for reproducible installs, but do not load their full content unless changing dependencies. Respect `.museignore` and `.gitignore` when selecting model context. Read specific files/functions and bounded search results. Tests that call live Muse must use a temporary workspace and restrict file/command actions.

Browser login stays in the existing dedicated user profile. Never export cookies or expose auth-token in prompts/logs. Keep diff/command approval and journal protections when changing tools.
