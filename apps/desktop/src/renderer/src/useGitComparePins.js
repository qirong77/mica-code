import { useCallback, useEffect, useRef, useState } from 'react'
import { readGitComparePins } from '@packages/mica-common/gitComparePins.js'

const EMPTY_PINS = []

/**
 * 收藏的 Git 比较（跑时那份清单的读写与订阅）。
 *
 * 事实来源在宿主（`$MICA_HOME/git-compare-pins.json`）：页面不自己拼一份列表，读到的
 * 就是文件里的东西，写回也一定经过宿主的校验与原子写。所以这里只做三件事——读、写、
 * 听宿主推来的「文件变了」（别的窗口改了、脚本直接写了，两个窗口都要跟着变）。
 */
export function useGitComparePins() {
  const [pins, setPins] = useState(EMPTY_PINS)
  const [error, setError] = useState(null)
  const aliveRef = useRef(true)

  const apply = useCallback((result) => {
    if (!result || !Array.isArray(result.pins)) return
    setPins(readGitComparePins(result))
  }, [])

  const read = useCallback(async () => {
    try {
      const result = await window.mica?.git?.pins?.()
      if (!aliveRef.current) return
      apply(result)
      setError(null)
    } catch (failure) {
      if (aliveRef.current) setError(failure?.message || String(failure))
    }
  }, [apply])

  useEffect(() => {
    aliveRef.current = true
    void read()
    const off = window.mica?.git?.onPinsChanged?.(() => void read())
    return () => {
      aliveRef.current = false
      off?.()
    }
  }, [read])

  const put = useCallback(
    async (input) => {
      try {
        const result = await window.mica?.git?.putPin?.(input)
        if (!aliveRef.current) return null
        apply(result)
        setError(result?.ok === false ? result.error || '收藏失败' : null)
        return result?.pin || null
      } catch (failure) {
        // 宿主没起来 / 还是旧版本时这里会抛：收藏失败不该顺手把面板打出一个未处理拒绝。
        if (aliveRef.current) setError(failure?.message || String(failure))
        return null
      }
    },
    [apply]
  )

  const remove = useCallback(
    async (target) => {
      try {
        const result = await window.mica?.git?.removePin?.(target)
        if (!aliveRef.current) return
        apply(result)
      } catch (failure) {
        if (aliveRef.current) setError(failure?.message || String(failure))
      }
    },
    [apply]
  )

  return { pins, error, put, remove, refresh: read }
}
