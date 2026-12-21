export interface Skill {
  name: string;
  description: string;
  whenToUse?: string;
  argumentHint?: string;
  /** false 时默认从提示词索引隐藏，仍可补全、按名加载或在能力设置里开启。 */
  defaultInject?: boolean;
  content: string;
  baseDir: string;
}
