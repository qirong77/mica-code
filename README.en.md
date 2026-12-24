<p align="center">
  <img src="./apps/desktop/resources/icon.svg" width="88" height="88" alt="Mica Code">
</p>

<h1 align="center">Mica Code</h1>

<p align="center">
  <strong>From an idea to working code.</strong><br>
  A source-available, cache-first AI coding workspace. Bring your own model and keep the work moving.
</p>

<p align="center">
  <a href="https://qirong77.github.io/mica-code/">Website</a> ·
  <a href="https://qirong77.github.io/mica-code/docs/">Docs</a> ·
  <a href="https://qirong77.github.io/mica-code/docs/getting-started/">Getting started</a> ·
  <a href="https://github.com/qirong77/mica-code/releases/latest">CLI download</a> ·
  <a href="https://github.com/qirong77/mica-code/issues">Issues</a> ·
  <a href="./README.md">简体中文</a>
</p>

<p align="center">
  <a href="https://github.com/qirong77/mica-code/actions/workflows/build-binaries.yml"><img alt="Build" src="https://github.com/qirong77/mica-code/actions/workflows/build-binaries.yml/badge.svg"></a>
  <a href="https://github.com/qirong77/mica-code/actions/workflows/deploy-pages.yml"><img alt="Docs" src="https://github.com/qirong77/mica-code/actions/workflows/deploy-pages.yml/badge.svg"></a>
  <img alt="Node.js 22.19+" src="https://img.shields.io/badge/Node.js-22.19%2B-334155?labelColor=17212d">
  <a href="https://github.com/qirong77/mica-code/releases"><img alt="CLI: macOS / Linux" src="https://img.shields.io/badge/CLI-macOS%20%2F%20Linux-087d96?labelColor=17212d"></a>
  <img alt="Desktop: Electron + React" src="https://img.shields.io/badge/Desktop-Electron%20%2B%20React-087d96?labelColor=17212d">
</p>

Mica Code is a coding agent that actually gets its hands dirty: it reads the project, edits code, runs commands and tests, then hands you the process and the result to review. It is not tied to a model vendor or an entry point — work on the same task from the terminal TUI, the desktop & web workspace, your phone, or a headless API.

<p align="center">
  <img src="./images/app-chat.png?v=3bcd4ffe" width="1100" alt="Mica workspace showing a task, code changes and verification results in an example project">
</p>
<p align="center"><sub>Screenshots come from the real runtime.</sub></p>

> The website and user guide are currently written in Chinese. The CLI, desktop app and protocol surface use the same English technical vocabulary you see in this file.

## At a glance

| Area               | What you get                                                                                                                                                    |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Entry points       | Terminal TUI · Desktop & web workspace · Phone / remote access · `mica exec` / `mica app-server`                                                                |
| Models             | Any tool-calling compatible service: Chat Completions, Responses, Anthropic Messages and Google Generative AI protocols; model list configured by hand          |
| Workflow           | Search and reference files, edit code, run shells or an interactive terminal, inspect real output; delegate exploration, implementation and review to subagents |
| Context            | Cache-first: keep the request prefix stable, clean long tool output locally, let the model summarize only when asked; `/context` shows current usage            |
| Rules & extensions | `AGENTS.md` project instructions, Skills, roles, MCP, plugins — 23 built-in plugins, plus your own                                                              |
| Sessions           | Local SQLite (`~/.mica`) by default, or your own Session Service; resume, fork, share links and continue across devices                                         |
| Platforms          | CLI: macOS / Linux (Apple Silicon, Intel, x64 / ARM64 Linux); desktop & web from source; Windows via source                                                     |

## Quick start

Install the CLI on macOS / Linux (Node.js 22.19+ and a tool-calling model service required):

```bash
curl -fsSL https://github.com/qirong77/mica-code/releases/latest/download/install.sh | sh
mica --version
```

Start Mica inside a project, run `/config` to add your provider's API base URL, API key and model IDs, pick the protocol your provider supports, then use `/model` to select a model:

```bash
cd your-project
mica
```

Give it a task you can verify:

> Read the project layout, find the test entry point. Explain how you plan to change it, add a test for an edge case, run the relevant checks and report back.

Run `mica exec "..."` / `mica exec --json "..."` for one-shot automation, or `mica app-server` for a persistent Codex-v2-style JSONL session over stdio. See the [docs](https://qirong77.github.io/mica-code/docs/) for the full guide, or [docs/README.md](./docs/README.md) for the design notes.

## Entry points

- **Terminal TUI** — the default `mica` experience: session restoration, forking, context inspection, roles, skills, MCP and subagents.
- **Desktop & web workspace** — Electron shell + a Node web runtime + React workspace: chat, code editor, Git diff, workspace terminal, turn logs and usage stats. Start it from source:

  ```bash
  git clone https://github.com/qirong77/mica-code.git
  cd mica-code
  bun install
  MICA_NO_RC=1 \
    MICA_INSTALL_PACKAGE_DIR="$HOME/.local/lib/mica-dev" \
    MICA_INSTALL_DIR="$HOME/.local/bin/mica-dev" \
    bun run build
  cd apps/desktop
  npm install
  MICA_CLI_PATH="$HOME/.local/bin/mica-dev/mica" npm run dev
  ```

- **Phone & remote access** — open the **Run on computer** picker above the composer, turn on **LAN access** in its footer and change the default passcode (`0000`), then open the address it shows from another device. Use your HTTPS proxy or tunnel entry instead when the devices are not on the same network. See [Remote & mobile access](https://qirong77.github.io/mica-code/docs/remote-access/).
- **Automation & clients** — `mica exec`, `mica app-server`, JSONL events and the Codex protocol family; see [Automation & protocol](https://qirong77.github.io/mica-code/docs/headless/).

## Extensions

- **Skills & project instructions** — put reusable workflows in `.mica/skills/<name>/SKILL.md` and project conventions in the current directory's `AGENTS.md`.
- **MCP & roles** — connect external tools and pick a way of working for planning, implementation or review.
- **Plugins** — official (23) and user plugins; toggle tools, Skills and MCP per session; inspect what a session actually carries in Capabilities. See [plugins/README.md](./plugins/README.md).

Highlights: `subagent` (independent Mica sessions you can keep questioning), `browser-control` (drive a real browser inside Mica, with Chrome login sync), `terminal-control` (real PTY), `computer-use` (macOS desktop), `web-search` (SearXNG), `session-compact` (manual quick/strong/model compaction), `scheduled-tasks`, `voice-input`, `session-rename`, `reply-digest`. Session tags are built in: right-click a session row, then pick 待办 / 稍后 / 参考 or add your own (`$MICA_HOME/session-tags.json`; synced to the account in cloud mode).

## Project layout

| Path                                                        | Contents                                                                                                 |
| ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| [`apps/cli`](./apps/cli)                                    | Interactive terminal, `mica exec` and `mica app-server`                                                  |
| [`apps/desktop`](./apps/desktop)                            | Electron shell, Node web runtime and React workspace                                                     |
| [`apps/config-web`](./apps/config-web)                      | Browser host for the config page                                                                         |
| [`apps/session-service`](./apps/session-service)            | Standalone Session Service: single-account SQLite + object directory over HTTP                           |
| [`apps/website`](./apps/website)                            | Website and docs (Astro)                                                                                 |
| [`packages/`](./packages)                                   | Runtime, model adapters, tools, plugin system and shared UI — [packages/README.md](./packages/README.md) |
| [`plugins/`](./plugins)                                     | Built-in official plugins — [plugins/README.md](./plugins/README.md)                                     |
| [`docs/`](./docs/README.md) · [`blogs/`](./blogs/README.md) | Design notes, protocols and development write-ups                                                        |

## Development

Requires Git, Bun and Node.js 22.19+:

```bash
git clone https://github.com/qirong77/mica-code.git
cd mica-code
bun install
bun run dev
bun run typecheck
bun run test -- packages/mica-agent/prompt/index.test.ts
```

`bun run build` builds and installs the local CLI into `~/.local/lib/mica` / `~/.local/bin/mica` and may touch your shell config; use the isolated install paths shown above to keep a released CLI around. See [AGENTS.md](./AGENTS.md) for the maintainer handbook and [docs/README.md](./docs/README.md#文档维护) for documentation conventions.

## Contributing

Before opening an issue, search existing ones; include the Mica version, OS, entry point (CLI / desktop / web) and reproduction steps. Never paste API keys, session contents or other credentials. Run `bun run typecheck` and the relevant tests for code changes; run `bun run check` and `bun run format:check` in `apps/website` for docs and website changes.

## Acknowledgements

Mica Code stands on open-source work: [pi-ai](https://github.com/earendil-works/pi) for model access, a vendored [Ink](https://github.com/vadimdemedes/ink) for the terminal UI, [Astro](https://astro.build/) · [React](https://react.dev/) · [Arco Design](https://arco.design/) for the website and config UI, and [Electron](https://www.electronjs.org/) · [Monaco Editor](https://microsoft.github.io/monaco-editor/) for the desktop workspace.
