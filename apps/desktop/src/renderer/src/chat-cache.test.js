import { beforeEach, describe, expect, it } from 'bun:test'
import {
  CHAT_CACHE_LIMIT,
  TRANSCRIPT_CACHE_LIMIT,
  TRANSCRIPT_CHAR_BUDGET,
  TRANSCRIPT_ROW_BUDGET,
  cachedChatNodes,
  nextChatCache,
  pruneChatCache,
  pruneCachedTranscripts,
  readCachedTranscript,
  readRestoreTranscript,
  resetTranscriptCache,
  sessionDirection,
  takeCachedTranscript,
  writeCachedTranscript
} from './chat-cache.js'

describe('sessionDirection', () => {
  it('只在进入子会话及返回时移动，普通切换、同级切换和刷新不动', () => {
    const parent = { id: 'a' }
    const child = { id: 'b', parent: 'a' }
    expect(sessionDirection(parent, child)).toBe('in')
    expect(sessionDirection(child, parent)).toBe('out')
    expect(sessionDirection(child, { id: 'c', parent: 'a' })).toBeNull()
    expect(sessionDirection(null, child)).toBeNull()
    expect(sessionDirection(parent, { id: 'c' })).toBeNull()
    expect(sessionDirection(child, { ...child })).toBeNull()
  })
})

describe('nextChatCache', () => {
  it('records the active id as most recent', () => {
    expect(nextChatCache([], 'a')).toEqual(['a'])
    expect(nextChatCache(['a'], 'b')).toEqual(['a', 'b'])
    // 重复激活只是把它移到末尾，不新增条目
    expect(nextChatCache(['a', 'b'], 'a')).toEqual(['b', 'a'])
  })

  it('returns the same reference when nothing changes', () => {
    const current = ['a', 'b']
    expect(nextChatCache(current, 'b')).toBe(current)
    expect(nextChatCache(current, null)).toBe(current)
  })

  it('keeps at most the limit, dropping the least recently used', () => {
    const ids = Array.from({ length: CHAT_CACHE_LIMIT + 2 }, (_, index) => `node-${index}`)
    let cache = []
    for (const id of ids) cache = nextChatCache(cache, id)
    expect(cache).toHaveLength(CHAT_CACHE_LIMIT)
    expect(cache).toEqual(ids.slice(-CHAT_CACHE_LIMIT))
    // 回到还留在缓存里的最旧一条：它从「最旧」变成「最新」，其余顺序不变
    const oldest = cache[0]
    cache = nextChatCache(cache, oldest)
    expect(cache).toEqual([...ids.slice(-CHAT_CACHE_LIMIT).slice(1), oldest])
    // 已经被挤掉的最旧一条再回来，只能重新挂载（走 restore）
    expect(cache).not.toContain(ids[0])
  })

  it('tolerates a junk input', () => {
    expect(nextChatCache(null, 'a')).toEqual(['a'])
    expect(nextChatCache(undefined, 'a')).toEqual(['a'])
    expect(nextChatCache(['a'], 'a', 1)).toEqual(['a'])
  })
})

describe('pruneChatCache', () => {
  it('drops ids whose tab is gone', () => {
    expect(pruneChatCache(['a', 'b', 'c'], ['a', 'c'])).toEqual(['a', 'c'])
    expect(pruneChatCache(['a'], new Set(['a']))).toEqual(['a'])
  })

  it('returns the same reference when nothing is dropped', () => {
    const current = ['a', 'b']
    expect(pruneChatCache(current, ['a', 'b', 'c'])).toBe(current)
  })
})

describe('cachedChatNodes', () => {
  it('returns cached nodes in workspace order, not cache (MRU) order', () => {
    const nodes = [
      { id: 'a', type: 'terminal' },
      { id: 'b', type: 'terminal' },
      { id: 'c', type: 'terminal' }
    ]
    // 缓存把最近用过的 b 排在了后面；渲染顺序仍按 nodes，切会话才不用移动 DOM 节点
    expect(cachedChatNodes(['b', 'a'], nodes).map((node) => node.id)).toEqual(['a', 'b'])
    expect(cachedChatNodes(['a'], nodes).map((node) => node.id)).toEqual(['a'])
  })

  it('skips ids that are not in the cache', () => {
    const nodes = [{ id: 'a', type: 'terminal' }]
    expect(cachedChatNodes(['gone', 'a'], nodes).map((node) => node.id)).toEqual(['a'])
    expect(cachedChatNodes(null, nodes)).toEqual([])
    expect(cachedChatNodes(['a'], null)).toEqual([])
    expect(cachedChatNodes([], nodes)).toEqual([])
  })
})

describe('unmounted transcript cache', () => {
  beforeEach(resetTranscriptCache)

  it('hands mounted visual history to a same-node restore after the module cache was released', () => {
    const messages = [
      { kind: 'message', role: 'user', text: 'question' },
      { kind: 'reasoning', role: 'assistant', text: 'only in event history' },
      { kind: 'tool', text: 'tool result' },
      { kind: 'message', role: 'assistant', text: 'answer' }
    ]
    const meta = { cwd: '/original', model: 'test' }
    writeCachedTranscript('a', messages, meta)
    const mounted = takeCachedTranscript('a')
    expect(readCachedTranscript('a')).toBeNull()
    const nextRestore = readRestoreTranscript('a', 'a', mounted.messages, mounted.meta)
    expect(nextRestore.messages).toBe(messages)
    expect(nextRestore.meta).toBe(meta)
    expect(readCachedTranscript('a')).toBeNull()
  })

  it('does not reuse mounted rows from another node and keeps a pending restore handoff', () => {
    const cached = [{ kind: 'reasoning', text: 'node b' }]
    writeCachedTranscript('b', cached, null)
    expect(readRestoreTranscript('b', 'a', [{ text: 'node a' }], null).messages).toBe(cached)
    expect(readRestoreTranscript('b', 'b', [], null).messages).toBe(cached)
  })

  it('hands the original visual transcript to one owner without retaining an old snapshot', () => {
    const messages = [{ kind: 'reasoning', text: 'Only available in the event stream' }]
    const meta = { model: 'test' }
    writeCachedTranscript('a', messages, meta)
    const entry = takeCachedTranscript('a')
    expect(entry.messages).toBe(messages)
    expect(entry.meta).toBe(meta)
    expect(takeCachedTranscript('a')).toBeNull()
    writeCachedTranscript('a', messages, meta)
    expect(takeCachedTranscript('a').messages).toBe(messages)
  })

  it('preserves loaded history range metadata across eviction and same-node restoration', () => {
    const messages = [{ kind: 'message', role: 'user', text: 'loaded older turn' }]
    const historyPage = { start: 80, total: 300, startCursor: { index: 80, anchor: 'prefix' } }
    writeCachedTranscript('paged', messages, null, historyPage)
    const handoff = takeCachedTranscript('paged')
    expect(handoff.historyPage).toBe(historyPage)
    expect(readRestoreTranscript('paged', 'paged', messages, null, historyPage).historyPage).toBe(
      historyPage
    )
  })

  it('releases closed nodes while preserving evicted views that still have a workspace node', () => {
    writeCachedTranscript('closed', [{ text: 'large history' }], null)
    writeCachedTranscript('open', [{ text: 'visual history' }], null)
    pruneCachedTranscripts(['open', 'mounted'])
    expect(takeCachedTranscript('closed')).toBeNull()
    expect(takeCachedTranscript('open').messages[0].text).toBe('visual history')
  })

  it('keeps the most recent unmounted transcripts and preserves handoffs during async restore retries', () => {
    const total = TRANSCRIPT_CACHE_LIMIT + 1
    for (let index = 0; index < total; index += 1) {
      writeCachedTranscript(String(index), [{ text: `history ${index}` }], null)
    }
    expect(takeCachedTranscript('0')).toBeNull()
    expect(takeCachedTranscript('1')).not.toBeNull()
    const last = String(total - 1)
    const pending = readCachedTranscript(last)
    writeCachedTranscript(last, [], null)
    expect(readCachedTranscript(last)).toBe(pending)
    expect(takeCachedTranscript(last)).toBe(pending)
    expect(readCachedTranscript(last)).toBeNull()
  })

  /**
   * 除了份数还有两道预算：碎行看行数、超长消息看文本量，超了从最旧的开始丢。
   */
  it('按行数预算淘汰长会话快照，不只看份数', () => {
    const rows = (count) => Array.from({ length: count }, (_, index) => ({ text: `row ${index}` }))
    const half = Math.ceil(TRANSCRIPT_ROW_BUDGET / 2)
    // 每份都不到一整份预算，但三份加起来就超过行数预算了。
    for (const id of ['a', 'b', 'c']) writeCachedTranscript(id, rows(half), null)
    expect(readCachedTranscript('a')).toBeNull()
    expect(readCachedTranscript('b')).not.toBeNull()
    expect(readCachedTranscript('c')).not.toBeNull()
    // 被淘汰的槽位仍然可以重新写入，不会因为计数漂移而误删。
    writeCachedTranscript('e', rows(10), null)
    expect(readCachedTranscript('e')).not.toBeNull()
    expect(readCachedTranscript('b')).toBeNull()
    expect(readCachedTranscript('c')).not.toBeNull()
  })

  it('按文本量预算淘汰超长消息的会话', () => {
    const big = (char) => [
      { kind: 'message', text: char.repeat(Math.ceil(TRANSCRIPT_CHAR_BUDGET * 0.6)) }
    ]
    writeCachedTranscript('a', big('a'), null)
    writeCachedTranscript('b', big('b'), null)
    // 两份合计超过文本量预算，最旧的 a 被淘汰，留下的 b 自己没超。
    expect(readCachedTranscript('a')).toBeNull()
    expect(readCachedTranscript('b')).not.toBeNull()
  })

  it('单份超预算的超长会话也保留刚写入的自己，只挤掉更旧的', () => {
    const huge = [{ kind: 'tool', text: 'x'.repeat(TRANSCRIPT_CHAR_BUDGET + 1) }]
    writeCachedTranscript('huge', huge, null)
    // 一份就超预算：也不能把它自己丢了，否则这条会话永远命不中缓存。
    expect(readCachedTranscript('huge')).not.toBeNull()
    writeCachedTranscript('small', [{ text: 'short' }], null)
    expect(readCachedTranscript('small')).not.toBeNull()
    expect(readCachedTranscript('huge')).toBeNull()
    // 再写 huge 时它是最新的：保留自己、挤掉旧的 small。
    writeCachedTranscript('huge', huge, null)
    expect(readCachedTranscript('huge')).not.toBeNull()
    expect(readCachedTranscript('small')).toBeNull()
  })
})
