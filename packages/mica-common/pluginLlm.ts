/**
 * 「跟随默认模型」的判定：插件运行期决定发哪个服务商与模型，配置页决定开关显示成什么，
 * 两边必须同一个答案，所以放在跨端纯逻辑里。
 *
 * 缺省就是跟随配置页的默认模型（`defaultModel`，未配置时取第一个启用服务商）；
 * 只有明确拨到「关」才用插件自己选的服务商与模型，面板上的两个下拉也是这时候才需要填。
 */
export function resolveUseDefaultModel(values: Record<string, string | undefined>): boolean {
  const explicit = (values.useDefaultModel ?? '').trim();
  return explicit !== 'false';
}
