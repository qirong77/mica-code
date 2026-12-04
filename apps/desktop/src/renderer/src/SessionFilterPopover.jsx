import { useCallback, useEffect, useRef, useState } from 'react'
import { ArcoAction, Button, Select } from '@mica-config-ui/web'
import { IconFilter } from '@tabler/icons-react'
import { useIsMobile } from './hooks'
import { SidebarCardPopover } from './PluginEntries'
import { SESSION_FILTER_MODES, cwdLabel } from './session-filter'

const filterHint = (mode) => (mode.hours ? `最近 ${mode.label}内更新过的会话` : '全部会话（默认）')

export const NEW_MACHINE_OPTION = '__new_machine__'

/**
 * Close the filter before leaving for Connections. Keeping this transition in
 * one helper makes the callback order explicit: the temporary popover must not
 * remain behind the full-page config surface.
 */
export function chooseMachineOption(value, { close, onNewMachine, onMachineChange } = {}) {
  if (value === NEW_MACHINE_OPTION) {
    close?.()
    onNewMachine?.()
    return 'new-machine'
  }
  onMachineChange?.(value || 'all')
  return 'machine'
}

/**
 * 侧栏筛选浮层。
 *
 * 它沿用 Connections 卡片的浮层位置和表面：贴着侧栏右边界、与触发按钮顶部对齐，
 * 用一块不透明卡片承接控件。控件本身纵向铺开，不再为了塞进一行而压缩字号和间距。
 */
export function SessionFilterPopover({
  filterMode,
  machines = [],
  localMachineId = null,
  machineId = 'all',
  cwdFilter,
  cwdChoices,
  filterActive,
  filterSummary,
  onChooseFilter,
  onCwdFilterChange,
  onMachineChange,
  onNewMachine,
  onReset
}) {
  const [open, setOpen] = useState(false)
  const anchorRef = useRef(null)
  const panelRef = useRef(null)
  const closeTimer = useRef(null)
  const isMobile = useIsMobile()
  const popupContainer = useCallback(() => panelRef.current ?? document.body, [])

  const openPanel = useCallback(() => {
    clearTimeout(closeTimer.current)
    setOpen(true)
  }, [])
  const closePanel = useCallback(() => {
    clearTimeout(closeTimer.current)
    setOpen(false)
  }, [])
  const scheduleClose = useCallback(() => {
    clearTimeout(closeTimer.current)
    closeTimer.current = setTimeout(() => setOpen(false), 160)
  }, [])

  useEffect(() => () => clearTimeout(closeTimer.current), [])

  useEffect(() => {
    if (!open) return undefined
    const onKeyDown = (event) => {
      if (event.key === 'Escape') closePanel()
    }
    const onPointerDown = (event) => {
      if (event.target.closest?.('[data-session-filter-card]')) return
      if (anchorRef.current?.contains(event.target)) return
      closePanel()
    }
    window.addEventListener('keydown', onKeyDown)
    document.addEventListener('pointerdown', onPointerDown)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      document.removeEventListener('pointerdown', onPointerDown)
    }
  }, [closePanel, open])

  const content = (
    <>
      <div className="session-filter-card-head">
        <div className="session-filter-card-heading">
          <span className="session-filter-title">会话筛选</span>
          <span className="session-filter-subtitle">{filterSummary || '全部机器 · 全部会话'}</span>
        </div>
        <Button
          variant="ghost"
          size="compact"
          className="session-filter-reset"
          disabled={!filterActive}
          onClick={onReset}
        >
          重置
        </Button>
      </div>

      <div className="session-filter-fields">
        {/* 字段用 div 而不是 label：Arco Select 内部有 <input>，把它包进 label 之后浏览器会把
            点击再转发给那个 input，Select 收到第二次切换信号，下拉刚展开就被关掉。 */}
        <div className="session-filter-field">
          <span className="session-filter-label">机器</span>
          <Select
            size="default"
            aria-label="机器"
            title="按创建会话的机器筛选"
            value={machineId}
            onChange={(value) =>
              chooseMachineOption(value, {
                close: closePanel,
                onNewMachine,
                onMachineChange
              })
            }
            options={[
              { value: 'all', label: '全部机器' },
              ...machines.map((machine) => ({
                value: machine.id,
                label:
                  machine.id === localMachineId
                    ? `${machine.name || '本机'}（本机）`
                    : machine.name || `${machine.id.slice(0, 8)}…`
              })),
              { value: NEW_MACHINE_OPTION, label: '＋ 新建机器…' }
            ]}
            className="session-filter-select session-filter-machine-select"
            getPopupContainer={popupContainer}
          />
        </div>
        <div className="session-filter-field">
          <span className="session-filter-label">时间范围</span>
          <div className="session-filter-time-tags" role="group" aria-label="时间范围">
            {SESSION_FILTER_MODES.filter((mode) =>
              ['4h', '12h', '24h', '3d', '7d'].includes(mode.id)
            ).map((mode) => (
              <button
                key={mode.id}
                type="button"
                className="session-filter-time-tag"
                aria-pressed={filterMode === mode.id}
                title={filterHint(mode)}
                onClick={() => onChooseFilter(filterMode === mode.id ? 'all' : mode.id)}
              >
                {mode.label}
              </button>
            ))}
          </div>
        </div>
        <div className="session-filter-field">
          <span className="session-filter-label">项目</span>
          <Select
            size="default"
            aria-label="项目"
            title={cwdFilter || '按项目（工作目录）筛选会话'}
            value={cwdFilter}
            onChange={(value) => onCwdFilterChange(value ?? '')}
            options={[
              { value: '', label: '全部项目' },
              ...cwdChoices.map((choice) => ({
                value: choice.cwd,
                label: cwdLabel(choice.cwd)
              }))
            ]}
            className="session-filter-select"
            allowSearch
            getPopupContainer={popupContainer}
          />
        </div>
      </div>
    </>
  )

  return (
    <>
      <div
        ref={anchorRef}
        className="session-filter-anchor"
        onMouseEnter={isMobile ? undefined : openPanel}
        onMouseLeave={isMobile ? undefined : scheduleClose}
      >
        <ArcoAction
          type="button"
          iconOnly
          title={filterActive ? `筛选：${filterSummary}` : '筛选会话'}
          aria-label={filterActive ? `筛选：${filterSummary}` : '筛选会话'}
          aria-expanded={open}
          onClick={() => setOpen(isMobile ? !open : true)}
          onFocus={isMobile ? undefined : openPanel}
          data-filter-active={filterActive}
          appearance="secondary"
          className="shrink-0 session-filter-trigger"
          style={{ width: 28, height: 28 }}
        >
          <IconFilter size={14} aria-hidden="true" />
        </ArcoAction>
        {isMobile && open ? (
          <div
            ref={panelRef}
            className="session-filter-card session-filter-card-mobile"
            data-session-filter-card
            role="group"
            aria-label="会话筛选"
          >
            {content}
          </div>
        ) : null}
      </div>
      {!isMobile && open ? (
        <SidebarCardPopover
          anchorRef={anchorRef}
          onPointerEnter={openPanel}
          onPointerLeave={scheduleClose}
          // 下拉挂在卡片节点里，卡片外层不能再裁切，否则弹层会在卡片边框处被切掉。
          scroll={false}
        >
          <div
            ref={panelRef}
            className="session-filter-card"
            data-session-filter-card
            role="group"
            aria-label="会话筛选"
          >
            {content}
          </div>
        </SidebarCardPopover>
      ) : null}
    </>
  )
}
