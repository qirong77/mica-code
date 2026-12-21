import { randomUUID } from 'node:crypto';
import type {
  AssistantMessage,
  ImageContent,
  Message,
  TextContent,
  Tool,
  ToolCall,
  Usage,
} from '@earendil-works/pi-ai';
import { micaTools } from '@packages/mica-tools/index.js';
import { resolveEffortParams } from '@packages/mica-config/index.js';
import { PI_MESSAGE_FORMAT, PI_MESSAGE_FORMAT_ERROR } from '@packages/mica-common/messageFormat.js';
import { sameSessionUserContent } from '@packages/mica-common/sessionMessages.js';
import {
  BaseAgent,
  throwIfAgentMaxTurnsReached,
  type AgentConversationMessage,
  type AgentQueryContent,
  type AgentQueryOptions,
  type AgentSnapshot,
  type AgentUsageRecord,
} from '../core/Agent.js';
import {
  abortError,
  describeRequestError,
  isAbortError,
  REQUEST_MAX_RETRIES,
  requestRetryDelayMs,
  withRetry,
} from '../core/retry.js';
import { withIdleTimeout } from '../core/streamIdleTimeout.js';
import { buildSystemPrompt } from '../prompt/index.js';
import { compactHistoricalToolResultText } from './historyCompaction.js';
import { markProviderOmitsFinishReason } from './finishReasonSupport.js';
import { sendWithEffortFallback } from './effortFallback.js';
import { executeProviderToolCalls, throwIfQueryStopped, type ProviderToolCallOutcome } from './providerHelpers.js';
import { applyImageBudget, createRequestImagePreparer, describeImageBudget } from './imageBudget.js';
import { observeGenerationText, sampleGenerationTiming, type GenerationTiming } from './generationTiming.js';
import { piModel, streamPiRequest } from './piTransport.js';
import { PiThinkingDisplay } from './PiThinkingDisplay.js';
import {
  logProviderRequestFailed,
  logProviderRequestRetry,
  logProviderRetryRecovered,
  providerRequestHost,
  type ProviderRequestLogContext,
  type RequestAttemptSnapshot,
} from './providerRequestDiagnostics.js';
import type { ModelClientOptions } from './types.js';

export { PI_MESSAGE_FORMAT };

/** One product loop; Pi supplies protocol conversion, reasoning replay, stream parsing and tool argument assembly. */
export class PiModelClient extends BaseAgent<ModelClientOptions, Message, AgentUsageRecord> {
  messages: Message[] = [];
  usageHistory: AgentUsageRecord[] = [];
  lastUsage: AgentUsageRecord | undefined;
  model!: string;
  private settings!: ModelClientOptions;
  private turnId = 0;
  private turnCommitted = false;
  /** The user message this turn was started with, kept so an aborted turn keeps its send time. */
  private turnUser: Message | undefined;
  /**
   * 工具执行中被用户手动停止时，正在执行的这一段：助手消息（正文 + tool calls）
   * 与已经拿到的结果。中止后用它写回上下文——直接丢弃会让模型下一轮完全不知道
   * 自己等过什么，只剩 SDK 补的 "No result provided"。
   */
  private interruptedToolTurn: InterruptedToolTurn | undefined;

  constructor(options: ModelClientOptions) {
    super();
    this.configure(options);
  }

  configure(options: ModelClientOptions): void {
    this.settings = { ...options };
    this.model = options.model;
  }
  get effort() {
    return this.settings.effort;
  }
  get provider() {
    return this.settings.provider;
  }
  get tools() {
    return this.settings.tools ?? true;
  }
  get toolFilter() {
    return this.settings.toolFilter;
  }
  set toolFilter(value: ModelClientOptions['toolFilter']) {
    this.settings.toolFilter = value;
  }

  reset(): void {
    this.messages = [];
    this.usageHistory = [];
    this.lastUsage = undefined;
    this.turnId = 0;
    this.turnCommitted = false;
    this.turnUser = undefined;
    this.interruptedToolTurn = undefined;
  }

  override getSnapshot(options: { includeConversation?: boolean } = {}): AgentSnapshot<Message> {
    return { ...super.getSnapshot(options), messageFormat: PI_MESSAGE_FORMAT };
  }

  loadSnapshot(snapshot: AgentSnapshot<Message>): void {
    if (snapshot.messageFormat !== PI_MESSAGE_FORMAT && snapshot.messages.length)
      throw new Error(PI_MESSAGE_FORMAT_ERROR);
    this.turnCommitted = false;
    this.turnUser = undefined;
    this.interruptedToolTurn = undefined;
    this.turnId = this.loadSnapshotState(snapshot);
    this.messages = prepareHistory(this.messages, this.settings.onHistoryReduced);
  }

  toConversationMessages(): AgentConversationMessage[] {
    return this.messages.flatMap((message): AgentConversationMessage[] => {
      if (message.role !== 'user' && message.role !== 'assistant') return [];
      const content =
        typeof message.content === 'string'
          ? message.content
          : message.content
              .flatMap((part) => (part.type === 'text' ? [part.text] : part.type === 'image' ? ['[Image]'] : []))
              .join('');
      if (!content) return [];
      // Timing comes from the provider record itself, never from the clock at
      // projection time: `timestamp` is when the message was created for a user
      // turn and when the request started for an assistant reply, and pi adds
      // `durationMs` only to replies it timed end to end. Records without them
      // (older sessions, aborted preserve paths, synthetic text) keep no field.
      if (message.role === 'user') {
        const sentAt = unixMs(message.timestamp);
        return [{ role: 'user', content, ...(sentAt !== undefined ? { sentAt } : {}) }];
      }
      const startedAt = unixMs(message.timestamp);
      const durationMs =
        typeof message.durationMs === 'number' && Number.isFinite(message.durationMs) && message.durationMs >= 0
          ? message.durationMs
          : undefined;
      const finishedAt = startedAt !== undefined && durationMs !== undefined ? unixMs(startedAt + durationMs) : undefined;
      return [{ role: 'assistant', content, ...(finishedAt !== undefined ? { finishedAt } : {}) }];
    });
  }

  preserveAbortedTurn(question: AgentQueryContent, partialAnswer?: string): boolean {
    const interrupted = this.interruptedToolTurn;
    this.interruptedToolTurn = undefined;
    if (interrupted) {
      // 用户手动停止在工具执行中间：助手消息与已经跑完的结果都留在上下文里，
      // 没跑到的调用补一条明确的占位结果。正文已在那条助手消息里，
      // `partialAnswer` 不再单独追加，否则同一段文字会出现两次。
      this.messages = prepareHistory(completeInterruptedToolTurn(interrupted), this.settings.onHistoryReduced);
      return true;
    }
    this.messages = prepareHistory(this.messages, this.settings.onHistoryReduced);
    // A turn that never reached the provider still owns the moment the user sent it:
    // rebuilding the message here would stamp the abort time instead and the UI would
    // show a "sent" time minutes later than the send. Reuse the turn's own message when
    // it still describes this question; otherwise fall back to a fresh one.
    const rebuilt = userMessage(question);
    const user =
      this.turnUser && sameSessionUserContent(this.turnUser.content, rebuilt.content) ? this.turnUser : rebuilt;
    const tail = this.messages.at(-1);
    // 按正文判定「这一问已经在历史里」，而不是逐字节比较块结构：迁移过来的图片块
    // 字段顺序与新建的不同，快速压缩又把图片换成了占位文本，两者都还是同一问。
    const alreadyPresent =
      this.turnCommitted || (tail?.role === 'user' && sameSessionUserContent(tail.content, user.content));
    if (!alreadyPresent) this.messages.push(user);
    if (partialAnswer?.trim()) this.messages.push(this.textMessage(partialAnswer.trim()));
    return alreadyPresent;
  }

  async query(question: AgentQueryContent, options?: AgentQueryOptions): Promise<string> {
    const turnId = ++this.turnId;
    this.turnCommitted = false;
    this.interruptedToolTurn = undefined;
    // Freeze controls for the turn; tool registries are snapshotted separately for each request.
    const settings = { ...this.settings };
    const prompt =
      typeof settings.systemPrompt === 'function'
        ? settings.systemPrompt()
        : (settings.systemPrompt ?? buildSystemPrompt());
    this.turnUser = userMessage(question);
    let messages = [...prepareHistory(this.messages), this.turnUser];
    let requestIndex = 0;
    let totalContent = '';
    let endsWithBlankLine = false;
    let hasThinkingOutput = false;
    const policy = options?.policy;
    const policySignal = policy ? (options?.signal ?? new AbortController().signal) : undefined;

    const commit = async (takeInput: boolean): Promise<void> => {
      this.messages = takeInput ? messages.slice() : prepareHistory(messages, settings.onHistoryReduced);
      this.turnCommitted = true;
      if (!takeInput) return;
      const input = await options?.onIterationComplete?.();
      if (policy && input != null) {
        // The queue already handed this input to us. Preserve it even if planning is
        // interrupted, including the race where cancellation happened during image parsing.
        messages.push(userMessage(input));
        this.messages = messages.slice();
        throwIfQueryStopped(options);
        return;
      }
      throwIfQueryStopped(options);
      if (input !== null && input !== undefined) messages.push(userMessage(input));
    };

    const finishLocally = async (text: string): Promise<string> => {
      throwIfQueryStopped(options);
      // A plugin that already surfaced its own notice ends the turn without a
      // synthetic empty assistant message.
      if (!text) {
        await commit(false);
        this.turnUser = undefined;
        return totalContent;
      }
      messages.push(this.textMessage(text));
      const delta = (totalContent && !endsWithBlankLine ? '\n\n' : '') + text;
      this.onText?.(delta);
      await commit(false);
      this.turnUser = undefined;
      return totalContent + delta;
    };

    const prepareRequestImages = createRequestImagePreparer();
    if (policy?.checkpointOnStart) await commit(true);
    while (true) {
      throwIfQueryStopped(options);
      throwIfAgentMaxTurnsReached(options, requestIndex, totalContent);
      let instruction: string | undefined;
      if (policy && policySignal) {
        const prepared = await policy.prepare(policySignal);
        throwIfQueryStopped(options);
        if ('reply' in prepared) return finishLocally(prepared.reply);
        if (prepared.checkpoint) {
          await commit(true);
          continue;
        }
        instruction = prepared.instruction;
      }
      if (options?.rewriteIterationMessages) {
        const rewritten = await options.rewriteIterationMessages(messages);
        throwIfQueryStopped(options);
        if (Array.isArray(rewritten)) {
          messages = rewritten as Message[];
          this.messages = messages.slice();
          this.turnCommitted = true;
        }
      }
      requestIndex++;
      const model = piModel(settings);
      const requestLogContext: ProviderRequestLogContext = {
        providerId: settings.provider.id,
        protocol: settings.provider.protocol,
        model: settings.model,
        host: providerRequestHost(model.baseUrl),
      };
      const budgeted = applyImageBudget(messages);
      const note = describeImageBudget(budgeted.report);
      if (note) console.error(note);
      const requestTools: Tool[] | undefined =
        settings.tools === false
          ? undefined
          : micaTools.getDefinitions(settings.toolFilter).map((tool) => ({
              name: tool.name,
              description: tool.description,
              parameters: tool.input_schema as Tool['parameters'],
            }));
      const preparation = prepareRequestImages(budgeted.value);
      const preparedImages = preparation instanceof Promise ? await preparation : preparation;
      throwIfQueryStopped(options);
      const requestMessages =
        preparedImages === budgeted.value ? preparedImages : applyImageBudget(preparedImages).value;
      // Request-only guidance preserves the cached prefix and never becomes a synthetic chat turn.
      const context = {
        systemPrompt: prompt,
        messages: instruction ? [...requestMessages, userMessage(instruction)] : requestMessages,
        tools: requestTools,
      };
      const startedAt = Date.now();
      let attemptStartedAt = startedAt;
      let firstDeltaAt = 0;
      let attempts = 1;
      let startSent = false;
      let endSent = false;
      let hadOutput = false;
      let hadThinking = false;
      let missingFinishReasons = 0;
      let timing: GenerationTiming = { textDeltaCount: 0, hasOtherOutput: false };
      let generationReasoningTokens: number | undefined;
      const totalCheckpoint = totalContent;
      const blankCheckpoint: boolean = endsWithBlankLine;
      const thinkingCheckpoint = hasThinkingOutput;
      const rollback = !!this.onTextAttemptStart && !!this.onTextRollback;
      let response: AssistantMessage;
      let thinkingComplete = false;
      let attemptHeadersReceived = false;
      let attemptTransportError: unknown;
      const attemptSnapshot = (): RequestAttemptSnapshot => ({
        attemptStartedAt,
        requestStartedAt: startedAt,
        headersReceived: attemptHeadersReceived,
        streamedOutput: firstDeltaAt > 0 || hadOutput || hadThinking,
        transportError: attemptTransportError,
        transportHooked: model.api !== 'google-generative-ai',
      });

      const finish = (outcome: 'completed' | 'error' | 'aborted', error?: unknown, toolCalls?: number): void => {
        if (!startSent || endSent) return;
        endSent = true;
        observe(() =>
          options?.onRequestEnd?.({
            durationMs: Date.now() - startedAt,
            firstTokenMs: firstDeltaAt ? firstDeltaAt - attemptStartedAt : undefined,
            attempts,
            outcome,
            toolCalls,
            error: error === undefined ? undefined : describeRequestError(error).slice(0, 300),
          }),
        );
      };
      const onAbort = () => finish('aborted');
      options?.signal?.addEventListener('abort', onAbort, { once: true });
      try {
        response = await withRetry(
          async () => {
            attemptStartedAt = Date.now();
            firstDeltaAt = 0;
            hadOutput = false;
            hadThinking = false;
            timing = { textDeltaCount: 0, hasOtherOutput: false };
            generationReasoningTokens = undefined;
            attemptHeadersReceived = false;
            attemptTransportError = undefined;
            if (rollback) this.onTextAttemptStart?.();
            return sendWithEffortFallback({
              provider: settings.provider,
              model: settings.model,
              effort: settings.effort,
              params: resolveEffortParams({
                provider: settings.provider,
                model: settings.model,
                effort: settings.effort,
                protocol: settings.provider.protocol,
              }),
              shouldFallback: () => !hadOutput && !hadThinking,
              send: async (reasoning) => {
                // Effort fallback can send twice inside one retry attempt: diagnostics follow the last send.
                attemptHeadersReceived = false;
                attemptTransportError = undefined;
                const controller = new AbortController();
                const signal = options?.signal
                  ? AbortSignal.any([options.signal, controller.signal])
                  : controller.signal;
                let terminal: AssistantMessage | undefined;
                let textStarted = false;
                let thinkingStarted = false;
                const textParts = new Map<number, string>();
                const emitText = (index: number, delta: string): void => {
                  if (!delta) return;
                  if (!firstDeltaAt) firstDeltaAt = Date.now();
                  observeGenerationText(timing, delta);
                  hadOutput = true;
                  textParts.set(index, (textParts.get(index) ?? '') + delta);
                  const separator = !textStarted && totalContent && !endsWithBlankLine ? '\n\n' : '';
                  textStarted = true;
                  totalContent += separator + delta;
                  endsWithBlankLine = totalContent.endsWith('\n\n');
                  if (!policy) this.onText?.(separator + delta);
                };
                const thinking = new PiThinkingDisplay(
                  (delta) => {
                    if (delta && !firstDeltaAt) firstDeltaAt = Date.now();
                    hadThinking ||= !!delta;
                    if (!thinkingStarted && hasThinkingOutput) this.onThinking?.('\n\n');
                    thinkingStarted = true;
                    hasThinkingOutput = true;
                    this.onThinking?.(delta);
                  },
                  () => this.onThinkingCheckpoint?.('part'),
                  () => throwIfQueryStopped(options),
                );
                const streams = streamPiRequest({
                  model,
                  context,
                  options: settings,
                  reasoning,
                  signal,
                  onTransportError(error) {
                    attemptTransportError = error;
                  },
                  onResponseHeaders() {
                    attemptHeadersReceived = true;
                  },
                  onGenerationMetadata(info) {
                    generationReasoningTokens = info.reasoningTokens ?? generationReasoningTokens;
                    timing.hasOtherOutput ||= info.hasOtherOutput;
                  },
                  onPayload(payload) {
                    if (startSent) return;
                    startSent = true;
                    const history = payload.messages ?? payload.input ?? payload.contents;
                    observe(() =>
                      options?.onRequestStart?.({
                        messageCount: Array.isArray(history) ? history.length : messages.length,
                        // An omitted tools field is still an explicit empty set when the
                        // caller disabled tools (or this request had no definitions). This
                        // lets the session distinguish a recorded no-tool request from an
                        // old snapshot with no tool-schema checkpoint at all.
                        tools:
                          payload.tools ??
                          (payload.config as { tools?: unknown } | undefined)?.tools ??
                          (settings.tools === false || requestTools?.length === 0 ? [] : undefined),
                      }),
                    );
                  },
                });
                try {
                  for await (const event of withIdleTimeout(streams, { signal })) {
                    throwIfQueryStopped(options);
                    if (event.type === 'text_delta' && event.delta) {
                      emitText(event.contentIndex, event.delta);
                    } else if (event.type === 'thinking_start') {
                      thinking.start(event.contentIndex);
                    } else if (event.type === 'thinking_delta' && event.delta) {
                      if (!firstDeltaAt) firstDeltaAt = Date.now();
                      hadThinking = true;
                      thinking.delta(event.contentIndex, event.delta);
                    } else if (event.type === 'thinking_end') {
                      thinking.end(event.contentIndex, event.content);
                    } else if (event.type === 'text_end') {
                      const emitted = textParts.get(event.contentIndex) ?? '';
                      if (event.content.startsWith(emitted))
                        emitText(event.contentIndex, event.content.slice(emitted.length));
                    } else if (
                      event.type === 'toolcall_start' ||
                      event.type === 'toolcall_delta' ||
                      event.type === 'toolcall_end'
                    ) {
                      hadOutput = true;
                      timing.hasOtherOutput = true;
                      const call =
                        event.type === 'toolcall_end' ? event.toolCall : event.partial.content[event.contentIndex];
                      this.onToolInput?.({
                        phase:
                          event.type === 'toolcall_start' ? 'start' : event.type === 'toolcall_end' ? 'end' : 'delta',
                        index: event.contentIndex,
                        ...(call?.type === 'toolCall' ? { id: call.id, name: call.name } : {}),
                        ...(event.type === 'toolcall_delta' ? { delta: event.delta } : {}),
                      });
                    } else if (event.type === 'error') {
                      if (signal.aborted || event.reason === 'aborted') throw abortError();
                      const error =
                        attemptTransportError ?? piError(event.error.errorMessage ?? 'Model request failed');
                      if (
                        /without finish_reason/i.test(errorText(error)) &&
                        ++missingFinishReasons > 1 &&
                        model.api === 'openai-completions'
                      ) {
                        markProviderOmitsFinishReason(settings.provider, settings.model);
                        model.compat = { ...model.compat, supportsFinishReason: false };
                        // Re-use the complete parsed response; never reconstruct tool arguments ourselves.
                        terminal = {
                          ...event.error,
                          stopReason: event.error.content.some((part) => part.type === 'toolCall') ? 'toolUse' : 'stop',
                        };
                        delete terminal.errorMessage;
                      } else throw error;
                    } else if (event.type === 'done') terminal = event.message;
                  }
                  throwIfQueryStopped(options);
                  if (!terminal) throw piError('Model stream ended without a terminal event');
                  if (terminal.stopReason === 'deferred' || terminal.stopReason === 'pending')
                    throw new Error('Deferred model responses are not supported.');
                  thinkingComplete = thinking.complete;
                  return terminal;
                } finally {
                  // Pi produces in the background; closing our iterator alone does not stop the request.
                  controller.abort();
                }
              },
            });
          },
          {
            signal: options?.signal,
            maxRetries: REQUEST_MAX_RETRIES,
            delayMs: requestRetryDelayMs,
            onRetry: (info) => {
              logProviderRequestRetry(requestLogContext, {
                attempt: info.attempt,
                maxRetries: REQUEST_MAX_RETRIES,
                delayMs: info.delayMs,
                error: info.error,
                snapshot: attemptSnapshot(),
              });
              attempts++;
              // 已经吐给展示层的正文/思考属于失败的那一次：能撤就撤掉再重发，
              // 撤不掉（消费者没有回滚钩子）就让它留着，重发的正文接在后面。
              if (rollback && (hadOutput || hadThinking)) this.onTextRollback?.();
              totalContent = totalCheckpoint;
              endsWithBlankLine = blankCheckpoint;
              hasThinkingOutput = thinkingCheckpoint;
              options?.onRetry?.(info);
            },
          },
        );
      } catch (error) {
        const aborted = options?.signal?.aborted || (error as Error)?.name === 'AbortError';
        if (!aborted) {
          logProviderRequestFailed(requestLogContext, {
            error,
            retries: attempts - 1,
            durationMs: Date.now() - startedAt,
            snapshot: attemptSnapshot(),
          });
        }
        finish(aborted ? 'aborted' : 'error', error);
        throw error;
      } finally {
        options?.signal?.removeEventListener('abort', onAbort);
      }
      if (attempts > 1) {
        logProviderRetryRecovered(requestLogContext, {
          retries: attempts - 1,
          durationMs: Date.now() - startedAt,
        });
      }
      throwIfQueryStopped(options);
      const calls = response.content.filter((part): part is ToolCall => part.type === 'toolCall');
      finish('completed', undefined, calls.length);
      if (thinkingComplete) this.onThinkingCheckpoint?.('request');
      this.recordUsage(response, {
        turnId,
        requestIndex,
        messageCount: messages.length,
        durationMs: Date.now() - startedAt,
        firstTokenMs: firstDeltaAt ? firstDeltaAt - attemptStartedAt : undefined,
        responseWaitMs: firstDeltaAt ? firstDeltaAt - startedAt : undefined,
        ...sampleGenerationTiming(timing, response.usage.output, generationReasoningTokens),
      });
      throwIfQueryStopped(options);
      if (response.stopReason === 'length' && calls.length) {
        throw new Error('Model output limit reached with incomplete tool calls; tools were not executed.');
      }
      if (settings.tools === false && calls.length) {
        throw new Error('Model returned tool calls while tools are disabled; tools were not executed.');
      }
      if (policy && policySignal) {
        // A candidate answer must not be streamed, checkpointed or announced as final before review.
        const answer = response.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('');
        const buffered = !calls.length && answer
          ? (totalCheckpoint && !blankCheckpoint ? '\n\n' : '') + answer
          : totalContent.slice(totalCheckpoint.length);
        totalContent = totalCheckpoint;
        endsWithBlankLine = blankCheckpoint;
        const limited = policy.limit?.();
        if (limited !== undefined) return finishLocally(limited);
        if (!calls.length && policy.review) {
          const decision = await policy.review(buffered.trim(), policySignal, response.stopReason === 'length');
          throwIfQueryStopped(options);
          if (decision.action === 'replace') return finishLocally(decision.reply);
          if (decision.action === 'continue') {
            await commit(true);
            continue;
          }
        }
        totalContent += buffered;
        endsWithBlankLine = totalContent.endsWith('\n\n');
        if (buffered) this.onText?.(buffered);
      }
      if (response.content.length) messages.push(response);
      if (!calls.length) {
        await commit(false);
        this.turnUser = undefined;
        return totalContent;
      }
      if (totalContent && !endsWithBlankLine) {
        totalContent += '\n\n';
        endsWithBlankLine = true;
        this.onText?.('\n\n');
      }
      this.interruptedToolTurn = undefined;
      let partialOutcomes: Array<ProviderToolCallOutcome | undefined> | undefined;
      let outcomes: ProviderToolCallOutcome[];
      try {
        outcomes = await executeProviderToolCalls({
          calls: calls.map((call) => ({
            id: call.id,
            name: call.name,
            argsText: JSON.stringify(call.arguments),
            parseArgs: () => {
              if (call.argumentsError) throw new Error(call.argumentsError);
              return call.arguments;
            },
          })),
          signal: options?.signal,
          context: settings.toolContext,
          toolFilter: settings.toolFilter,
          onToolCall: this.onToolCall,
          onToolResult: this.onToolResult,
          checkpoint: () => throwIfQueryStopped(options),
          onAfterIterationInputQueued: options?.onAfterIterationInputQueued,
          onPartialOutcomes: (collected) => {
            partialOutcomes = collected;
          },
        });
      } catch (error) {
        // 只有「用户停止」走保留快照：真正的失败仍然按原来的错误路径处理。
        if (isAbortError(error) || options?.signal?.aborted) {
          this.interruptedToolTurn = { messages: messages.slice(), calls, outcomes: partialOutcomes ?? [] };
        }
        throw error;
      }
      this.interruptedToolTurn = undefined;
      policy?.tools?.(outcomes.map((outcome, index) => ({
        name: outcome.name, input: JSON.stringify(calls[index].arguments), result: outcome.result,
        isError: outcome.isError, images: outcome.images,
      })));
      for (const outcome of outcomes) messages.push(toolResultMessage(outcome));
      await commit(true);
    }
  }

  private textMessage(text: string): AssistantMessage {
    return {
      role: 'assistant',
      content: [{ type: 'text', text }],
      api: piModel(this.settings).api,
      provider: this.provider.id,
      model: this.model,
      usage: emptyUsage(),
      stopReason: 'stop',
      timestamp: Date.now(),
    };
  }

  private recordUsage(
    response: AssistantMessage,
    metadata: Pick<
      AgentUsageRecord,
      | 'turnId'
      | 'requestIndex'
      | 'messageCount'
      | 'durationMs'
      | 'firstTokenMs'
      | 'responseWaitMs'
      | 'generationDurationMs'
      | 'generationOutputTokens'
    >,
  ): void {
    const usage = response.usage;
    if (!usage.totalTokens && !usage.input && !usage.output && !usage.cacheRead && !usage.cacheWrite) return;
    // Pi input excludes cache reads/writes; Mica's inputTokens includes all prompt tokens.
    const inputTokens = usage.input + usage.cacheRead + usage.cacheWrite;
    const totalTokens = usage.totalTokens || inputTokens + usage.output;
    const record: AgentUsageRecord = {
      usageId: randomUUID(),
      occurredAt: new Date().toISOString(),
      provider: this.provider.protocol,
      providerId: this.provider.id,
      model: response.responseModel ?? response.model,
      responseTimestamp: response.timestamp,
      inputTokens,
      cachedInputTokens: usage.cacheRead,
      outputTokens: usage.output,
      totalTokens,
      paidTokenRate: totalTokens > 0 ? Math.max(0, totalTokens - usage.cacheRead) / totalTokens : 0,
      ...metadata,
    };
    this.lastUsage = record;
    this.usageHistory.push(record);
    this.onUsage?.(record);
  }
}

function userMessage(content: AgentQueryContent): Message {
  return {
    role: 'user',
    timestamp: Date.now(),
    content:
      typeof content === 'string'
        ? content
        : content.map((part): TextContent | ImageContent =>
            part.type === 'text' ? part : { type: 'image', data: part.source.data, mimeType: part.source.media_type },
          ),
  };
}

/** Unix ms as recorded by the provider layer; anything else counts as "not recorded". */
function unixMs(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : undefined;
}

type InterruptedToolTurn = {
  /** 工具调用之前的消息快照：以助手消息（正文 + tool calls）结尾。 */
  messages: Message[];
  calls: ToolCall[];
  outcomes: Array<ProviderToolCallOutcome | undefined>;
};

function toolResultMessage(outcome: ProviderToolCallOutcome, fallbackCallId?: string): Message {
  return {
    role: 'toolResult',
    toolCallId: outcome.id ?? fallbackCallId ?? '',
    toolName: outcome.name,
    content: [
      { type: 'text', text: outcome.result },
      ...outcome.images.map(
        (image): ImageContent => ({
          type: 'image',
          data: image.source.data,
          mimeType: image.source.media_type,
        }),
      ),
    ],
    isError: outcome.isError,
    timestamp: Date.now(),
  };
}

/** 用户手动停止后把中断的那一段补完整：每个 tool call 都要有配对的结果。 */
function completeInterruptedToolTurn(turn: InterruptedToolTurn): Message[] {
  const messages = [...turn.messages];
  turn.calls.forEach((call, index) => {
    const outcome = turn.outcomes[index];
    messages.push(
      outcome
        ? toolResultMessage(outcome, call.id)
        : {
            role: 'toolResult',
            toolCallId: call.id ?? '',
            toolName: call.name,
            content: [{ type: 'text', text: interruptedToolResultText(call.name) }],
            isError: false,
            timestamp: Date.now(),
          },
    );
  });
  return messages;
}

function interruptedToolResultText(name: string): string {
  return [
    `用户手动停止了这一轮，这次 ${name} 调用没有返回结果（可能还没开始，或执行被中止）。`,
    '需要这个结果时先检查当前状态，再重新调用；不要假设它已经完成或失败。',
  ].join('\n');
}

function prepareHistory(messages: Message[], onReduced?: (messages: Message[]) => void): Message[] {
  // Pi synthesizes missing results. Persisted duplicate/orphan results must be removed
  // first: they cannot be paired by any provider and may follow an interrupted save.
  const pending = new Set<string>();
  let shortened = false;
  const prepared = messages
    .filter((message) => {
      if (message.role === 'system') return false;
      if (message.role === 'assistant') {
        pending.clear();
        for (const part of message.content) if (part.type === 'toolCall') pending.add(part.id);
      } else if (message.role === 'user') pending.clear();
      else if (message.role === 'toolResult') return pending.delete(message.toolCallId);
      return true;
    })
    .map((message) => {
      if (message.role !== 'toolResult') return message;
      return {
        ...message,
        content: message.content.map((part) => {
          if (part.type !== 'text') return part;
          const text = compactHistoricalToolResultText(part.text);
          if (text === part.text) return part;
          shortened = true;
          return { ...part, text };
        }),
      };
    });
  if (onReduced && (shortened || prepared.length !== messages.length)) observe(() => onReduced(prepared));
  return prepared;
}

function emptyUsage(): Usage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function observe(callback: () => void): void {
  try {
    callback();
  } catch {
    /* Observation cannot interrupt inference. */
  }
}
function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
function piError(message: string): Error {
  const error = new Error(message);
  const status = /\b([45]\d\d)\b/.exec(message);
  if (status) Object.assign(error, { status: Number(status[1]) });
  if (/stream ended (?:before|without)|without finish_reason/i.test(message))
    Object.assign(error, { code: 'ECONNRESET' });
  return error;
}
