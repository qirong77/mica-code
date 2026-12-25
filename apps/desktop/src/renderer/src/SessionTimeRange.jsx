import { useRef, useState } from 'react'
import { IconCheck, IconChevronDown } from '@tabler/icons-react'
import { ArcoPopover, MenuItem, MenuList, SelectionRail } from '@mica-config-ui/web'
import { SESSION_FILTER_MODES } from './session-filter'

const quickRanges = SESSION_FILTER_MODES.filter((mode) => mode.hours <= 24)
const longerRanges = SESSION_FILTER_MODES.filter((mode) => mode.hours > 24)

/** Keep the common windows in fixed positions, including while searching or in a narrow drawer. */
export function SessionTimeRange({ value, onChange }) {
  const [open, setOpen] = useState(false)
  const trigger = useRef(null)
  const longer = longerRanges.find((mode) => mode.id === value)
  const close = () => {
    setOpen(false)
    trigger.current?.focus({ preventScroll: true })
  }
  const choose = (id) => onChange(id === value ? 'all' : id)
  return (
    <div className="session-time-range" role="group" aria-label="时间范围" data-tab-default="allow">
      {quickRanges.map((mode) => (
        <button
          key={mode.id}
          type="button"
          aria-pressed={value === mode.id}
          aria-label={mode.label}
          title={mode.hours ? `最近 ${mode.label}，再次点击恢复全部` : '显示全部时间和会话分组'}
          onClick={() => choose(mode.id)}
        >
          {mode.hours ? mode.id : mode.label}
        </button>
      ))}
      <ArcoPopover
        className="mica-menu-popover"
        popupVisible={open}
        onVisibleChange={setOpen}
        trigger="click"
        position="br"
        triggerProps={{ showArrow: false, popupAlign: { top: 4, bottom: 4 } }}
        content={
          <MenuList aria-label="更多时间范围" autoFocus onClose={close}>
            {longerRanges.map((mode) => (
              <MenuItem
                key={mode.id}
                selected={value === mode.id}
                onClick={() => {
                  choose(mode.id)
                  close()
                }}
              >
                <span className="mica-menu-label">最近 {mode.label}</span>
                {value === mode.id && <IconCheck size={14} />}
              </MenuItem>
            ))}
          </MenuList>
        }
      >
        <button
          ref={trigger}
          type="button"
          aria-pressed={!!longer}
          aria-haspopup="menu"
          aria-expanded={open}
          aria-label={longer ? `最近 ${longer.label}，更多时间范围` : '更多时间范围'}
        >
          {longer?.id ?? '更多'}
          <IconChevronDown size={11} className={`transition-transform ${open ? 'rotate-180' : ''}`} />
        </button>
      </ArcoPopover>
      <SelectionRail value={value} inset={6} />
    </div>
  )
}
