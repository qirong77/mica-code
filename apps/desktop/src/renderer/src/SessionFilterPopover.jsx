import { useCallback, useRef, useState } from 'react'
import { ArcoAction, ArcoPopover, Button, Checkbox, Select } from '@mica-config-ui/web'
import { IconFilter } from '@tabler/icons-react'
import { SESSION_FILTER_MODES, cwdLabel, sessionFilterMode } from './session-filter'

// 档位解释只出现在悬停提示里：面板是 216px，下拉里再带一行说明就挤成两行了。
const filterHint = (mode) =>
  mode.hours ? `最近 ${mode.label}内更新过的会话` : '全部会话（默认）'

/**
 * 侧栏顶部那枚漏斗：筛选收成一个**悬停**展开的面板。
 *
 * 三个理由：
 * - 悬停展开，点击不再是必须动作。筛选是「顺手瞄一眼列表为什么只有这几条」，为它先点
 *   一下、再点一下收起，比直接看慢得多。
 * - 开合状态留在这个组件里，不进 `ui-state`。它只是指针路过，写进持久化状态等于每次
 *   悬停都让整棵会话树重渲染一遍、还往宿主发一次状态广播。
 * - 两个 Select 的下拉**挂进面板节点**（`getPopupContainer`）。挂到 body 时，指针从面板
 *   移进下拉就等于离开了弹层，Arco 的 hover 触发会在 `mouseLeaveDelay` 之后把面板收掉，
 *   正在挑项目的人会看着面板在指下消失。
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
  const panelRef = useRef(null)
  const popupContainer = useCallback(() => panelRef.current ?? document.body, [])

  return (
    <ArcoPopover
      className="session-filter-popover"
      trigger="hover"
      // 侧栏顶部的按钮右侧有足够空间，面板从按钮右上方展开，避免遮住下方的会话列表。
      position="rt"
      escToClose
      popupVisible={open}
      onVisibleChange={(visible) => setOpen(visible)}
      triggerProps={{
        showArrow: false,
        popupAlign: { top: 4, bottom: 4 },
        // 指针从漏斗移进面板要跨几像素间隙，太快收起会在半路把面板关掉。
        mouseLeaveDelay: 180
      }}
      content={
        <div ref={panelRef} className="session-filter-panel" role="group" aria-label="会话筛选">
          <div className="session-filter-panel-head">
            <span>会话筛选</span>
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
          <div className="session-filter-row">
            <span className="session-filter-label">时间</span>
            <Select
              size="mini"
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
          </div>
          <div className="session-filter-row">
            <span className="session-filter-label">项目</span>
            <Select
              size="mini"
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
          <div className="session-filter-locally">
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
        </div>
      }
    >
      <ArcoAction
        type="button"
        iconOnly
        title={filterActive ? `筛选：${filterSummary}` : '筛选会话'}
        aria-label={filterActive ? `筛选：${filterSummary}` : '筛选会话'}
        aria-expanded={open}
        // 悬停已经展开；点一下只是给键盘 / 触控留一条打开的路，绝不在指针还停在上面时
        // 把面板收掉（那会变成「点了一下反而没了」）。
        onClick={() => setOpen(true)}
        data-filter-active={filterActive}
        appearance="secondary"
        className="shrink-0 session-filter-trigger"
        style={{ width: 28, height: 28 }}
      >
        <IconFilter size={14} aria-hidden="true" />
      </ArcoAction>
    </ArcoPopover>
  )
}
