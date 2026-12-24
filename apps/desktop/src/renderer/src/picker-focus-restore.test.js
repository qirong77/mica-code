import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'

const source = (name) => readFileSync(new URL(`./${name}`, import.meta.url), 'utf8')

const app = source('App.jsx')
const cwdPicker = source('CwdPicker.jsx')
const branchPicker = source('BranchPicker.jsx')
const gitComparePicker = source('GitComparePicker.jsx')

/**
 * 选完就收起的选择器不把焦点送回触发按钮。
 *
 * 提交那一下（点选 / 回车 / 解析引用）之后由脚本聚焦触发按钮，会被 :focus-visible
 * 判成键盘焦点，按钮上挂着一圈蓝框直到点别处才灭。取消（Esc / 点遮罩）才还焦点。
 */
describe('picker focus restore', () => {
  it('does not refocus the cwd / branch trigger after a selection', () => {
    const cwdClose = app.slice(
      app.indexOf('const closeCwdPicker ='),
      app.indexOf('const setCollapsed =', app.indexOf('const closeCwdPicker ='))
    )
    const branchClose = app.slice(
      app.indexOf('const closeBranchPicker ='),
      app.indexOf('const closeCwdPicker =')
    )
    for (const close of [cwdClose, branchClose]) {
      expect(close).toContain('if (options?.applied) return')
      expect(close).toContain('requestAnimationFrame(() =>')
    }
    expect(cwdPicker).toContain('onClose({ applied: true })')
    expect(branchPicker).toContain('onClose({ applied: true })')
  })

  it('skips the branch picker input refocus once a branch operation succeeded', () => {
    expect(branchPicker).toContain('let applied = false')
    expect(branchPicker).toContain('if (!applied) restoreFocus()')
    // 选「当前分支」也是一次选择，同样不把焦点还回按钮。
    expect(branchPicker).toContain('if (item.current) onClose({ applied: true })')
  })

  it('does not return focus to the opener after picking a git compare ref', () => {
    const cleanup = gitComparePicker.slice(
      gitComparePicker.indexOf('const previous = document.activeElement'),
      gitComparePicker.indexOf('}, [])', gitComparePicker.indexOf('const previous = document.activeElement'))
    )
    expect(gitComparePicker).toContain('const pickedRef = useRef(false)')
    expect(cleanup).toContain('if (!pickedRef.current && previous?.isConnected) previous.focus()')
    // 选已有 ref 与回车解析出来的提交两条路径都算「选完了」。
    expect(gitComparePicker.match(/pickedRef\.current = true/g)).toHaveLength(2)
  })
})
