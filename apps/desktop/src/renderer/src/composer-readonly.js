/**
 * 对话输入框什么时候只读，以及那时该用哪句话说明。
 *
 * 只有一种：别的机器创建的会话，只能回到那台电脑上继续。
 *
 * 本机启动的会话——包括 subagent 派生的子会话与终端里起的会话——不再只读：运行中的
 * 外部宿主经本机控制通道接入（`mica/host/attach`），空闲时由桌面宿主直接续跑，与输入框
 * 发起的会话一样可以发送、排队、停止和回答提问。
 *
 * 字面量只在这一个函数里：卡片的占位提示、发送按钮的可用性、行上的说明都读它，
 * 否则改一句文案要改三处、忘一处就出现两种说法。
 */
export function composerReadonlyReason({ foreignLabel = '' } = {}) {
  if (foreignLabel) return `这条会话属于「${foreignLabel}」，不能在这里继续`
  return null
}
