import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { IconCheck, IconRobot, IconSearch } from '@tabler/icons-react'
import { Select } from '@mica-config-ui/web'
import { modelTriggerLabel } from './chat-model-identity'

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

function labelPicker(handle, label) {
  // Arco 2.66 forwards data attributes but not the accessible name to its combobox.
  const root = handle?.getRootDOMNode?.()
  root?.setAttribute('aria-label', label)
  root?.querySelector('input')?.setAttribute('aria-label', label)
}

const MODEL_PANEL_WIDTH = 520
const MODEL_PANEL_HEIGHT = 384
const HOVER_OPEN_DELAY = 140
const HOVER_CLOSE_DELAY = 160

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
 * 级联弹层。左列搜索框在面板里，行高固定，指针换行时不会跳；右列直接改当前模型的档位。
 *
 * 面板 portal 到 body、按触发器 rect 定位：既不受输入条容器的夹取，也不会把整条输入框
 * 撑开。收起时整块卸载，不留空弹层（空 options 闪「没有可用模型」就是这么来的）。
 */
export function ComposerModelPicker({
  catalog,
  value,
  open,
  disabled,
  onVisibleChange,
  onSelect,
  onEscape,
  efforts,
  effort = null,
  onSelectEffort
}) {
  const triggerRef = useRef(null)
  const panelRef = useRef(null)
  const searchRef = useRef(null)
  const hoverTimer = useRef(0)
  const [query, setQuery] = useState('')
  const [activeId, setActiveId] = useState(value || '')
  const [position, setPosition] = useState(null)

  const options = catalog?.options ?? []
  const groups = useMemo(() => filterModelGroups(options, query), [options, query])
  const models = useMemo(() => groups.flatMap((group) => group.children || []), [groups])
  const empty = catalog?.error
    ? catalog.error
    : catalog?.loading
      ? '正在加载…'
      : query
        ? '没有匹配的模型'
        : '没有可用模型'

  // 每次展开都从当前模型开始：上一次可能停在别的行上，再打开不该接着那份高亮。
  useEffect(() => {
    if (!open) return
    setQuery('')
    setActiveId(value || '')
  }, [open, value])

  // 固定宽高、贴着触发器右缘：面板不随模型多少伸缩，指针底下那几行也就不会动。
  useLayoutEffect(() => {
    if (!open) {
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
      setPosition({ left, top, width, height })
    }
    place()
    window.addEventListener('resize', place)
    window.addEventListener('scroll', place, true)
    return () => {
      window.removeEventListener('resize', place)
      window.removeEventListener('scroll', place, true)
    }
  }, [open])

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

  useEffect(() => () => window.clearTimeout(hoverTimer.current), [])

  const hoverOpen = () => {
    window.clearTimeout(hoverTimer.current)
    if (open) return
    hoverTimer.current = window.setTimeout(() => {
      if (!disabled) onVisibleChange(true)
    }, HOVER_OPEN_DELAY)
  }
  const hoverClose = () => {
    window.clearTimeout(hoverTimer.current)
    hoverTimer.current = window.setTimeout(() => {
      // 指针可能已经从触发器移到面板里：面板 portal 到 body，不在触发器的子树里。
      if (triggerRef.current?.matches(':hover') || panelRef.current?.matches(':hover')) return
      onVisibleChange(false)
    }, HOVER_CLOSE_DELAY)
  }

  const choose = useCallback(
    (modelId) => {
      if (modelId) onSelect(modelId)
    },
    [onSelect]
  )

  const move = (delta) => {
    if (!models.length) return
    const current = models.findIndex((model) => model.value === activeId)
    const index = Math.max(0, Math.min(models.length - 1, (current < 0 ? 0 : current) + delta))
    const next = models[index]
    if (!next) return
    setActiveId(next.value)
    panelRef.current
      ?.querySelector(`[data-model-id="${CSS.escape(next.value)}"]`)
      ?.scrollIntoView({ block: 'nearest' })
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
      choose(activeId)
      return
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      onEscape()
    }
  }

  // 模型与推理强度合并成一枚触发器：`openai/gpt-6.2-sol_medium`。模型没有档位
  // （`resolveDisplayedEffort` 给的是「—」）时只写模型 id，别缀一个假档位上去。
  const effortLabel = effort && effort !== '—' ? effort : ''
  const modelLabel = modelTriggerLabel(value)
  const label = modelLabel && effortLabel ? `${modelLabel}_${effortLabel}` : modelLabel
  return (
    <div className="composer-picker composer-model-picker" data-no-chat-focus>
      <button
        ref={triggerRef}
        type="button"
        className="composer-picker-trigger"
        disabled={disabled}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`模型：${label || '未选择'}`}
        title={value || label || '选择模型'}
        onPointerEnter={(event) => {
          if (event.pointerType !== 'touch') hoverOpen()
        }}
        onPointerLeave={() => {
          if (open) hoverClose()
        }}
        onClick={() => {
          window.clearTimeout(hoverTimer.current)
          if (open) {
            onVisibleChange(false)
            return
          }
          onVisibleChange(true)
          requestAnimationFrame(() => searchRef.current?.focus())
        }}
      >
        <span className="composer-picker-trigger-label">{label}</span>
      </button>
      {open &&
        position &&
        createPortal(
          <div
            ref={panelRef}
            className="composer-model-panel"
            data-no-chat-focus
            role="dialog"
            aria-label="选择模型与推理强度"
            style={{
              left: position.left,
              top: position.top,
              width: position.width,
              height: position.height
            }}
            onPointerEnter={() => window.clearTimeout(hoverTimer.current)}
            onPointerLeave={() => hoverClose()}
          >
            <div className="composer-model-panel-body">
              <div className="composer-model-panel-main">
                <label className="composer-model-panel-search">
                  <IconSearch size={13} />
                  <input
                    ref={searchRef}
                    value={query}
                    placeholder="搜索模型…"
                    aria-label="搜索模型"
                    onChange={(event) => setQuery(event.target.value)}
                    onKeyDown={onSearchKeyDown}
                  />
                </label>
                <div className="composer-model-panel-list" role="listbox" aria-label="模型">
                  {models.length ? (
                    groups.map((group) => (
                      <div key={group.value} className="composer-model-panel-group">
                        <p className="composer-model-panel-group-title" title={group.label}>
                          {group.label}
                        </p>
                        {(group.children || []).map((model) => {
                          const selected = model.value === value
                          const active = model.value === activeId
                          return (
                            <button
                              key={model.value}
                              type="button"
                              role="option"
                              aria-selected={selected}
                              data-model-id={model.value}
                              className={`composer-model-panel-row${active ? ' is-active' : ''}${selected ? ' is-selected' : ''}`}
                              title={model.value}
                              onPointerEnter={() => setActiveId(model.value)}
                              onClick={() => choose(model.value)}
                            >
                              <span className="composer-model-panel-row-label">{model.label}</span>
                              {selected && <IconCheck size={13} />}
                            </button>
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
                  <span title={value || ''}>{modelShortName(value)}</span>
                </p>
                {efforts?.length ? (
                  <div role="radiogroup" aria-label="推理强度">
                    {efforts.map((level) => (
                      <button
                        key={level}
                        type="button"
                        role="radio"
                        aria-checked={level === effort}
                        className={`composer-model-panel-effort${level === effort ? ' is-active' : ''}`}
                        // 行上写模型自己声明的档位名（`high` / `xhigh` 这类就是发给模型的
                        // 那个值），中文说明只放悬停提示——两处都写会让人对不上请求里的参数。
                        title={EFFORT_LABELS[level] || level}
                        onClick={() => onSelectEffort?.(level)}
                      >
                        <span>{level}</span>
                        {level === effort && <IconCheck size={13} />}
                      </button>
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

export function ComposerRolePicker({ catalog, value, open, disabled, onVisibleChange, onSelect, onEscape }) {
  const labelRef = useCallback((handle) => labelPicker(handle, '角色'), [])
  const hovering = useRef(false)
  const options = catalog?.options ?? []
  const label = value === 'default' ? '默认角色' : value
  return (
    <div className="composer-picker composer-role-picker" data-no-chat-focus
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
        disabled={disabled}
        popupVisible={open}
        trigger={['click', 'hover']}
        onVisibleChange={(visible) => {
          if (visible) onVisibleChange(true)
          else if (!hovering.current) onVisibleChange(false)
        }}
        prefix={<IconRobot size={14} />}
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
    </div>
  )
}
