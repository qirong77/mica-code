# Mica headless design (Codex-aligned)

Mica runs a UI-agnostic headless execution core that speaks the OpenAI Codex
protocol family, so any client that already drives `codex exec` or
`codex app-server` can drive Mica without a Mica-specific adapter. This doc
covers the _internal design_ of that headless layer; integration and
registration steps live in [multica-runtime.md](./multica-runtime.md).

## Design goal

Two surfaces share one turn-execution core, and they must behave **the same
way** (single-slot queue, iteration-boundary injection, turn-level retry,
abort, plugin hooks, session persistence):

| Surface                   | Entry point                     | Transport                        |
| ------------------------- | ------------------------------- | -------------------------------- |
| One-shot                  | `mica exec [--json] "<prompt>"` | stdout text or Codex ThreadEvent |
| Resident per-session host | `mica app-server`               | Codex v2 JSON-RPC over stdio     |

Both build the same `HeadlessTurnExecutor` and attach the same
`HeadlessPluginHost`; the only differences are the output protocol and how
stdin/input arrives.

## Core: HeadlessTurnExecutor

`apps/cli/src/runtime/HeadlessTurnExecutor.ts` is the UI-agnostic turn loop. It
owns the message queue and turn lifecycle, and never touches Ink/UI or an output
protocol — streamed text/tool/usage events are surfaced on the consumer side
(`CodexProjector`, a caller's event sink, or the last text result).

Key behaviors that mirror the interactive `LocalRuntimeController`:

- **Single-slot queue** (one turn runs at a time). While busy, new inputs
  enqueue; `after_iteration` inputs are injected at a completed tool iteration
  boundary, `after_turn` inputs start once the current turn ends.
- **Queue semantics** are owner-aware and single-slot; `turn/start` when a turn
  is active is rejected with a JSON-RPC error telling the client to use
  `turn/steer`.
- **Request-level retry only** (`REQUEST_MAX_RETRIES` in
  `@packages/mica-agent/core/retry`): a request that does not finish normally is
  re-sent up to 10 times, waiting 2/4/8/16s and then a 30s cap. Every failure
  is retried except a user abort; there is no per-status allow list and no
  whole-turn retry. Re-sending the current request never replays a tool that
  already ran, so a turn that used a writing tool is retried like any other.
  Each retry is persisted as a `/retry` notice and reported as
  `turn:retrying`; when the retried request completes the same notice becomes
  a success notice in place, and an exhausted retry rewrites it into
  「请求失败（已重试 n/10 次）」 with the last error, instead of appending a
  second `/error` row.
- **Abort** stops the active turn but keeps the queue draining. An abort that
  lands between `reserveRunId()` and the first `agent.run()` is surfaced as an
  `AgentAbortError` and never retried; it is mapped to an `interrupted` turn
  completion.
- **Events** are reported through `onEvent` (`turn:start`, `turn:retrying`, `turn:finalizing`,
  `turn:finish`, `queued`, `dequeue`, `queue:changed`). `turn:finish` is always
  emitted with one of `completed` / `aborted` / `error`.
- **Session persistence** saves a `running` checkpoint before the turn, a
  completed save after success, and `aborted`/`error` saves on failure.
  `save: false` (`--no-save`) skips persistence for one-shot tasks.

## Headless plugin layer

`apps/cli/src/headless/HeadlessPluginHost.ts` runs the **same built-in plugins**
as the interactive app, minus the inherently terminal-bound ones (file-mention,
the `/model` / `/compact` command suite). `mica exec` also skips user file
plugins (a one-shot run has no resident host for panels or desktop entries);
`mica app-server` loads them with `loadUserPlugins: true`, because it is the
per-session host those capabilities live in. The agent-shaping plugins —
`session_*` autonomy, message queueing, the `todo` plugin
(`todo_write`), app-notify — behave identically on both surfaces.

Differences are deliberate and documented:

- **MCP** stays hand-managed by each headless entry point (`--mcp-config` /
  `--strict-mcp-config` / `--mcp-init-timeout-ms`), because headless does not
  want to force the interactive MCP lifecycle.
- `attachPluginLayer()` swaps the executor's queue to the plugin host's shared
  single-slot queue. Without this swap a plugin-enqueued input would land in a
  second queue and be stranded on dequeue, so the two must share one queue.

## Codex exec transport (`mica exec`)

`apps/cli/src/cli/runExec.ts` is the one-shot path. Default output is
human-readable text on stdout; `--json` switches to Codex `ThreadEvent` JSONL
(`thread.started`, `turn.started`, `item.started`/`updated`/`completed`,
`turn.completed`, `error`; item types `agent_message` / `reasoning` /
`command_execution`). It mirrors `codex exec --json` so existing consumers parse
it unchanged.

Event shapes live in `packages/mica-runtime/codexExecEvents.ts`; the writer is
`createStdoutCodexExecWriter`. `CodexExecProjector`
(`apps/cli/src/runtime/CodexExecProjector.ts`) maps agent events to those
shapes. `command_execution` tool items keep the same `command` on
`item.started` and `item.completed`: for `run_shell` it is the actual shell
command text, for other tools `<tool> <args JSON>`. The completed item carries
the parsed `exit_code` (from `run_shell`'s `[command]` header; `null` when
absent) and `status: "failed"` for non-zero / timed-out / aborted shell runs and
failed tool results. `--thinking` adds `reasoning` items; private reasoning is
never mixed into final text.

`runExec` resolves the model before the runtime loads and degrades cleanly:
a missing resume target fails before any turn event with a single `error` line
(no stale session echo); `--no-save` skips session persistence; an aborted run
exits `130`, success `0`, failure `1`.

## Codex app-server transport (`mica app-server`)

`apps/cli/src/cli/runAppServer.ts` is the **resident per-session process**. It
holds the AgentRuntime, MCP connections, and the shared `HeadlessTurnExecutor`
for the whole session lifetime, so repeated turns skip process startup, session
reload, and MCP re-init.

- **Framing**: one JSON object per line over stdio, no `jsonrpc` field
  (`packages/mica-runtime/codexProtocol.ts`). Requests get `id`+`result` /
  `id`+`error`; notifications are fire-and-forget with an `emittedAtMs`.
- **Implemented methods** (`CODEX_METHODS`): `initialize`, `initialized`,
  `thread/start`, `thread/resume`, `turn/start`, `turn/steer`, `turn/interrupt`.
  Unknown methods return `-32601 method-not-found` so clients can negotiate.
- **Notifications** (`CODEX_NOTIFICATIONS`): `thread/started`,
  `thread/status/changed`, `turn/started`, `turn/completed`, `item/started`, `item/completed`,
  `item/agentMessage/delta`, `item/reasoning/textDelta`,
  `item/commandExecution/outputDelta`, `thread/tokenUsage/updated`, `error`,
  `warning`.
- **Transport flags**: `mica app-server` accepts and drops Codex transport
  flags `--listen <v>` / `--listen=<v>` / `--stdio` (`apps/cli/src/cli/args.ts`
  `app-server` branch), because Mica's app-server is always stdio. Drivers that
  spawn `app-server --listen stdio://` (Multica does) are accepted.
- **Client capability flags**: `--ask-host` tells the plugin layer the attached
  client can render and answer `mica/ask/updated` (it exposes `ctx.ask` only —
  no `desktop` surface). `--session-menu-host` tells it the client can render a
  session menu and forward one action back, which exposes `ctx.sessionMenu`
  (plugins register through `ctx.sessionMenu.register()`; `requires:
  ["sessionMenu"]`) without making the process a desktop host: no `desktop`
  identity, panels or desktop entries. Both are command-line flags rather than
  environment because a plugin-spawned child inherits the environment but not
  the arguments. With `--session-menu-host`, `mica/sessionMenu/run` must carry
  the `threadId` it means (a remote client may drive several sessions) and it
  has to be the session this process serves; the `action` must be declared in
  the plugin's `desktop.sessionMenu`, and the plugin's `outcome` / `code` come
  back verbatim next to `copyText` / `message`.
- **Model routing**: the driver-selected model is honored on `thread/start`,
  `thread/resume`, **and** `turn/start` — each resolves `params.model` /
  `params.effort` with `resolveRuntimeConfigOverride` (longest configured
  provider prefix wins, so `krill/gpt-5.6-terra` routes to the `krill`
  provider). This matters because Multica conveys the agent model via
  `thread/start` (/`thread/resume`) rather than a launch flag, and does not send
  `model` on `turn/start`. Priority is `params.model` → CLI `--model/--variant`
  → persisted session snapshot.
- **Startup resilience**: a stale/deleted `--dir` does not kill the host (writes
  a `warning` notification and keeps serving); a failed `--session` resume
  degrades to a fresh session with the real reason surfaced as an `error`
  notification (the client's thread assumption is broken, so it must not be a
  warning); MCP init failures degrade to host-without-MCP-tools rather than
  `exit(1)`. Non-fatal degradations (`--dir`, MCP init, stray rejection) are
  always `warning`, never `error`: clients treat `error` as terminal for the
  run. The host installs `unhandledRejection` (log + warn, keep serving) and
  `uncaughtException` (error notification then exit) handlers so it never dies
  silently with a bare code 1.
- **Lifecycle**: `turn/steer` maps to the executor's `after_iteration` queue
  (iteration-boundary injection, matching every busy Enter/Tab/Shift+Tab in
  the app); `turn/start`
  starts a fresh turn when idle; `turn/interrupt` aborts the active turn.
  **Every** executor turn owns a turn id and emits `turn/started` +
  `turn/completed` — including turns the host drains from its own queue (plugin
  `after_turn` inputs, leftovers of an aborted turn) — and each turn attaches a
  fresh projector so deltas carry that turn's id. `turn/start` therefore does
  not pre-assign the turn id; a client that never learns about a drained turn
  would look idle while the host rejects its next `turn/start` with
  "A turn is already active". The host exits when stdin closes or on
  SIGINT/SIGTERM/SIGHUP, flushing stdout and stderr before `exit(code)` so the
  client sees the real reason.

## Mica extension notifications

The Codex protocol has no events for queue state, long-lived background tasks,
or a replaced session history. Mica adds these as **incremental extensions**
(unknown notification methods are ignored by Codex clients):

- `mica/queue/{queued,dequeue,changed}` (`MICA_QUEUE_NOTIFICATIONS`): drive
  queue state so a client learns a `turn/steer` input is waiting at the host for
  its iteration boundary. Each carries the full pending snapshot (`pending`),
  so a client renders the waiting row from the notification alone; `dequeue`
  clears it. The host-side slot is single-slot and separate from any local
  after_turn queue the client keeps, so clients must merge both into one view
  instead of assuming their local queue is complete.
- `mica/backgroundTasks/updated`, `mica/subagentTasks/updated`,
  `mica/waitTasks/updated` (`MICA_TASK_NOTIFICATIONS`): snapshot pushes of
  long-lived host state that outlives a turn (`background_tasks` start tasks,
  running subagents including `run_in_background`, in-flight `wait_for` waits).
  The host emits only when the serialized snapshot changed and pushes a
  replacement whole list.
- `mica/sessionHistory/replaced` (`MICA_SESSION_NOTIFICATIONS`): the host
  replaced the persisted history (edit-and-rerun, compaction); the client
  reloads the session instead of showing a stale transcript.
- `mica/turn/finalizing` (`MICA_TURN_NOTIFICATIONS.finalizing`): non-terminal progress emitted when the model output is done and the host starts terminal finalization (terminal checkpoint, lease release/prewarm, `turn:after` hooks); the desktop status line switches from 「正在回复」 to 「保存结果」 until `turn/completed`.
- `mica/turn/retrying` (`MICA_TURN_NOTIFICATIONS`): the host is waiting out its
  retry delay after a transient provider error and will re-run the same turn
  (`attempt`, `maxAttempts`, `delayMs`, `error`). It is a turn-level delta, not
  a Codex `error` (which would end the run on the client), so the desktop app
  can render "retrying n/5" instead of looking frozen for ten seconds.
- `mica/capabilities/updated` (`MICA_CAPABILITY_NOTIFICATIONS`) and
  `mica/notes/updated`: another window changed this session's capability
  selection or its notes.

## Mica extension requests

`MICA_METHODS` adds requests the Codex protocol has no equivalent for. They are
plain queries/commands — they never start a turn, so they stay usable while one
is streaming, and a Codex driver never sends them (the host answers unknown
methods with `-32601`):

- `mica/turn/editMessage` (`MicaEditMessageParams`): rewrite a user message that
  was already sent and rerun it. The message is located by its whitespace-folded
  text plus a from-the-end occurrence counter (persisted histories carry no
  per-message ids), everything after it is truncated, saved, and replayed.
- `mica/queue/recall`: pull the queued after_iteration input back out of the
  host's single slot (`{ clientMessageId }` -> `{ ok, input, pending }`), so a
  client can restore it to its composer — the CLI's shift + ←. It only empties
  the slot and never starts a turn, so it works while one is streaming (which is
  exactly when a queue entry exists); an already-injected or unknown id answers
  `{ ok: false, input: null }` instead of silently succeeding.
- `mica/backgroundTasks/kill` / `mica/backgroundTasks/output`: background shell
  tasks are owned by the host process, so the desktop app's task-dock ✕ button
  and output modal go through here. The running-only snapshot drops a task the
  moment it stops, so the `output` response also carries a
  `MicaBackgroundTaskItem` projection with the final status and exit code.
- `mica/subagentTasks/detail` / `mica/subagentTasks/kill`: read (prompt, bounded
  transcript timeline, result, usage) or stop one subagent task. Subagent
  records live only in the host's `SubagentTaskManager`, and the transcript is
  deliberately kept out of the per-second snapshot, so it is fetched on demand
  while a detail modal is open.
- `mica/queue/hold`: freeze the queued input so its iteration boundary cannot
  inject it while the client moves it back into the composer (`held: false`
  releases). Without it, "re-edit" on a queued message races the boundary.
- `mica/session/rename`: rename the session on the host. A turn running (or the
  host merely idle but alive) holds the in-memory snapshot, so a client-side
  read-modify-write would be overwritten by the host's next save. Renaming also
  persists a session that has no turn yet (the desktop's "name a new
  conversation"), and the reply carries the `sessionId` so the client can bind
  it — a manually named session is never treated as a disposable draft.
- `mica/capabilities/get` / `mica/capabilities/set`: read the session's
  tool/skill/MCP selection with the full catalog, or replace it (`set` is
  refused while a turn runs).
- `mica/notes/get` / `mica/notes/set`: read or overwrite the session notes.
  Notes live in the snapshot, not the provider history, so compaction never
  touches them; `set` works mid-turn and applies from the next request.

## Model, effort, and context resolution

- `mica models` prints one `<provider-id>/<model-id>` per line (line-delimited),
  or `--json` for `[{id, efforts}]`.
- Model rule metadata (vision, context window, effort options) is ensured before
  the runtime loads via `ensureChatHostModelRule` / `ensureHeadlessModelRule`.
  Headless mode logs a missing metadata error to **stderr** and falls back to the
  generic rule — it never pollutes protocol stdout.
- A headless-selected model/effort is a session-local override and does not change
  Mica's configured new-session defaults (`SessionController` config `apply()`
  is a no-op in headless mode). `--model`/`--variant` are merged by
  `resolveRuntimeConfigOverride` and take priority over the session snapshot on
  resume.

## Workspace, instructions, and skills

`--dir` is applied before model/runtime modules load. Task runners write task
context into that directory. Mica loads both `AGENT.md` and `AGENTS.md` and
scans these project skill roots: `.mica/skills`, `.agents/skills`,
`.deveco/skills`, `.agent_context/skills`. It continues to load user skills from
`$MICA_HOME/skills` (or `~/.mica/skills`); when `MICA_HOME` is unset it also
recognizes the shared global roots `~/.agents/skills` and `~/.config/deveco/skills`.

## Current limits

- `mica exec --json` has no reasoning event by default; pass `--thinking` to
  project `reasoning` items.
- Mica runs tools autonomously; `--dangerously-skip-permissions` acknowledges
  the policy but does not switch a separate permission engine. The
  app-server advertises `approvalPolicy=never` / `sandboxPolicy=dangerFullAccess`
  and warns when a client requests a different policy it cannot enforce.
- `codex exec` flags not implemented: `--sandbox <mode>`, `--full-auto`,
  `-o/--output-last-message`. Naming difference: Mica uses `--variant <effort>`
  for reasoning effort (Codex uses `--effort`), and stdin prompt via `-` is not
  supported (only a positional prompt).
- `app-server` protocol subset is intentionally small; `thread/fork`,
  `thread/list`, `command/exec`, `fs/*`, `model/list`, `plugin/list` are not
  implemented and return `method-not-found`.
