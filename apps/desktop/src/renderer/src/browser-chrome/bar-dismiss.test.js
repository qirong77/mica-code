import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'

const source = readFileSync(new URL('./Bar.jsx', import.meta.url), 'utf8')

// 受控浏览器窗口被藏起来后，浮层不能再被状态推送重新推出来：
// 1. 窗口 visibilitychange 变 hidden 时立刻清掉编辑态（不能只靠地址框 blur 的 140ms 定时器，
//    隐藏页面的定时器会被 Chromium 节流）；
// 2. 顶栏失焦时不能清掉原生 blur 已经排好的收尾定时器；
// 3. 主进程发来的 dismiss 与窗口隐藏走同一套收尾。
describe('browser chrome bar recent dismiss', () => {
  test('hidden window clears editing state immediately instead of via blur timer', () => {
    expect(source).toContain("if (document.visibilityState === 'hidden') dismissEditing()")
    expect(source).toContain('api.dismiss = dismissEditing')
  })

  test('window blur only drops focus and leaves the close timer intact', () => {
    const start = source.indexOf('const onWindowBlur = () => {')
    expect(start).toBeGreaterThan(-1)
    const body = source.slice(start, source.indexOf('}', start) + 1)
    expect(body).not.toContain('clearTimeout')
    expect(body).toContain('dom.blur()')
  })
})
