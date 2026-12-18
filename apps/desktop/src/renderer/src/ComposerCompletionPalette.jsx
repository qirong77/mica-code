import { Fragment, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { IconAt, IconChevronLeft, IconPuzzle } from '@tabler/icons-react'
import { QuickPickDialog } from './QuickPickDialog'
import { usePopoverDismiss } from './Popover'
import { completionGroup } from './chat-completions'

/**
 * 输入框补全的候选浮层（`@` 文件 / `/` skill）。
 *
 * 与「项目目录」「Git 分支」两个选择器是同一个外壳（`quick-pick-dialog` + `mica-picker-surface`）：
 * 贴着被点的工具栏按钮向上展开，宽度、圆角、投影，以及 head / 列表 / footer 三段结构都跟它们
 * 一致。横跨输入框那一版会盖住工具栏那一排按钮——弹出来反而看不清还能点什么。
 *
 * 只负责展示与选中回调，选中后怎么改写输入框由 ChatView 决定——这里不执行任何动作。
 * 两种补全都是紧凑的单行：一行放得下「叫什么、干什么、是哪一类」，一屏能扫十几条；说明被
 * 截成一行，全文与出处（SKILL.md / 配置文档 / 插件 id）在悬停提示里。
 * 名称与说明里命中查询的字符都会高亮（`highlights` / `descriptionHighlights` 是下标数组）。
 *
 * 滚动只发生在候选列表（`.chat-completion-list`）上：head 与键位提示固定在两端，
 * 键盘上下移动时由这里把当前卡片滚进视野，鼠标滚轮照常可用。
 *
 * `/` 的能力浮层带着筛选 tab，切 tab 时列表会变短——浮层高度因此钉在「量到过的最高内容」
 * 上，不跟着缩（否则每切一次 tab 框体就跳一下）；第一次量到的就是它的默认高度，条目少就矮。
 */
export default function ComposerCompletionPalette({
  title,
  options,
  activeIndex,
  onActiveIndex,
  onSelect,
  emptyText,
  filter,
  onFilter,
  anchorRef = null,
  fallbackRef = null,
  onDismiss = null,
  ignoreRef = null,
  onBack = null
}) {
  const bodyRef = useRef(null)
  const panelRef = useRef(null)
  // 浮层不遮页面（还要继续在输入框里打字），但点浮层和输入条以外的地方应当收起：
  // 之前只有 Esc 与输入变化能关掉它，点一下对话区它就一直挂着。判定与模型面板共用
  // `usePopoverDismiss`——「点自己的按钮反而关不上」这类分叉不该有第二份实现。
  usePopoverDismiss({
    active: Boolean(onDismiss),
    name: 'completion',
    ref: panelRef,
    ignoreRef,
    onDismiss: onDismiss || undefined
  })
  const items = options || []
  const isCapabilities = Boolean(onFilter)
  const pinnedHeightRef = useRef(0)
  const [pinnedHeight, setPinnedHeight] = useState(0)
  // 高度只钉在能力浮层上（`@` 文件补全跟着内容走，边打字边收是它该有的样子）。
  // 列表外的高度包括 head、footer 和面板边框。
  useLayoutEffect(() => {
    if (!isCapabilities) return
    const body = bodyRef.current
    if (!body) return
    const fit = body.parentElement.offsetHeight - body.clientHeight + body.scrollHeight
    if (fit > pinnedHeightRef.current) {
      pinnedHeightRef.current = fit
      setPinnedHeight(fit)
    }
  }, [isCapabilities, items.length])

  useEffect(() => {
    const body = bodyRef.current
    if (!body) return
    const row = body.querySelector('[aria-selected="true"]')
    if (!row) return
    // 自己算偏移而不调 scrollIntoView：后者会连带滚动祖先（对话区、窗口），浮层只该动自己的列表
    const box = body.getBoundingClientRect()
    const rect = row.getBoundingClientRect()
    if (rect.top < box.top) body.scrollTop -= box.top - rect.top
    else if (rect.bottom > box.bottom) body.scrollTop += rect.bottom - box.bottom
  }, [activeIndex, items.length])

  return (
    <QuickPickDialog
      panelRef={panelRef}
      title={title} icon={isCapabilities ? <IconPuzzle size={15} /> : <IconAt size={15} />}
      anchorRef={anchorRef} fallbackRef={fallbackRef}
      className={`chat-completion-palette${isCapabilities ? ' is-capabilities' : ''}`}
      style={isCapabilities && pinnedHeight ? { height: pinnedHeight } : undefined}
      headerExtra={<>
        {onBack && (
          <button
            type="button"
            className="chat-completion-back"
            title="返回上一级"
            onMouseDown={(event) => event.preventDefault()}
            onClick={onBack}
          >
            <IconChevronLeft size={13} />
            返回
          </button>
        )}
        {items.length > 0 && (
          <span className="chat-completion-count mica-picker-meta">{items.length} 项</span>
        )}
        {onFilter && (
          <div className="chat-completion-filters" aria-label="补全类型筛选">
            {[
              ['skill', 'Skill'],
              ['mcp', 'MCP'],
              ['mode', 'Mode']
            ].map(([kind, label]) => (
              <button
                key={kind}
                type="button"
                aria-pressed={filter === kind}
                className={filter === kind ? 'is-active' : ''}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => onFilter(filter === kind ? null : kind)}
              >
                {label}
              </button>
            ))}
          </div>
        )}
      </>}
    >
      <div
        ref={bodyRef}
        className="quick-pick-list chat-completion-list"
        role="listbox"
        aria-label={title}
      >
        {items.length === 0 && <p className="quick-pick-empty">{emptyText}</p>}
        {/* 能力浮层按来源分节（插件 / 项目目录 / 用户目录 / 内置…）：skill 一多，
            先分清「这是哪来的」比逐条读名字快。分组结果由 `filterSlashCompletionOptions`
            稳定排序，同一分类的条目一定相邻，这里只负责在换类时插一行小标题。 */}
        {items.map((item, index) => {
          const group = completionGroup(item)
          const previous = index > 0 ? completionGroup(items[index - 1]) : null
          const heading = group && group.key !== previous?.key ? group.label : ''
          return (
            <Fragment key={item.key}>
              {heading && (
                <div className="chat-completion-group" role="presentation">
                  {heading}
                </div>
              )}
              <button
                type="button"
                role="option"
                aria-selected={index === activeIndex}
                className={`quick-pick-option mica-picker-row${index === activeIndex ? ' is-highlighted' : ''}`}
                // 悬停给出处：skill 是 SKILL.md 的绝对路径（插入的也是它），MCP 是配置位置
                title={completionTitle(item)}
                onMouseMove={() => onActiveIndex(index)}
                // 保留 textarea 的焦点，点击时插入。
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => onSelect(item)}
              >
                <HighlightedLabel text={item.label} highlights={item.highlights} />
                <span className="chat-command-description mica-picker-meta">
                  <HighlightedText
                    text={item.description || ''}
                    highlights={item.descriptionHighlights}
                  />
                </span>
                <CompletionKindTag kind={item.kind} />
              </button>
            </Fragment>
          )
        })}
      </div>
      <footer className="quick-pick-status">
        <span>{onBack ? '↑↓ 选择 · Enter/Tab 插入 · Esc 返回' : '↑↓ 选择 · Enter/Tab 插入 · Esc 关闭'}</span>
      </footer>
    </QuickPickDialog>
  )
}

/**
 * 候选的类型标记。
 *
 * 只认 `/` 浮层里的这几类：skill、MCP server、模式（`mode`，如 Thread）与插件声明的条目（`prompt`）。`@` 文件补全的
 * `file` 不画标记——那里一整屏都是文件，标一排「file」只是噪声。
 */
// 标签只管「这一条是什么」：来源（`mica · plugin ·`）在悬停提示里说清归属，所以不另设一枚
// `plugin` 筛选——插件声明的提示词与按需文档本来就分属两个类型。
// `plugin` 只有收起来的「插件」那一项在用：它本身不是能力类型，标出「这一行是插件带来的」。
const COMPLETION_KIND_LABELS = { skill: 'Skill', mcp: 'MCP', mode: 'Mode', prompt: 'prompt', plugin: '插件' }

function CompletionKindTag({ kind }) {
  const label = COMPLETION_KIND_LABELS[kind]
  if (!label) return null
  return <span className={`chat-command-kind mica-picker-meta is-${kind}`}>{label}</span>
}

/**
 * 悬停提示：说明全文 + 出处（插件 id / 配置文件）+「会插进去的东西」。
 *
 * 行上不再显示来源（`mica · plugin · computer-use` 太长，右侧只留一枚类型标签），出处整个
 * 挪到了这里。后两行与出处各自的 `detail` 相同，所以重复的那一段不再写第二遍。
 */
function completionTitle(item) {
  if (Array.isArray(item.pluginItems)) {
    return [`插件（${item.pluginItems.length} 项）`, 'Enter 展开'].join('\n')
  }
  const lines = [item.label, item.description, item.source?.detail, item.path].filter(Boolean)
  return [...new Set(lines)].join('\n') || undefined
}

/** 把标出的字符包成 `<mark>`，其余原样输出（下标是文本的字符下标）。 */
function HighlightedText({ text, highlights }) {
  const value = String(text ?? '')
  const marked = new Set(
    (Array.isArray(highlights) ? highlights : []).filter(
      (index) => Number.isInteger(index) && index >= 0 && index < value.length
    )
  )
  if (marked.size === 0) return value

  const parts = []
  let buffer = ''
  let bufferMarked = false
  const flush = () => {
    if (!buffer) return
    parts.push(bufferMarked ? <mark key={parts.length}>{buffer}</mark> : buffer)
    buffer = ''
  }
  for (let index = 0; index < value.length; index += 1) {
    const isMarked = marked.has(index)
    if (isMarked !== bufferMarked) {
      flush()
      bufferMarked = isMarked
    }
    buffer += value[index]
  }
  flush()
  return parts
}

/** 名称保留输入文本语义，与说明共用匹配高亮。 */
function HighlightedLabel({ text, highlights }) {
  return (
    <code className="mica-picker-label">
      <HighlightedText text={text} highlights={highlights} />
    </code>
  )
}
