import { cloneElement, createContext, useContext, useEffect, useId, useRef } from 'react'
import ArcoModal from '@arco-design/web-react/es/Modal'
import { ArcoAction } from '@mica-config-ui/web'
import { IconX } from '@tabler/icons-react'
import '../assets/conversation-overlays.css'

/**
 * 当前打开的弹窗（后打开的在栈顶）。
 *
 * Esc 只关栈顶那一层：套一层的详情弹窗（会话设置 → 能力详情）以前各自监听 window，
 * 一次 Esc 会把两层一起关掉。外层的 capture 监听也据此判断是否让位。
 */
const modalStack = []
const ModalParent = createContext(null)
const getModalContainer = () => document.body

/** 有弹窗打开时，外层容器的 Esc 要让位给栈顶弹窗。 */
export function isModalOpen() {
  return modalStack.length > 0
}

function canCloseModal(entry, ownerDocument = document) {
  return (
    modalStack[modalStack.length - 1] === entry &&
    !ownerDocument.querySelector('[data-mica-config-modal]')
  )
}

export function registerModal(entry, target = window, ownerDocument = document) {
  // Child effects run first when a whole nested modal tree mounts together.
  const descendantIndex = modalStack.findIndex((modal) => {
    for (let parent = modal.parent; parent; parent = parent.parent) {
      if (parent === entry) return true
    }
    return false
  })
  if (descendantIndex < 0) modalStack.push(entry)
  else modalStack.splice(descendantIndex, 0, entry)

  const onKeyDown = (event) => {
    if (event.key !== 'Escape' || !canCloseModal(entry, ownerDocument)) return
    event.preventDefault()
    event.stopImmediatePropagation()
    entry.close()
  }
  target.addEventListener('keydown', onKeyDown, true)
  return () => {
    target.removeEventListener('keydown', onKeyDown, true)
    const index = modalStack.indexOf(entry)
    if (index >= 0) modalStack.splice(index, 1)
  }
}

/**
 * 详情弹窗的唯一外壳（上下文占用、子代理、后台任务、工具调用、思考共用）。
 *
 * 之前每个弹窗各写一套 overlay/header/body，尺寸、内边距、关闭按钮和 Esc 行为都不一致，
 * 看起来像四个产品。这里收成一套：head 固定（标题 + 副标题 + 动作 + 关闭），meta 行固定，
 * body 是唯一滚动层。
 *
 * 走 portal 挂到 body：调用方可能在回合日志这类自带 overflow 的容器里，
 * 留在原地会被裁掉或跟着容器滚动。
 */
export function ModalShell({
  title,
  icon = null,
  subtitle = null,
  meta = null,
  actions = null,
  /** 表单类弹窗的底部动作区；详情弹窗不放 footer 时 body 直接贴底。 */
  footer = null,
  onClose,
  bodyRef,
  onBodyScroll,
  /** 套在另一个弹窗里时置 true：不叠第二层遮罩，只压暗一点点区分层级。 */
  nested = false,
  /**
   * 内容自带标题块（会话详情就是这种：它自己画标题、状态与事实行）时置 true：
   * 不再画外壳标题行与 meta 行，只留一个浮在右上角的关闭按钮——否则同一个标题、
   * 同一行模型与目录会在窗口边框和正文里各出现一次，正文凭空少掉三行。
   */
  bare = false,
  reading = false,
  className = '',
  children
}) {
  const titleId = useId()
  const descriptionId = useId()
  const Title = reading ? 'h2' : 'span'
  const closeRef = useRef(onClose)
  closeRef.current = onClose
  const parent = useContext(ModalParent)
  const entry = useRef({ parent, close: () => closeRef.current?.() }).current
  entry.parent = parent
  const depth = Math.max(nested ? 1 : 0, parent ? parent.depth + 1 : 0)
  entry.depth = depth

  useEffect(() => registerModal(entry), [entry])

  const closeButton = (
    <ArcoAction
      iconOnly
      type="button"
      className={bare ? 'chat-modal-close chat-modal-close-float' : 'chat-modal-close'}
      aria-label="关闭"
      title="关闭（Esc）"
      onClick={onClose}
    >
      <IconX size={reading ? 16 : 14} aria-hidden="true" />
    </ArcoAction>
  )

  return (
    <ModalParent.Provider value={entry}>
      <ArcoModal
        visible
        title={null}
        footer={null}
        closable={false}
        escToExit={false}
        focusLock
        autoFocus
        getPopupContainer={getModalContainer}
        className={`chat-modal ${reading ? 'chat-detail-reading ' : ''}${className}`.trim()}
        wrapClassName={`chat-modal-arco-wrap no-drag${nested ? ' is-nested' : ''}`}
        wrapStyle={{ zIndex: 10000 + depth * 10 }}
        maskStyle={{
          zIndex: 10000 + depth * 10,
          backgroundColor: reading
            ? nested
              ? 'color-mix(in srgb, var(--chat-detail-mask, var(--color-mask-bg)) 45%, transparent)'
              : 'var(--chat-detail-mask, var(--color-mask-bg))'
            : nested
              ? 'rgb(0 0 0 / 24%)'
              : 'var(--color-mask-bg, rgb(0 0 0 / 55%))'
        }}
        onCancel={() => {
          if (canCloseModal(entry)) entry.close()
        }}
        modalRender={(modal) =>
          cloneElement(modal, {
            'aria-label': !reading && typeof title === 'string' ? title : undefined,
            'aria-labelledby': reading ? titleId : undefined,
            'aria-describedby': reading && subtitle ? descriptionId : undefined,
            onClick: (event) => event.stopPropagation()
          })
        }
      >
        {bare ? (
          closeButton
        ) : (
          <header className="chat-modal-header">
            {icon ? (
              <span className="chat-modal-mark" aria-hidden="true">
                {icon}
              </span>
            ) : null}
            <div className="chat-modal-heading">
              <Title id={reading ? titleId : undefined} className="chat-modal-title">
                {title}
              </Title>
              {subtitle ? (
                <span
                  id={reading ? descriptionId : undefined}
                  className="chat-modal-subtitle"
                  title={typeof subtitle === 'string' ? subtitle : undefined}
                >
                  {subtitle}
                </span>
              ) : null}
            </div>
            {/* 操作区与底栏同样套上共享控件的作用域：`Tag` 与文字按钮都来自那一套 */}
            <div className="chat-modal-actions mica-config-ui is-embed">
              {actions}
              {closeButton}
            </div>
          </header>
        )}
        {meta && !bare ? <div className="chat-modal-meta">{meta}</div> : null}
        <div ref={bodyRef} className="chat-modal-body" onScroll={onBodyScroll}>
          {children}
        </div>
        {/* 底栏的动作按钮来自共享控件库：套上 `.mica-config-ui` 才拿得到它们的作用域样式，
            否则共享 Button 在这里是一颗没有外观的原生按钮。 */}
        {footer ? (
          <footer className="chat-modal-footer mica-config-ui is-embed">{footer}</footer>
        ) : null}
      </ArcoModal>
    </ModalParent.Provider>
  )
}

/** meta 行里的一项；分隔符由 `ModalMeta` 统一插，调用方不用自己拼「·」。 */
export function ModalMeta({ items }) {
  const visible = (items || []).filter((item) => item != null && item !== '')
  if (!visible.length) return null
  return (
    <>
      {visible.map((item, index) => (
        <span key={index} className="chat-modal-meta-item">
          {index > 0 ? (
            <span className="chat-modal-sep" aria-hidden="true">
              ·
            </span>
          ) : null}
          {item}
        </span>
      ))}
    </>
  )
}

/** 弹窗里的一段内容：小标题 + 右侧补充动作（复制、行数等）。 */
export function ModalSection({ title, extra = null, children }) {
  return (
    <section className="chat-modal-section">
      <div className="chat-modal-section-head">
        <span>{title}</span>
        {extra ? <span className="chat-modal-section-extra">{extra}</span> : null}
      </div>
      {children}
    </section>
  )
}
