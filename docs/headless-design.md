# Mica headless design (Codex-aligned)

Mica has one UI-agnostic execution layer and two Codex-compatible transports.
They implement a subset of the Codex protocol family, not a drop-in replacement
for every Codex method or flag.

- **Client setup and supported usage:** [Codex-family driver integration](./multica-runtime.md).
- **Current runtime behavior and Mica extensions:** [headless maintainer guide](../agent/headless.md).
- **Storage and leases:** [storage maintainer guide](../agent/storage.md) and [session storage design](./cloud-session-architecture.md).

## Design goal

| Surface                   | Entry point                     | Transport                                        |
| ------------------------- | ------------------------------- | ------------------------------------------------ |
| One-shot                  | `mica exec [--json] "<prompt>"` | Human-readable stdout or Codex ThreadEvent JSONL |
| Resident per-session host | `mica app-server`               | Codex v2-style JSON-RPC over stdio               |

Both use the same turn executor and headless plugin assembly. Entry points own
argument parsing, transport, and the process lifecycle; the executor owns turns
and does not depend on Ink or speak a wire protocol.

## Core: HeadlessTurnExecutor

[`HeadlessTurnExecutor`](../apps/cli/src/runtime/HeadlessTurnExecutor.ts) owns the
single-slot queue and turn lifecycle. A new `turn/start` is rejected while a turn
is active; `turn/steer` submits input for the next completed tool iteration. Any
remaining queued input can become a new turn only after a successful completion.
Failure or interruption preserves the queue so the user can recall that input.

Only the current **provider request** can be retried. The
[retry policy](../packages/mica-agent/core/retry.ts) decides which errors qualify;
there is no whole-turn replay and no retry after a user abort. The executor reports
retry progress without ending the active turn. Persistent turns acquire a lease
before refreshing and saving the session. One-shot `--no-save` skips session persistence.

## Headless plugin layer

[`HeadlessPluginHost`](../apps/cli/src/headless/HeadlessPluginHost.ts) assembles
plugins according to host capabilities. `app-server` loads user file plugins;
`exec` does not. When present, the plugin layer and executor share the same queue
rather than storing pending input in two places.

## Codex exec transport (`mica exec`)

[`runExec`](../apps/cli/src/cli/runExec.ts) runs once and exits.
[`CodexExecProjector`](../apps/cli/src/runtime/CodexExecProjector.ts) maps runtime
events to the [ThreadEvent shapes](../packages/mica-runtime/codexExecEvents.ts)
used by `--json`. This transport has no request channel on stdin.

## Codex app-server transport (`mica app-server`)

[`runAppServer`](../apps/cli/src/cli/runAppServer.ts) keeps the agent and MCP
connections alive between turns. Each started turn gets its own turn ID and
matching terminal notification, including a turn started later from the queue.
[`CodexProjector`](../apps/cli/src/runtime/CodexProjector.ts) emits the v2-style
notifications. A same-machine desktop client can attach to an active app-server
turn through the local control channel rather than start a second writer.

## Mica extension notifications

Mica adds notification families for queue state, tasks, maintenance, history,
notices, and client capabilities. `mica/turn/retrying` reports a retry of the
current request within the active turn, not a terminal Codex error. See the
[protocol definitions](../packages/mica-runtime/codexProtocol.ts) and
[maintainer guide](../agent/headless.md#协议) rather than duplicating the catalog here.

## Mica extension requests

`MICA_METHODS` in the protocol definitions names Mica-specific requests. The
app-server handler determines whether each can run during an active turn; for
example, an edit can rerun a turn, while a queue recall does not start one.
Unknown methods return JSON-RPC method-not-found.

## Model, effort, and context resolution

See [driver integration](./multica-runtime.md#models-working-directory-instructions-and-skills)
for provider/model routing, session-local overrides, working directories,
project instructions, and skill roots.

## Current limits

See the [driver integration guide](./multica-runtime.md#mcp-and-current-limits)
for supported flags, and the app-server dispatcher for the supported method subset.

## Verification

Targeted coverage lives in the [executor unit tests](../apps/cli/src/runtime/HeadlessTurnExecutor.test.ts)
and [app-server unit tests](../apps/cli/src/cli/runAppServer.test.ts).
The [local attach flow test](../apps/cli/src/cli/localHostControl.flows.test.ts)
exercises real child processes; use the validation scope in the
[build guide](../agent/build.md#验证) before running it.
