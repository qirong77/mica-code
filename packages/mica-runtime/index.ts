import { createRuntimeInput } from './RuntimeInput.js';
import { RuntimeEventBus } from './RuntimeEventBus.js';
import { MessageQueueService } from './MessageQueueService.js';
import { passesSubmitGate } from './SubmitResult.js';

export const micaRuntime = {
  createRuntimeInput,
  RuntimeEventBus,
  MessageQueueService,
  passesSubmitGate,
};

export type { RuntimeEventBus } from './RuntimeEventBus.js';
export type { MessageQueueService } from './MessageQueueService.js';
export type { RuntimeController } from './RuntimeController.js';
export type { RuntimeInput, RuntimeInputSource, RuntimeQueueMode } from './RuntimeInput.js';
export * from './codexProtocol.js';
export type { RuntimeEvent, RuntimeEventMap } from './RuntimeEvent.js';
export type { RuntimeStatus } from './RuntimeStatus.js';
export type { RuntimeViewSnapshot } from './RuntimeViewSnapshot.js';
export type { SubmitGate, SubmitOptions, SubmitResult } from './SubmitResult.js';
export type { AbortResult } from './AbortResult.js';
export type {
  RuntimeInputReceivedHookEvent,
  RuntimeOwner,
  RuntimePluginQueue,
  RuntimeSessionLaunchHookEvent,
  RuntimeTurnAfterHookEvent,
  RuntimeTurnBeforeHookEvent,
  TurnOutcome,
} from './PluginRuntime.js';
export type { CodexExecEvent, CodexExecEventWriter, CodexExecItem, CodexExecUsage } from './codexExecEvents.js';
export { createStdoutCodexExecWriter, emptyCodexExecUsage, encodeCodexExecLine } from './codexExecEvents.js';
