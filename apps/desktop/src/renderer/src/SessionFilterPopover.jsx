import { useCallback, useEffect, useRef, useState } from 'react'
import { ArcoAction, Button, Checkbox, Select } from '@mica-config-ui/web'
import { IconDeviceDesktop, IconFilter } from '@tabler/icons-react'
import { useIsMobile } from './hooks'
import { SidebarCardPopover } from './PluginEntries'
import { SESSION_FILTER_MODES, cwdLabel, sessionFilterMode } from './session-filter'

const filterHint = (mode) =>
  mode.hours ? `最近 ${mode.label}内更新过的会话` : '全部会话（默认）'

/**
 * 侧栏筛选浮层。
 *
 * 它沿用 Connections 卡片的浮层位置和表面：贴着侧栏右边界、与触发按钮顶部对齐，
 * 用一块不透明卡片承接控件。控件本身纵向铺开，不再为了塞进一行而压缩字号和间距。
 */
export function SessionFilterPopover({
  filterMode,
  localOnly,
  cwdFilter,
  cwdChoices,
  filterActive,
  filterSummary,
  onChooseFilter,
  onCwdFilterChange,
  onLocalOnlyChange,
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
          <span className="session-filter-subtitle">
            {filterSummary || '全部会话 · 包含其他电脑'}
          </span>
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

      <div className="session-filter-local-card">
        <div className="session-filter-local-title">
          <IconDeviceDesktop size={14} aria-hidden="true" />
          <Checkbox
            size="compact"
            checked={localOnly}
            label="仅看本机"
            title={
              localOnly
                ? '只显示本机创建的会话（点一下连其他电脑同步来的也显示）'
                : '正在显示其他电脑同步来的会话（点一下只看本机）'
            }
            onChange={(checked) => onLocalOnlyChange(checked)}
          />
        </div>
        <p>默认展示整个账号；其他电脑创建的会话会用来源色区分。</p>
      </div>

      <div className="session-filter-fields">
        <label className="session-filter-field">
          <span className="session-filter-label">时间范围</span>
          <Select
            size="default"
            aria-label="时间"
            title={filterHint(sessionFilterMode(filterMode))}
            value={filterMode}
            onChange={(value) => onChooseFilter(value)}
            options={SESSION_FILTER_MODES.map((mode) => ({
              value: mode.id,
              label: mode.label
            }))}
            className="session-filter-select"
            getPopupContainer={popupContainer}
          />
        </label>
        <label className="session-filter-field">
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
        </label>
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
