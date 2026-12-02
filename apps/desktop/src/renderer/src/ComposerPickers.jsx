import { useCallback, useMemo, useRef } from 'react'
import { IconRobot } from '@tabler/icons-react'
import { Cascader, Select } from '@mica-config-ui/web'
import { modelMenuRows, modelSelectionPath, modelTriggerLabel } from './chat-model-identity'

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

export function ComposerModelPicker({ catalog, value, open, disabled, onVisibleChange, onSelect, onEscape }) {
  const selecting = useRef(false)
  const hovering = useRef(false)
  const labelRef = useCallback((handle) => {
    labelPicker(handle, '模型')
  }, [])
  const options = catalog?.options ?? []
  const path = useMemo(() => modelSelectionPath(options, value), [options, value])
  const menuRows = useMemo(() => modelMenuRows(options), [options])
  const label = modelTriggerLabel(value)
  const onNavigate = (event) => {
    if (!open || event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      onEscape()
    }
  }

  return (
    <div className="composer-picker composer-model-picker" data-no-chat-focus onKeyDownCapture={onNavigate}
      onPointerEnter={(event) => {
        if (event.pointerType !== 'touch') hovering.current = true
      }}
      onPointerLeave={() => {
        hovering.current = false
      }}>
      <Cascader
        ref={labelRef}
        size="mini"
        value={path}
        options={options}
        disabled={disabled}
        popupVisible={open}
        trigger={['click', 'hover']}
        onVisibleChange={(visible) => {
          if (visible) {
            onVisibleChange(true)
            return
          }
          window.setTimeout(() => {
            if (selecting.current) {
              selecting.current = false
              return
            }
            // 悬停已经把面板打开了，这一下点击触发器不该又把它关掉：指针还在按钮上就保持展开。
            if (hovering.current) return
            onVisibleChange(false)
          }, 0)
        }}
        expandTrigger="hover"
        // 搜索仍留在触发器里，但结果必须还是级联两列；`panelMode: 'select'` 会把
        // 服务商与模型压成一列「服务商 / 模型」，看起来就不再是级联选择器了。
        showSearch={{ panelMode: 'cascader' }}
        placeholder={label || '选择模型'}
        renderFormat={() => label}
        filterOption={(query, item) => item.isLeaf &&
          item.value.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())}
        notFoundContent={<PickerEmpty catalog={catalog} empty={options.length ? '没有匹配的模型' : '没有可用模型'} />}
        dropdownMenuClassName="composer-model-menu"
        dropdownRender={(menu) => menu}
        // 弹层挂在输入条（`.chat-composer`）上，而不是这枚 260px 的触发器上：Arco 会把弹层的
        // 左缘夹在挂载容器里（`left >= 0`），挂在触发器上时两列菜单（300px 起）只能从触发器
        // 左缘往右长，顶出窗口右边被裁掉。挂到整条输入条上，它才让得开——右缘仍贴触发器右缘。
        getPopupContainer={(node) => node.closest('.chat-composer') ?? node.parentElement}
        // 两列列表的行数按整份目录固定下来（`--composer-model-rows`）：悬停换服务商时
        // 面板不再伸缩，指针底下那几行也就不会跳，更不会因为指针被让到面板外面而关掉。
        triggerProps={{ ...popupProps, position: 'tr', style: { '--composer-model-rows': menuRows } }}
        onChange={(selection) => {
          selecting.current = true
          if (selection?.length === 2) onSelect(selection[1])
        }}
      />
    </div>
  )
}

export function ComposerEffortPicker({ efforts, value, open, disabled, onVisibleChange, onSelect, onEscape }) {
  const hovering = useRef(false)
  const label = value || '推理强度'
  return (
    <div className="composer-picker composer-effort-picker" data-no-chat-focus
      onPointerEnter={(event) => {
        if (event.pointerType !== 'touch') hovering.current = true
      }}
      onPointerLeave={() => { hovering.current = false }}
      onKeyDownCapture={(event) => {
        if (!open || event.key !== 'Escape' || event.nativeEvent.isComposing || event.keyCode === 229) return
        event.preventDefault()
        event.stopPropagation()
        onEscape()
      }}>
      <Select
        size="mini"
        value={value}
        disabled={disabled || !efforts?.length}
        popupVisible={open}
        trigger={['click', 'hover']}
        onVisibleChange={(visible) => {
          if (visible) onVisibleChange(true)
          else if (!hovering.current) onVisibleChange(false)
        }}
        renderFormat={() => label}
        ariaLabel="推理强度"
        dropdownMenuClassName="composer-effort-menu"
        getPopupContainer={(node) => node.parentElement}
        triggerProps={{ ...popupProps, position: 'tr' }}
        onChange={onSelect}
      >
        {(efforts || []).map((level) => (
          <Select.Option key={level} value={level} title={EFFORT_LABELS[level] || level}>{level}</Select.Option>
        ))}
      </Select>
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
