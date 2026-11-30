import type { EffortOption, ProviderDefinition } from '@packages/mica-config/index.js';
import type { ToolFilter } from '@packages/mica-tools/index.js';
import type { Message } from '@earendil-works/pi-ai';

export type ModelClientOptions = {
  model: string;
  apiKey?: string;
  baseURL?: string;
  effort?: EffortOption;
  /** Whether the model accepts image input. Missing defaults to true (vision-capable). */
  supportsVision?: boolean;
  provider: ProviderDefinition;
  /** False omits tool definitions and rejects any unsolicited tool calls before execution. */
  tools?: boolean;
  toolFilter?: ToolFilter;
  toolContext?: unknown;
  systemPrompt?: string | (() => string);
  /** A committed or restored transcript lost messages or had historical tool output shortened. */
  onHistoryReduced?: (messages: Message[]) => void;
};
