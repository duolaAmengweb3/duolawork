<p align="center"><strong>English</strong> · <a href="README.zh-CN.md">简体中文</a></p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/brand/duolawork-horizontal-on-dark.svg">
    <img src="docs/assets/brand/duolawork-horizontal-badge.svg" alt="DuolaWork" width="420">
  </picture>
</p>

<h3 align="center">DuolaWork — The Stateful Multi-Agent Workspace</h3>

<p align="center">Turn chaotic multi-AI chat logs into one stateful project desk. Bring your existing <strong>Codex, Claude Code, and Gemini</strong> subscriptions across your Mac and remote VPS—keep specs, file versions, task states, host-bound folders, connectors, and zero-plaintext Vault secrets in one project space, while <strong>WorkMate</strong> absorbs execution noise so your main thread stays clear for decisions.</p>

<p align="center">
  <a href="https://github.com/duolaAmengweb3/duolawork/actions/workflows/ci.yml"><img src="https://github.com/duolaAmengweb3/duolawork/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI"></a>
  <a href="package.json"><img src="https://img.shields.io/badge/Version-v4.4.6-06194A?labelColor=FDD628" alt="Version v4.4.6"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-Source--Available-FDD628?labelColor=06194A" alt="DuolaWork Source-Available License 1.0"></a>
  <a href="package.json"><img src="https://img.shields.io/badge/Node.js-24%2B-06194A" alt="Node.js 24+"></a>
  <a href="https://duolaamengweb3.github.io/duolawork/?lang=en">Website</a> ·
  <a href="https://github.com/duolaAmengweb3/duolawork/releases">Releases</a> ·
  <a href="CHANGELOG.md">Changelog</a> ·
  <a href="docs/duolawork-workmate-enrichment-acceptance.md">WorkMate Acceptance</a> ·
  <a href="docs/duolawork-v4.4.6-inbox-dashboard-acceptance.md">4.4.6 Acceptance</a> ·
  <a href="https://github.com/duolaAmengweb3/duolawork/issues">Report an issue</a> ·
  <a href="#getting-started">Get started</a> ·
  <a href="#why-duolawork">Why DuolaWork</a> ·
  <a href="#license">License</a>
</p>

<p align="center">
  <img src="docs/assets/duolawork-4.2-workbench-en.png" alt="DuolaWork desktop three-column workbench: sidebar navigation, multi-agent main thread, and shared Collaboration Space" width="100%">
</p>

<p align="center"><sub>DuolaWork bilingual workbench (<code>EN / 中</code> instant toggle). Keep your main thread clean for decisions and sign-offs while WorkMate and Preset Mates handle execution, with docs, tasks, and workspace state tracked on the right.</sub></p>

[Watch the 30-second real-record demo](https://duolaamengweb3.github.io/duolawork/?lang=en#demo) · [Inputs and measurement limits](docs/launch/demo-evidence.md)

## Why DuolaWork

Chat boxes were designed for one person chatting with one model for five minutes. When real work spans multi-day research, specs, coding, cross-machine runs, and recurring reviews, stateless chat breaks down in two places:

1. **Scattered project state**: Revised drafts, folder paths, task status, and API credentials get buried across hundreds of turns—come back the next day, switch models, or change machines, and you have to re-explain everything.
2. **Flooded main thread**: Tool calls, retries, and verbose logs drown out outcomes while long runs freeze the conversation—yet tiling a dozen parallel windows turns you into a babysitter copying context around.

DuolaWork is built around **Full Project State Management × Dynamic Main & Co-Pilot (`Main ↔ WorkMate`) × Official Preset Mates × Cross-Host BYOS**—no middleman credit markups, and no trapping project assets inside disposable chat history.

| Capability | Claude Cowork / Codex App | Cursor / Conductor / Superset / T3 Code | WorkBuddy / Doubao Work / Manus | OpenClaw | **DuolaWork** |
| --- | --- | --- | --- | --- | --- |
| **Focus & co-pilot model** | Single thread floods with logs; long runs block input | Flat tiled threads cause window sprawl & fragmented context | Single chat stream or black-box cloud runs | Message-stream / script-ops heavy | **✅ Dynamic Main ↔ WorkMate co-pilot + shared Collaboration Briefs: noise stays with WorkMate; main thread keeps decisions & sign-offs, roles swap anytime** |
| **Always-on Preset Mates** | No unified personal/project background assistants | Code-editor workflows only | Vendor-locked bots or hosted feeds | DIY scripts & manual crons | **✅ Official Preset Mates: personal global Inbox Signal & KB Hygiene + project-scoped Code Guard with unified `!` error disclosure** |
| **Full project state & concurrency** | Chat-first; deliverables & task status drift apart | Tied to Git branches & code diffs | Cloud/vendor-bound; lacks local controllable ledger | Cross-session amnesia without custom memory files | **✅ Specs, multi-tab versioned reader, explicit task states, direct bound folders, Git worktrees & SHA-256 conflict preservation** |
| **Compute & cross-host BYOS** | Single-vendor caps (5h / weekly rate walls) | Multiple CLIs, mostly tied to local codebases | Platform credits / metered API tax / IM lock-in | High setup & plugin maintenance overhead | **✅ Native official subscriptions with zero markup; Mac + remote VPS in one project, remembering host paths & accounts separately** |
| **Connectors & secret governance** | Vendor built-in integrations | Developer tools / MCP focused | Bound to enterprise IM or hosted cloud storage | Config files & plugin scopes are brittle | **✅ DuolaBase connectors + zero-plaintext Vault proxy (agents act without ever reading plaintext secrets)** |
| **Built-in Playwright browser & dev surfaces** | Missing full dev surface or mobile sign-off | Desktop developer consoles | Mobile tied to vendor IM | Relies on third-party chat gateways | **✅ Zero-port in-process Playwright browser, PTY terminal, iOS/Android simulators, Git/PR/CI + persistent daemon & mobile sign-off** |

## Three core workflows

### 1. Dynamic Co-Pilot (`Main ↔ WorkMate`) & Preset Mates: Isolate noise, keep decisions clear
Keep the main thread focused on intent, milestones, and final sign-offs while **WorkMate** and isolated subtasks carry heavy execution and iteration. **Zero-blocking Collaboration Briefs** keep goals, constraints, tradeoffs, and deliverables synced across Main and Mates without rigid version locks, and roles can swap anytime without restarting sessions. For recurring monitoring, enable **Official Preset Mates**—including personal global assistants (`Inbox Signal` across saved Gmail / 163 mail connectors with unified `!` attention disclosure, `KB & File Hygiene`) and project-scoped `Code Guard`—to surface actionable cards cleanly. Every message also exposes one-click **copy, quote, and non-destructive forward-as-quote** (preserving complete long messages and cross-thread image attachments in the composer without auto-dispatch), backed by **live ACP progress narration**.

### 2. Full-State Project Space: Docs, tasks, direct host folders, and secrets stay anchored
The right-hand **Collaboration Space** unifies **Docs / Tasks / Resources** so real project assets never sink into scrolling chat. Task outcomes explicitly separate **delivered vs. incomplete vs. needs user action** instead of masking partial progress as completion. Shared and bound workspaces execute directly in the bound project directory without copying whole folders, paired with **Git worktrees** and **SHA-256 optimistic-concurrency conflict preservation** on WorkMate writes and Collaboration Space versions so conflicting edits stay intact for review. Local Mac and remote VPS hosts store separate directory bindings and native agent sessions per host and account without overwriting each other. External integrations route through DuolaBase connectors and Vault proxies so agents act without ever seeing plaintext keys. Open any deliverable in the multi-tab editorial reader:

<p align="center">
  <img src="docs/assets/duolawork-4.2-reader.png" alt="DuolaWork Multi-Tab Editorial Reader in Sepia paper theme showing Markdown table, TypeScript code block, and table of contents outline" width="100%">
</p>

<p align="center"><sub>Multi-Tab Editorial Reader: side-by-side Markdown (Light / Sepia / Dark paper themes + clickable outline + split edit), CSV preview, syntax-highlighted code, revision history, and conflict-preserving comparison & merge.</sub></p>

### 3. In-process Playwright browser, engineering tools & mobile sign-off
Inside the same workbench you get an **in-process Playwright built-in browser** inside Electron `WebContentsView` (zero open TCP debug ports, AI ARIA snapshots, OAuth popup tabs, self-healing action queue, and human-only CAPTCHA/login boundaries), a real `node-pty` interactive terminal (raw output never pollutes chat), iOS / Android simulator screenshots & control, Git staging/commit/PR/CI watches, inline chat audio/video and local file chips, plus millisecond cross-thread search via SQLite FTS5. The HTTP, scheduler, and relay backend runs as an independent daemon—closing the desktop window never kills active work, and you can inspect progress, preview deliverables, and handle `needs_user` approvals from Android or web on mobile.

## Key capabilities in v4.4.6

- **Local-First boot & layered Settings (zero login wall)**: Opening `DuolaWork.app` or running from source boots straight into a local SQLite workspace, with layered Settings cards, gentle low-disturbance notification sound presets, and optional self-hosted Cloud Control Plane and remote relay.
- **Zero-blocking WorkMate Collaboration Briefs & Preset Mates**: Share goals, constraints, decisions, and diffs across Main and multiple Mates with read-only stale-review alerts, plus personal global (`Inbox Signal`, `KB Hygiene`) and project-scoped (`Code Guard`) Preset Mates.
- **In-process Playwright preview browser**: Upgrades Electron `WebContentsView` with `playwright-core` over an in-process transport (no `--remote-debugging-port`), ARIA snapshots, OAuth popups, residential proxy support, and privacy/CAPTCHA handoff.
- **3-minute read-only BYOS discovery & live ACP progress**: Scan installed & authenticated `codex`, `claude`, and `gemini` / `agy` CLIs from **Members & Usage** (read-only—never alters existing CLI configs/credentials), stream live ACP progress narration, and forward full long quotes or images across threads without auto-sending.
- **Direct multi-host workspaces & SHA-256 conflict protection**: Host bindings `(hostKey, canonicalPath)` and native sessions stay isolated between your Mac and Linux VPS nodes; bound local and shared workspaces run directly in the project directory while Git worktrees and SHA-256 conflict copies protect concurrent edits.
- **Independent daemon, Connectors & Vault proxy**: Background schedules, relay, and draining-mode upgrades persist across window closes; scoped turn permissions keep plaintext secrets and Vault config off-limits to agent tool calls.
- **Cross-platform companion & bundle budgets**: Includes [mobile](mobile) (Capacitor Android / iOS companion shell with session-preserving updates), [deploy](deploy) self-hosting + SQLite hot backups, and build-time bundle budgets with lazy loading for heavy dev surfaces.

<details>
<summary>Architecture & delivery flow diagrams (Vector SVG / PNG)</summary>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/architecture/duolawork-architecture-dark.en.svg">
    <img src="docs/assets/architecture/duolawork-architecture-light.en.svg" alt="DuolaWork topology" width="100%">
  </picture>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/architecture/duolawork-workflow-dark.en.svg">
    <img src="docs/assets/architecture/duolawork-workflow-light.en.svg" alt="DuolaWork delivery workflow" width="100%">
  </picture>
</p>

</details>

<details>
<summary>Repository layout (1.x archived at tag <code>archive/v1-legacy</code>)</summary>

```text
src/
  server/          HTTP/SSE control plane, WorkMate briefs & conflict checks, Preset Mates, host workspace leases, Task FSM, Scheduler, FTS5 search, dev tools
  server/drivers/  Codex app-server, Claude CLI, ACP stdio, Remote Node, Webhook, Bridge & remote inspection drivers
  node-runner/     Outbound cross-machine execution daemon (durable outbox replay, cross-account probe/launch, opt-in keepalive)
  relay/           Public TLS relay & mobile/remote session routing
  shared/          FSM state helpers, file-format detection, shared types & progress formatters
  web/             React + Coss UI three-column workbench, side-by-side WorkMate panel, Collaboration Space, Popout Reader, terminal/preview & EN/ZH i18n
mobile/            Capacitor Android / iOS mobile companion shell (project status, approvals & deliverable preview)
desktop/           Electron daemon bridge, isolated preview browser & macOS entitlements
deploy/            Systemd services (`duolawork-cloud`, `duolawork-node`, `backup-sqlite.mjs`) & Nginx config
scripts/           Build, bundle budget check, macOS `.app` / `.dmg` packaging, Android release & local activation
tests/             Automated unit, FSM, sandbox, i18n & Playwright browser E2E suite
.github/workflows/ GitHub Actions CI (`ubuntu-latest` + `macos-latest`) & macOS DMG release build
docs/              v4.x architecture & acceptance specs, positioning & messaging playbook, screenshots & diagrams
```

</details>

## Getting started

You need **Node.js 24+**, **npm**, and at least one existing agent CLI or subscription (`codex`, `claude`, `gemini`, etc.). Desktop packaging validation targets macOS.

### Local-First quick start

```sh
git clone https://github.com/duolaAmengweb3/duolawork.git
cd duolawork
npm ci
npm run build
npm run desktop
```

1. **Zero login wall**: The desktop window opens directly into your local workspace.
2. **Discover local agents**: Click **Discover Local Agents** (`发现本机 Agent`) to detect installed `codex`, `claude`, and `gemini` CLIs and activate them without altering your original CLI settings.
3. **Start collaborating**: Pick a starter scenario card or bind a local folder, iterate on deliverables in the multi-tab reader, or coordinate complex/recurring work across your main thread and WorkMate.

<details>
<summary>Optional: package <code>DuolaWork.app</code> / <code>.dmg</code> (Developer ID + notarization supported) or pair a node</summary>

```sh
# Build local macOS desktop bundle (`dist/mac/DuolaWork.app`) & compressed DMG (`dist/mac/DuolaWork-<version>-<arch>.dmg`)
npm run package:mac
npm run package:dmg

# Sign & notarize with a Developer ID Application certificate (optional)
DUOLAWORK_SIGN_IDENTITY="Developer ID Application: Your Name (TEAMID)" npm run package:mac
DUOLAWORK_SIGN_IDENTITY="Developer ID Application: Your Name (TEAMID)" \
  DUOLAWORK_NOTARY_PROFILE=duolawork-notary npm run package:dmg

# Pair an outbound execution node against a self-hosted Cloud Control Plane
node dist/node-runner/index.mjs pair --server https://your-cloud-domain --code <PAIR_CODE> --kind local --discover
node dist/node-runner/index.mjs
```

</details>

### Connect execution runtimes

Use **Discover local CLIs** in Members & Usage for agents installed on the same machine as DuolaWork. For another machine, run the built node runner there and use the pairing command from **Cross-machine execution nodes**.

On the desktop app, enter a trusted OpenSSH host alias and a free remote port. Run the generated pairing command on that host and keep the node runner running there. Its control-plane address is the remote loopback address, and the desktop app restores the SSH tunnel on startup. The tunnel forwards the pairing and authenticated node WebSocket endpoints. Existing legacy bridges appear as compatibility connections.

To select a project folder on a VPS, set `allowWorkspaceBrowse` to `true` and set `allowedWorkspaceRoots` to the absolute project roots in that node's configuration. Restart the runner when it is idle. Both the runner and the selected Agent's execution account need access to the project. Open **Choose workspace** at the top of the original conversation to bind the VPS folder.

After verifying a migrated Antigravity ACP node and retiring its legacy bridge, use `node dist/node-runner/index.mjs retire-legacy-hooks` to preview cleanup on that node as the same system user. Add `--apply` to remove DuolaWork's old hooks and create a private backup. The node warns at startup when these hooks are present.

### Remote WorkMate checks and reviews

For an Antigravity native bridge member, open its Mate and choose **Remote wake-up settings**. Enter the SSH host alias configured on the DuolaWork server and the absolute path to the signed-in `agy` executable. The host must accept non-interactive SSH and the CLI must support streaming JSON and strict permissions. Existing `remote-observers.json` entries are imported on startup. Schedule periodic checks, completion reviews, or both. The running DuolaWork service triggers the work; the configured remote runtime receives only relevant evidence for each check.

## Current scope & honest boundaries

- **Single-workspace primary storage**: Designed for individual developers, small teams, and self-hosted single-tenant SQLite deployments (`node:sqlite` + local file store), not multi-tenant SaaS clusters.
- **Multi-device target coverage**: Desktop packaging (`DuolaWork.app` / `.dmg`) and Electron automation are validated on macOS; `node-runner` supports macOS and Linux; the Android companion client supports signed upgrades, while iOS currently aligns version metadata only without signed device release validation. Public GitHub Releases currently host the signed `v4.2.1` binaries while source `main` is at `v4.4.6` (new release installers are published separately after package acceptance).
- **Original agent runtime dependency**: Task quality, auth validity, rate limits, and sandbox rules continue to depend on your underlying CLI subscriptions and external connectors.
- **Human verification stays in the loop**: Versioned artifacts, Git worktrees, SHA-256 conflict preservation, bounded handoffs, and readback checks help verify execution steps, while code correctness and published business outputs still merit human review.

## Development & tests

```sh
npm run typecheck
npm run build
npm test
```

## License

This project uses the **[DuolaWork Source-Available License 1.0](LICENSE)**, a source-available license with usage conditions.

| Scenario | License terms |
| --- | --- |
| Personal use; internal organizational use, modification, and self-hosting, including internal production deployments | Free, regardless of users, revenue, installations, or deployment scale. |
| Using agents internally to create reports, content, or other independent business outputs for clients | Permitted. Delivering those outputs does not by itself mean offering DuolaWork as a software service to clients. |
| External resale, repackaged distribution, hosted / SaaS offerings, or providing the software's functionality externally through an API | Requires separate written commercial authorization. Renaming it or offering it for free does not automatically make it internal use. |
| Noncommercial source review, research, and contributions | Source forks and patches may be shared under Section 4 of LICENSE. |

This is not MIT, ELv2, BSL, or an OSI-approved open-source license, and it does not promise an automatic future conversion to open source. LICENSE governs rights in the existing files. Third-party components, assets, and original platform services retain their own terms; rights validly granted for earlier versions are not retroactively revoked.

For commercial licensing or collaboration, contact the maintainers through a [project Issue](https://github.com/duolaAmengweb3/duolawork/issues) or [@hunterweb303](https://x.com/hunterweb303).
