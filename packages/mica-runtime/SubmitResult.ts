export type SubmitResult =
  | { ok: true; handled?: boolean; queued?: boolean }
  | {
      ok: false;
      /**
       * `busy`：会话不空闲（一轮在跑、独占任务、别人的 turn lease）或排队槽已满；
       * `changed`：提交方自己的 `shouldSubmit` 在最后一刻放弃了这次提交，输入没有被
       * 写进会话、也没有进队列。
       */
      reason: 'busy' | 'empty' | 'changed' | 'command_failed' | 'unknown_command' | 'error';
      error?: unknown;
    };

export type SubmitOptions = {
  source?: import('./RuntimeInput.js').RuntimeInputSource;
  queueMode?: import('./RuntimeInput.js').RuntimeQueueMode;
  displayText?: string;
  /**
   * 只有会话此刻确实空闲才提交：有轮次在跑、有独占任务、排队槽里已有输入，一律按
   * `busy` 拒绝，而且不进队列。
   *
   * 给「生成完才发」的自动消息用（自动压缩的交接请求、子代理唤醒）：它们从决定要发到
   * 真正发出去之间，用户可能已经自己发了一轮、压缩刚占过会话。这类消息最坏的落法是排进
   * 用户的队列，在别人一轮结束后突然插一句模型没打算回的话。
   */
  ifIdle?: boolean;
  /**
   * 真正写入会话 / 投递之前的最后一次准入检查：返回 false 表示放弃这次提交，输入既不进
   * 会话历史也不进队列，提交方拿到 `changed`。
   *
   * 宿主在拿到 turn lease 并刷新会话之后才问这一次，所以它看到的是「这一轮真正要写的
   * 那份历史」；需要排队时在实际入队前再问一次。检查要同步、便宜、可重复调用。
   */
  shouldSubmit?: () => boolean;
};

/** `SubmitOptions` 里那两个准入条件：只决定「这一次要不要发」，不随输入内容走。 */
export type SubmitGate = Pick<SubmitOptions, 'ifIdle' | 'shouldSubmit'>;

/**
 * 问一次 `shouldSubmit`。
 *
 * 检查自己抛错按「不发」处理：这条通路存在的意义就是防止一条过期的自动消息落进别人的
 * 历史，不确定的时候宁可放弃，也不要发出去。
 */
export function passesSubmitGate(gate: SubmitGate | undefined): boolean {
  if (!gate?.shouldSubmit) return true;
  try {
    return gate.shouldSubmit();
  } catch {
    return false;
  }
}
