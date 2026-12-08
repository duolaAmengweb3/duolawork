# Changelog

All notable changes to **DuolaWork** are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed
- Refreshed bilingual screenshots, architecture diagrams, social preview, and a standalone product website. A public demo records a real CSV task in a single thread and with Main + WorkMate; its inputs and measurement limits are documented in [demo evidence](docs/launch/demo-evidence.md).

## [4.2.2] - 2026-12-08

### Fixed
- Existing runtime maintenance commit `72eee2c` fixes the uncertain-queue exit, mobile folder-picker overflow and tagless ACP background settlement. Its deployment and package acceptance are outside this documentation release.
- The empty-workspace welcome uses the product name without a hard-coded major version. Development builds read their fallback version from `package.json`.

## [4.2.1] - 2026-12-08

### Added
- **Dynamic Main / WorkMate:** separate conversations in one project, message handoffs, milestone checks, and optional independent completion reviews. Execution detail can stay in a Mate while the main thread keeps decisions and results.
- **Host-bound workspaces:** local Mac and remote execution nodes retain their own folder bindings, native sessions, accounts, and project defaults. Choosing a Mate folder does not change the main conversation's folder.
- **Concurrent work in Git and plain folders:** managed working copies include existing uncommitted content; conflicting writes preserve both full files for comparison and merge.

### Fixed
- Native session continuation across A → B → A workspace changes; local and remote paths no longer leak into each other's session bindings.
- Runtime steering and queuing, pre-dispatch cancellation, and uncertain-delivery receipts. An uncertain receipt does not automatically resubmit the original task.
- ACP background callbacks and final-delivery recovery through supported history replay. Partial tool updates do not revive finished work; yielded background handles do not block foreground completion.
- Cloud shared-folder permissions for separate execution identities and directory navigation races during folder creation.

### Release & verification
- Release runtime: source commit `80f0317`, build `20261208043956-ee64396a`. The public `v4.2.1` tag includes subsequent documentation updates without runtime changes.
- At delivery: **205** root tests and **11** mobile tests passed; typecheck, bundle budgets, signed local Mac package cold-start / persistence / PTY checks, and native Codex / Gemini execution passed.
- Android **4.2.1 / code 39** retained the prior signing certificate and passed an emulator upgrade with login persistence. No signed iOS download or physical-device installation is claimed.
- See [4.2.1 acceptance](docs/v4.2.1-acceptance.md) for precise coverage, evidence and remaining limits. The macOS download is **Apple Silicon, ad-hoc signed, not Apple-notarized**.

## [4.0.0] - 2026-12-06

### Added
- **Project workspace:** project grouping, pinned conversations, a single settings entrance, and bilingual responsive navigation.
- **Independent background daemon:** HTTP, SQLite, schedules and the relay can continue after the desktop window closes; reopening attaches to the existing process.
- **Development tools:** Git worktrees and changes, native commits and history, GitHub PR / CI / Issue tools, permission modes, plan approval, and native conversation forks.
- **Built-in work surfaces:** a real PTY terminal, isolated preview browser, device / simulator controls, development logs, and per-project scripts.
- **Delegation and search:** bounded isolated agent delegation with progress and review controls, plus persistent FTS5 conversation search with CJK support.
- Android companion update delivery and secure session persistence. iOS simulator checks are documented separately from signed distribution.

### Verification
- M1–M5 were delivered and activated. See [v4 acceptance](docs/v4-acceptance.md) for source, package, production and native-account evidence, and explicitly excluded checks.

### Distribution tooling
- Repository root promotion, public Node.js 24 CI on Linux and macOS, macOS DMG packaging, optional Developer ID signing / notarization, and SHA-256 files were added between 3.0 and 4.0. These are build capabilities; a supplied package's actual signing status is stated in its release notes.

## [3.0.0] - 2026-11-28

### Added
- **Local-First BYOS Desktop Workbench (`duolawork2.0/`)**: Zero login wall on launch (`npm ci && npm run build && npm run desktop`) with 3-minute local CLI auto-discovery for `codex`, `claude`, and `gemini` / `agy` ACP runtimes without mutating existing CLI configurations or credentials.
- **Single-Thread Multi-Model Collaboration**: Switch active agent owners mid-thread with deterministic `<= 12 KiB` bounded delta handoffs, explicit deliverable pointers, and isolated Git worktree execution for code tasks.
- **Lead-Reviewed Task FSM & Isolated Scheduled Runs**: Deterministic lead decomposition → isolated worker execution → automated review/revision state machine, plus one-off and recurring cron schedules (`croner`) where each slot runs in an isolated fresh session so a failure in one slot never stalls the next.
- **Multi-Tab Editorial Reader**: Inspect and edit Markdown docs, CSV/data tables, code files, and media side-by-side with optimistic concurrency locking (`expectedVersion`) and automatic conflict-branch preservation.
- **Optional Self-Hosted Cloud & Execution Nodes (`node-runner`)**: Connect local or remote execution nodes outbound to a self-hosted control plane, with per-app opt-in companion keepalive (disabled by default), explicit device-ACK state tracking, automatic pause of offline node launches, and reconnect recovery.
- **Atomic Backup & Restore (`deploy/scripts/backup-sqlite.mjs` & `restore-backup.mjs`)**: Consistent SQLite snapshots bundled with space attachments and chat images, verified via SHA-256 `manifest.json` integrity manifests.
- **Safe Desktop Lifecycle & Bilingual UI**: Graceful Local/Cloud mode switching (`desktop/mode-switch.cjs`), transactional local macOS bundling/activation (`scripts/package-mac.mjs`, `scripts/activate-local.mjs`), and instant persistent `EN / 中` UI language toggle.

### Verification & Release Notes
- Verified on **Node.js 24+** and clean **macOS** checkouts (`npm ci && npm run build && npm run desktop`, plus optional `npm run package:mac`).
- **78 / 78** automated tests passing; frontend production bundle budgets verified (entry JS gzip `71.36 kB`, total JS gzip `210.77 kB`).
- Source-available release governed by the [DuolaWork Source-Available License 1.0](LICENSE). Local macOS `.app` packaging uses ad-hoc signing (notarized DMG distribution is planned for a future release).
