# Workspace separation — 0.3.1

Verified on Windows, 2026-10-08.

## Source and runtime

Before migration, `D:\callapi` held roughly 557 MiB: artifacts/test profiles about 291 MiB, Python venv about 154 MiB, extension/dependencies about 111 MiB, plus source.

After migration and validation, source is about **0.39 MiB** including lockfiles, tests and these short reports. Dependencies were moved, not discarded. Total disk usage is not reduced by relocating them.

| Location | Purpose |
|---|---|
| `D:\callapi` | Source, manifests/lockfiles, tests, scripts, documentation |
| `D:\callapi-runtime\.venv` | Python runtime; activation and console launchers regenerated after relocation |
| `D:\callapi-runtime\extension` | Source staged for build, Node dependency tree and generated JS |
| `D:\callapi-runtime\artifacts` | VSIX, logs, screenshots, temporary test workspaces/profiles |
| `D:\callapi-runtime\cache` | Python bytecode and pytest cache |
| `D:\callapi-runtime\test-tmp` | Pytest temporary files |
| `D:\callapi-runtime\legacy-cache` | Preserved previous cache directories |
| `D:\callapi-runtime\demo-workspace` | Existing demo files |
| `%LOCALAPPDATA%\MuseAgent` | Existing real browser login/profile, auth token and history |

No dependency junction/symlink was added to source. Previous test artifacts are retained externally. The old 0.1 server holding artifact logs was identified by app/port/PID and stopped before finishing the move. The current backend uses the relocated environment at port 8766.

## Development

Open `D:\callapi` for feature work. `AGENTS.md` directs coding agents to the relevant modules; `.gitignore`, `.museignore` and VS Code settings exclude generated content. Muse list/read/search tools apply root ignore patterns and prune ignored directories. Lockfiles remain for reproducible installs; `extension/package-lock.json` is excluded from ordinary Muse context.

Run from source root:

```powershell
node scripts/dev.cjs build
node scripts/dev.cjs typecheck
node scripts/dev.cjs test
node scripts/dev.cjs package
node scripts/dev.cjs test:host
.\scripts\test-backend.ps1 -q
.\scripts\start-backend.ps1
```

The Node runner stages source externally and uses `npm ci` there when its installed-lock stamp differs. Python scripts use the external venv and bytecode cache. VS Code host tests explicitly put extension installation/profile directories in the external test workspace. Do not run `npm install` directly in the source extension folder; use the external runtime workflow.

`MUSE_AGENT_DEV_HOME` overrides the sibling runtime path, and must be outside source. F5 configuration uses the default `../callapi-runtime` layout; update it if using another location. Other model clients may implement different ignore rules; separating directories physically keeps dependencies out of the source workspace.

## Validation

- TypeScript strict build and typecheck: passed.
- Node tests: **14 passed**, including ignored directories, patterns/negation, direct-read rejection, search filtering and ignore-rule refresh.
- Python tests: **26 passed** using external venv/cache/temp directories. One existing FastAPI/Starlette dependency deprecation warning remains.
- Real VS Code Extension Host: activation, WorkspaceEdit, dirty-file protection, terminal, authenticated WebSocket, history and Python/TypeScript demos passed.
- Packaged 0.3.1 VSIX: real Muse requested the restricted Python file and command; output `MUSE_LIVE_PYTHON_OK`, exit 0, model final response received.
- VSIX contains runtime dependencies `ws` and `ignore`, without dev dependency tree or browser profiles; archive about **120 KB**.
- Installed extension verified as `local-muse.muse-agent-trial@0.3.1`; backend health version **0.3.1**, protocol **2**.
- Relocated `pip.exe` and `pytest.exe` launchers work.
- On the actual source root, Muse listing is untruncated and excludes the Node lockfile; no environment/dependency/build/artifact/cache directory remains in source.

Reload an existing VS Code window once with **Developer: Reload Window** to load the installed update. Normal start scripts remain under `D:\callapi\scripts`.
