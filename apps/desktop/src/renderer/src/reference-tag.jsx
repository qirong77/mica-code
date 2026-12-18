import {
  IconFileText,
  IconFlag3,
  IconLink,
  IconPhoto,
  IconPlug,
  IconSparkles
} from '@tabler/icons-react'
import { Tag } from '@mica-config-ui/arco'
import { ChatTooltip } from './chat-hover-tooltip'

const icons = {
  command: IconFlag3,
  skill: IconSparkles,
  mcp: IconPlug,
  link: IconLink,
  file: IconFileText,
  image: IconPhoto
}

/**
 * 富文本里的能力/引用标签（`skill:cooper`、`mcp:mica-browser`、`@file.ts`、链接…）。
 *
 * 输入框（composer 的 ReferenceWidget 经 portal 挂载）与已发送消息共用这一个组件，
 * 两边看到的颜色、图标、省略规则才是同一份。`hint` 是 hover 浮层里那句动作提示
 * （输入框是「点击编辑」、消息里是「点击打开」），传空串则只画标签本身。
 */
export function ReferenceTag({ span: { label, target, kind }, hint = '点击编辑' }) {
  const Icon = icons[kind] || IconLink
  const tag = (
    <Tag
      size="small"
      icon={<Icon size={14} stroke={1.7} aria-hidden="true" />}
      color={kind === 'command' || kind === 'link' ? 'blue' : undefined}
    >
      {label}
    </Tag>
  )
  if (!hint) return tag
  return (
    <ChatTooltip text={target} label={`${label} · ${hint}`}>
      {tag}
    </ChatTooltip>
  )
}
