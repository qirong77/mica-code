/**
 * 对话输入框什么时候只读，以及那时该用哪句话说明。
 *
 * 两种都是「这条会话不归当前界面写」，但原因不同，用户能做的事也不同：
 * - 别的机器创建的会话：只能回到那台电脑上继续；
 * - 派生会话（侧栏里挂在父会话下面、带 subagent 标记的那些）：内容由派发它的那一轮写，
 *   结果回到父会话，这里发出去的消息没有人读，继续的入口在父会话里。
 *
 * 字面量只在这一个函数里：卡片的占位提示、发送按钮的可用性、行上的说明都读它，
 * 否则改一句文案要改三处、忘一处就出现两种说法。
 */
export function composerReadonlyReason({ foreignLabel = '', nestedSession = false } = {}) {
  if (foreignLabel) return `这条会话属于「${foreignLabel}」，不能在这里继续`
  if (nestedSession) return '这是派生会话，只能在父会话里继续'
  return null
}
