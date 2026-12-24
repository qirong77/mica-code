import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  IconCheck,
  IconChevronDown,
  IconChevronLeft,
  IconChevronRight,
  IconSearch,
  IconUserCircle,
  IconX
} from '@tabler/icons-react'
import { ArcoAction, clickCameFromTextSelection, Input, MenuItem, MenuList, PluginIcon, refocusPickerInputOnKeyDown, Select } from '@mica-config-ui/web'
import { highlightedModelId, modelTriggerLabel, resolveEffortPanel } from './chat-model-identity'
import { beginSheetDrag } from './sheet-drag'

const EFFORT_LABELS = {
  none: '不请求推理', minimal: '最少推理', low: '轻量推理', medium: '默认推理',
  high: '深度推理', xhigh: '超强推理', max: '最强推理', on: '开启推理'
}

const popupProps = {
  popupAlign: { top: 6 },
  boundaryDistance: { left: 8, top: 8 },
  escToClose: true,
  // 和顶栏的目录 / 分支、输入框上的「更多」一致：悬停展开列表，点一下就能选。
  mouseEnterDelay: 140,
  mouseLeaveDelay: 160
}

function PickerEmpty({ catalog, empty }) {
  return <span className="composer-picker-empty" role="status">
    {catalog?.error || (catalog?.loading ? '正在加载…' : empty)}
  </span>
}

// 标签右上角的 ×：悬停标签时才露出来（触屏常驻），点它取消这次选择而不是打开面板。
// 只有「还没生效」的选择才有这枚 ×——插件标签看视图给的 `tag.clear`（点了执行哪个
// 动作），角色标签看宿主的待生效覆盖；已经生效（跑过一轮）的选择不画 ×，保持原语义。
function TagClearButton({ label, onClear }) {
  return (
    <ArcoAction
      iconOnly
      className="composer-tag-clear"
      aria-label={label}
      title={label}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => {
        event.stopPropagation()
        onClear()
      }}
    >
      <IconX size={10} aria-hidden="true" />
    </ArcoAction>
  )
}

// 手机把已选上下文放在输入文字上方。已生效的角色只读、插件标签仍然可以打开面板；
// 还没生效的角色（只选了还没跑一轮）多一枚 × 可以取消，插件标签同理看 `tag.clear`。
export function ComposerTags({
  isMobile,
  role,
  roleClearable = false,
  onClearRole,
  tags,
  openPanel,
  onToggle,
  onClearTag
}) {
  const buttons = tags.map(({ panel, tag }) => {
    const button = (
      <ArcoAction
        key={`composer-tag:${panel.id}`}
        type="button"
        className={`composer-mode-tag mica-arco-row${openPanel === panel.id ? ' is-open' : ''}`}
        aria-expanded={openPanel === panel.id}
        aria-label={isMobile ? `${panel.label} · ${tag.label}` : undefined}
        title={tag.title || `${panel.label} · 点击开/关侧栏`}
        onClick={() => onToggle(panel.id)}
      >
        <PluginIcon name={tag.icon || panel.icon} size={14} />
        <span className="composer-mode-tag-label">{tag.label}</span>
        {isMobile && <IconChevronRight size={13} aria-hidden="true" />}
      </ArcoAction>
    )
    if (!tag.clear?.action || !onClearTag) return button
    return (
      <span key={`composer-tag:${panel.id}`} className="composer-tag-wrap">
        {button}
        <TagClearButton
          label={tag.clear.label || `取消${panel.label}「${tag.label}」`}
          onClear={() => onClearTag(panel, tag)}
        />
      </span>
    )
  })
  if (!isMobile) return buttons
  const showRole = role && role !== 'default'
  if (!showRole && !buttons.length) return null
  const clearRole = roleClearable && onClearRole
  return (
    <div className="composer-context" role="group" aria-label="当前会话上下文">
      {showRole && (
        <span
          className={`composer-mode-tag composer-role-tag composer-tag-wrap${clearRole ? ' has-clear' : ''}`}
          title={clearRole ? `待生效角色「${role}」（尚未开始运行）` : `本会话角色已固定为「${role}」`}
        >
          <IconUserCircle size={16} aria-hidden="true" />
          <span className="sr-only">已固定角色</span>
          <span className="composer-mode-tag-label">{role}</span>
          {clearRole && <TagClearButton label={`取消角色「${role}」`} onClear={onClearRole} />}
        </span>
      )}
      {buttons}
    </div>
  )
}

// 窄屏二级菜单沿用「+」的锚点和键盘导航，不在侧面另开一层。
export function MobileComposerChoices({ title, items, loading, error, onBack, onClose, onSelect }) {
  const [query, setQuery] = useState('')
  const menuRef = useRef(null)
  const needle = query.trim().toLocaleLowerCase()
  const matches = needle
    ? items.filter((item) =>
        [item.label, item.hint].some((text) => text?.toLocaleLowerCase().includes(needle))
      )
    : items
  return (
    <div className="chat-composer-more-menu mica-picker-surface">
      <div className="composer-choice-head">
        <ArcoAction iconOnly aria-label="返回更多操作" onClick={onBack}>
          <IconChevronLeft size={19} />
        </ArcoAction>
        <span className="mica-picker-label" title={title}>{title}</span>
        <ArcoAction iconOnly aria-label="关闭选择" onClick={onClose}>
          <IconX size={18} />
        </ArcoAction>
      </div>
      {(items.length > 6 || query) && (
        <div className="composer-choice-search">
          <Input
            allowClear
            height={38}
            value={query}
            aria-label="搜索选项"
            placeholder="搜索名称或说明"
            onChange={(value) => {
              setQuery(value)
              menuRef.current.scrollTop = 0
            }}
            onKeyDown={(event) => {
              if (event.key !== 'ArrowDown' || event.nativeEvent.isComposing) return
              event.preventDefault()
              menuRef.current?.querySelector('button:enabled')?.focus()
            }}
          />
        </div>
      )}
      <MenuList ref={menuRef} autoFocus className="composer-choices" aria-label={title} onClose={onClose}>
        {matches.length ? matches.map((item, index) => (
          <MenuItem
            key={`${item.action}:${item.key || ''}:${index}`}
            className="mica-picker-row"
            selected={item.selected}
            disabled={item.disabled}
            danger={item.tone === 'danger'}
            onClick={() => onSelect(item)}
          >
            <span className="composer-choice-copy">
              <span className="mica-picker-label" title={item.label}>{item.label}</span>
              {item.hint && <span className="mica-picker-meta" title={item.hint}>{item.hint}</span>}
            </span>
            {item.selected && <IconCheck size={17} aria-hidden="true" />}
          </MenuItem>
        )) : (
          <PickerEmpty catalog={{ loading, error }} empty={needle ? '没有匹配的选项' : '暂时没有可选项'} />
        )}
      </MenuList>
    </div>
  )
}

function labelPicker(handle, label) {
  // Arco 2.66 forwards data attributes but not the accessible name to its combobox.
  const root = handle?.getRootDOMNode?.()
  root?.setAttribute('aria-label', label)
  root?.querySelector('input')?.setAttribute('aria-label', label)
}

const MODEL_PANEL_WIDTH = 520
const MODEL_PANEL_HEIGHT = 384
/** 面板里按词找模型：服务商名命中就整组留下，否则逐条比名字与 id。 */
function filterModelGroups(options, query) {
  const needle = String(query || '').trim().toLocaleLowerCase()
  if (!needle) return options
  const groups = []
  for (const group of options) {
    const groupHit = String(group.label || '').toLocaleLowerCase().includes(needle)
    const children = groupHit
      ? group.children || []
      : (group.children || []).filter((model) =>
          `${model.label || ''} ${model.value || ''}`.toLocaleLowerCase().includes(needle)
        )
    if (children.length) groups.push({ ...group, children })
  }
  return groups
}

function modelShortName(modelId) {
  const id = String(modelId || '')
  const index = id.lastIndexOf('/')
  return index >= 0 ? id.slice(index + 1) : id
}

/**
 * 模型与推理强度：一个固定宽高的面板（左列模型、右列推理强度），不再用会按目录伸缩的
 * 级联弹层。左列搜索框在面板里，行高固定，指针换行时不会跳。
 *
 * 两列是**二级**关系：左列高亮哪一行（悬停或方向键都算），右列就换成那个模型自己声明的
 * 档位；点档位等于「这个模型 + 这一档」一次定下来，不必先点模型再回头点档位。
 *
 * 面板 portal 到 body、按触发器 rect 定位：既不受输入条容器的夹取，也不会把整条输入框
 * 撑开。收起时整块卸载，不留空弹层（空 options 闪「没有可用模型」就是这么来的）。
 */
export function ComposerModelPicker({
  isMobile = false,
  catalog,
  value,
  open,
  disabled,
  onVisibleChange,
  onSelect,
  onEscape,
  effortsByModel = null,
  effort = null,
  onSelectEffort
}) {
  const triggerRef = useRef(null)
  const panelRef = useRef(null)
  const searchRef = useRef(null)
  const modelListRef = useRef(null)
  // 模型行上拖选过之后焦点停在行上：下一次键入时才还给搜索框（松手时 focus 会清掉选区）。
  useEffect(() => {
    if (!open) return undefined
    const onKey = (event) => {
      const input = searchRef.current?.dom ?? searchRef.current
      if (refocusPickerInputOnKeyDown(event, input, modelListRef.current)) event.preventDefault()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open])
  const hovering = useRef(false)
  const [query, setQuery] = useState('')
  const [activeId, setActiveId] = useState(value || '')
  const [position, setPosition] = useState(null)

  const groups = useMemo(() => filterModelGroups(catalog?.options ?? [], query), [catalog?.options, query])
  const models = useMemo(() => groups.flatMap((group) => group.children || []), [groups])
  // 左列高亮的那一行：被搜索过滤掉时落到第一行（见 `highlightedModelId`）。
  const highlighted = useMemo(() => highlightedModelId(models, activeId), [models, activeId])
  // 右栏跟着左列高亮的那一行：那个模型自己声明的档位、它实际会发出去的那一档。
  // 键盘换行与鼠标悬停改的是同一份 `activeId`，两条路都不用手工同步。
  const sideModel = highlighted || value
  const { levels: sideLevels, effort: sideEffort } = resolveEffortPanel({
    modelId: sideModel,
    selectedModel: value,
    effort,
    effortsByModel
  })
  const empty = catalog?.error
    ? catalog.error
    : catalog?.loading
      ? '正在加载…'
      : query
        ? '没有匹配的模型'
        : '没有可用模型'

  // 每次展开都从当前模型开始：上一次可能停在别的行上，再打开不该接着那份高亮。
  useLayoutEffect(() => {
    if (!open) return
    setQuery('')
    setActiveId(value || '')
  }, [open, value])

  // 固定宽高、贴着触发器右缘：面板不随模型多少伸缩，指针底下那几行也就不会动。
  useLayoutEffect(() => {
    if (!open || isMobile) {
      setPosition(null)
      return undefined
    }
    const place = () => {
      const trigger = triggerRef.current
      if (!trigger) return
      const rect = trigger.getBoundingClientRect()
      const width = Math.min(MODEL_PANEL_WIDTH, window.innerWidth - 16)
      const height = Math.min(MODEL_PANEL_HEIGHT, window.innerHeight - 16)
      const left = Math.max(8, Math.min(rect.right - width, window.innerWidth - width - 8))
      // 输入条贴着窗口底部：优先向上展开，上面放不下才翻到下方。
      const top =
        rect.top - 8 >= height
          ? rect.top - height - 8
          : Math.max(8, Math.min(rect.bottom + 8, window.innerHeight - height - 8))
      setPosition((prev) => prev?.left === left && prev.top === top && prev.width === width && prev.height === height
        ? prev : { left, top, width, height })
    }
    place()
    window.addEventListener('resize', place)
    window.addEventListener('scroll', place, true)
    return () => {
      window.removeEventListener('resize', place)
      window.removeEventListener('scroll', place, true)
    }
  }, [isMobile, open])

  // 高亮底片和行共用滚动坐标系，分组标题、过滤、触屏行高都以真实行盒为准。
  // 键盘或重新打开时才滚列表，悬停在半露的行上不能让它在鼠标下移动。
  useLayoutEffect(() => {
    const list = modelListRef.current
    if (!list) return
    const row = highlighted && list.querySelector(`[data-model-id="${CSS.escape(highlighted)}"]`)
    if (!row) {
      list.removeAttribute('data-cursor')
      return
    }
    const top = row.offsetTop
    const height = row.offsetHeight
    list.style.setProperty('--model-y', `${top}px`)
    list.style.setProperty('--model-height', `${height}px`)
    list.setAttribute('data-cursor', '')
    if (hovering.current) return
    if (top < list.scrollTop) list.scrollTop = top
    else if (top + height > list.scrollTop + list.clientHeight) {
      list.scrollTop = top + height - list.clientHeight
    }
  }, [highlighted, groups, position, isMobile, open])

  // 点面板外收起：面板 portal 在 body 上，容器的 pointerleave 判断不到它。
  useEffect(() => {
    if (!open) return undefined
    const onPointerDown = (event) => {
      if (panelRef.current?.contains(event.target)) return
      if (triggerRef.current?.contains(event.target)) return
      onVisibleChange(false)
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    return () => document.removeEventListener('pointerdown', onPointerDown, true)
  }, [onVisibleChange, open])

  const choose = useCallback(
    (modelId) => {
      if (modelId) onSelect(modelId)
    },
    [onSelect]
  )

  const move = (delta) => {
    if (!models.length) return
    const current = models.findIndex((model) => model.value === highlighted)
    const index = Math.max(0, Math.min(models.length - 1, (current < 0 ? 0 : current) + delta))
    const next = models[index]
    if (!next) return
    hovering.current = false
    setActiveId(next.value)
  }

  const onSearchKeyDown = (event) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      move(event.key === 'ArrowDown' ? 1 : -1)
      return
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      choose(highlighted)
      return
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      onEscape()
    }
  }

  // 模型名可截断，档位在右侧独立保留。没有档位的模型不显示分隔符。
  const effortLabel = effort && effort !== '—' ? effort : ''
  const modelLabel = modelTriggerLabel(value)
  const label = [modelLabel, effortLabel].filter(Boolean).join(' · ')
  const compactLabel = [modelShortName(modelLabel), effortLabel].filter(Boolean).join(' · ')
  return (
    <div className="composer-picker composer-model-picker">
      <ArcoAction
        ref={triggerRef}
        type="button"
        className="composer-picker-trigger"
        disabled={disabled}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`模型：${label || '未选择'}`}
        title={value || label || '选择模型'}
        onClick={() => {
          if (open) {
            onVisibleChange(false)
            return
          }
          hovering.current = false
          onVisibleChange(true)
          if (!isMobile) requestAnimationFrame(() => searchRef.current?.focus())
        }}
      >
        <span className="composer-picker-trigger-label">
          {isMobile ? compactLabel || '选择模型' : modelLabel || '选择模型'}
        </span>
        {!isMobile && modelLabel && effortLabel && (
          <span className="composer-model-effort" title={EFFORT_LABELS[effortLabel] || effortLabel}>
            {effortLabel}
          </span>
        )}
        {isMobile && <IconChevronDown size={14} aria-hidden="true" />}
      </ArcoAction>
      {open &&
        (isMobile || position) &&
        createPortal(
          <div
            ref={panelRef}
            className="composer-model-panel mica-picker-surface"
            data-mobile={isMobile || undefined}
            role="dialog"
            aria-label="选择模型与推理强度"
            style={isMobile ? undefined : {
              left: position.left,
              top: position.top,
              width: position.width,
              height: position.height
            }}
          >
            {isMobile && (
              <header className="composer-model-panel-header" onPointerDown={(event) => beginSheetDrag(event, () => onVisibleChange(false))}>
                选择模型与推理强度
                <ArcoAction iconOnly aria-label="关闭模型选择" onClick={() => onVisibleChange(false)}>
                  <IconX size={18} />
                </ArcoAction>
              </header>
            )}
            <div className="composer-model-panel-body">
              <div className="composer-model-panel-main">
                <div className="composer-model-panel-search">
                  <Input
                    ref={searchRef}
                    height={isMobile ? 40 : 28}
                    prefix={<IconSearch size={13} aria-hidden="true" />}
                    value={query}
                    placeholder="搜索模型…"
                    aria-label="搜索模型"
                    onFocus={() => { hovering.current = false }}
                    onInput={() => { hovering.current = false }}
                    onChange={setQuery}
                    onKeyDown={onSearchKeyDown}
                  />
                </div>
                <div
                  ref={modelListRef}
                  className="composer-model-panel-list"
                  role="listbox"
                  aria-label="模型"
                >
                  {models.length ? (
                    groups.map((group) => (
                      <div key={group.value} className="composer-model-panel-group">
                        <p className="composer-model-panel-group-title" title={group.label}>
                          {group.label}
                        </p>
                        {(group.children || []).map((model) => {
                          const selected = model.value === value
                          const active = model.value === highlighted
                          return (
                            <ArcoAction
                              key={model.value}
                              type="button"
                              role="option"
                              aria-selected={selected}
                              data-model-id={model.value}
                              className="composer-model-panel-row mica-picker-row mica-arco-row"
                              data-active={active}
                              title={model.value}
                              onPointerMove={(event) => {
                                if (event.pointerType === 'touch' || active || (event.buttons & 1) !== 0) return
                                hovering.current = true
                                setActiveId(model.value)
                              }}
                              onFocus={() => {
                                hovering.current = false
                                setActiveId(model.value)
                              }}
                              onClick={(event) => {
                                // 模型名可拖选复制，松手不切换模型。
                                if (clickCameFromTextSelection(event)) return
                                choose(model.value)
                              }}
                            >
                              <span className="composer-model-panel-row-label">{model.label}</span>
                              {selected && <IconCheck size={13} />}
                            </ArcoAction>
                          )
                        })}
                      </div>
                    ))
                  ) : (
                    <p className="composer-picker-empty">{empty}</p>
                  )}
                </div>
              </div>
              <div className="composer-model-panel-side">
                <p className="composer-model-panel-side-title">
                  推理强度
                  <span title={sideModel || ''}>{modelShortName(sideModel)}</span>
                </p>
                {sideLevels.length ? (
                  <div key={sideLevels.join(':')} className="composer-model-levels" role="radiogroup" aria-label="推理强度">
                    {sideLevels.map((level) => (
                      <ArcoAction
                        key={level}
                        type="button"
                        role="radio"
                        aria-checked={level === sideEffort}
                        className="composer-model-panel-effort mica-picker-row mica-arco-row"
                        // 行上写模型自己声明的档位名（`high` / `xhigh` 这类就是发给模型的
                        // 那个值），中文说明只放悬停提示——两处都写会让人对不上请求里的参数。
                        title={EFFORT_LABELS[level] || level}
                        // 高亮的就是当前模型时只改档位；悬停在别的模型上就把那一行一起定下来。
                        onClick={(event) => {
                          if (clickCameFromTextSelection(event)) return
                          onSelectEffort?.(level, sideModel === value ? undefined : sideModel)
                        }}
                      >
                        <span className="composer-model-panel-row-label">{level}</span>
                        {level === sideEffort && <IconCheck size={13} />}
                      </ArcoAction>
                    ))}
                  </div>
                ) : (
                  <p className="composer-picker-empty">这个模型不提供推理强度</p>
                )}
              </div>
            </div>
            <div className="composer-model-panel-foot">
              <span title={value || ''}>{modelShortName(value) || '未选择模型'}</span>
              {effort && <span>{effort}</span>}
            </div>
          </div>,
          document.body
        )}
    </div>
  )
}

export function ComposerRolePicker({ catalog, value, open, disabled, locked = false, onClear, onVisibleChange, onSelect, onEscape }) {
  const labelRef = useCallback((handle) => labelPicker(handle, '角色'), [])
  const hovering = useRef(false)
  const options = catalog?.options ?? []
  const label = value === 'default' ? '默认角色' : value
  return (
    <div className={`composer-picker composer-role-picker${onClear ? ' composer-tag-wrap' : ''}`}
      title={locked ? `角色已确定为「${label}」，本会话内不能更改` : undefined}
      onPointerEnter={(event) => {
        if (event.pointerType !== 'touch') hovering.current = true
      }}
      onPointerLeave={() => {
        hovering.current = false
      }}
      onKeyDownCapture={(event) => {
      if (!open || event.key !== 'Escape' || event.nativeEvent.isComposing || event.keyCode === 229) return
      event.preventDefault()
      event.stopPropagation()
      onEscape()
      }}>
      <Select
        ref={labelRef}
        size="mini"
        value={value}
        disabled={disabled || locked}
        popupVisible={open}
        trigger={['click', 'hover']}
        onVisibleChange={(visible) => {
          if (visible) onVisibleChange(true)
          else if (!hovering.current) onVisibleChange(false)
        }}
        prefix={<PluginIcon name="mascot-role-switch" variant="brand" size={16} />}
        showSearch
        renderFormat={() => label}
        filterOption={(query, option) => options.some((item) => item.value === option.props.value &&
          [item.label, item.detail].some((text) => text?.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())))}
        notFoundContent={<PickerEmpty catalog={catalog} empty="没有匹配的角色" />}
        dropdownMenuClassName="composer-role-menu"
        getPopupContainer={(node) => node.parentElement}
        triggerProps={{ ...popupProps, position: 'tl', autoAlignPopupWidth: false, style: { width: 'min(288px, calc(100vw - 16px))' } }}
        onChange={onSelect}
      >
        {options.map((role) => (
          <Select.Option key={role.value} value={role.value} title={role.detail ? `${role.label} · ${role.detail}` : role.label}>
            <span className="composer-role-option">
              <span>{role.label}</span>
              {role.detail && <small>{role.detail}</small>}
            </span>
          </Select.Option>
        ))}
      </Select>
      {onClear && <TagClearButton label={`取消角色「${label}」（尚未开始运行）`} onClear={onClear} />}
    </div>
  )
}
