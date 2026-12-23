import { expect, test } from 'bun:test'
import { describeDesktopProcesses } from './process-metrics.js'

test('keeps aggregate memory, bounded top processes and numeric window metadata only', () => {
  const tabs = [10, 20, 30, 40, 50].map((pid) => ({
    type: 'Tab',
    pid,
    memory: { workingSetSize: pid * 1024 },
    cpu: { percentCPUUsage: 100 - pid },
    name: 'private'
  }))
  const windows = [1, 2, 3, 4, 5].map((id) => ({
    id,
    title: 'private',
    isVisible: () => id === 1,
    webContents: { getOSProcessId: () => 50, url: 'private' }
  }))
  const metrics = describeDesktopProcesses(
    [...tabs, { type: 'GPU', memory: { workingSetSize: 1024 } }],
    [
      ...windows,
      {
        isVisible() {
          throw new Error('closed')
        }
      }
    ]
  )
  expect(metrics.byType).toEqual({ Tab: 150, GPU: 1 })
  expect(metrics.windows).toBe(6)
  expect(metrics.visibleWindows).toBe(1)
  expect(metrics.tabCount).toBe(5)
  expect(metrics.topTabs.map((tab) => tab.pid)).toEqual([50, 40, 30, 10])
  expect(metrics.topTabs[0].windows).toHaveLength(4)
  expect(metrics.topTabs[0].windows[0]).toEqual({ id: 1, visible: true })
  expect(JSON.stringify(metrics)).not.toContain('private')
})
