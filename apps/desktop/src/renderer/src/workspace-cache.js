import { applySessionListUpdate } from './session-list-update'

// sessionStorage 可能跟随标签页恢复。只存页签和目录的密文，解密材料只从本次
// 已通过访问检查、且版本匹配的响应获取。草稿和会话正文不入缓存。
const WORKSPACE = 'mica.workspace'
const INDEX = 'mica.sessionIndex'
const MAX_BYTES = 2 * 1024 * 1024

function bytes(text) {
  if (Uint8Array.fromBase64) return Uint8Array.fromBase64(text)
  const raw = atob(text)
  const data = new Uint8Array(raw.length)
  for (let i = 0; i < raw.length; i++) data[i] = raw.charCodeAt(i)
  return data
}

function encode(data) {
  if (data.toBase64) return data.toBase64()
  let text = ''
  for (let i = 0; i < data.length; i += 8192) {
    text += String.fromCharCode(...data.subarray(i, i + 8192))
  }
  return btoa(text)
}

async function seal(win, name, value, info) {
  const plain = new TextEncoder().encode(JSON.stringify(value))
  if (plain.length > MAX_BYTES) return
  const { subtle } = win.crypto
  const key = await subtle.importKey('raw', bytes(info.key), 'AES-GCM', false, ['encrypt'])
  const iv = win.crypto.getRandomValues(new Uint8Array(12))
  const encrypted = await subtle.encrypt({ name: 'AES-GCM', iv }, key, plain)
  const packed = new Uint8Array(iv.length + encrypted.byteLength)
  packed.set(iv)
  packed.set(new Uint8Array(encrypted), iv.length)
  win.sessionStorage.setItem(name + '.data', encode(packed))
  win.sessionStorage.setItem(name + '.id', info.id)
}

async function unseal(win, name, info) {
  try {
    const data = win.sessionStorage.getItem(name + '.data')
    if (
      !data ||
      data.length > MAX_BYTES * 2 ||
      win.sessionStorage.getItem(name + '.id') !== info.id
    )
      throw new Error('缓存已失效')
    const packed = bytes(data)
    const { subtle } = win.crypto
    const key = await subtle.importKey('raw', bytes(info.key), 'AES-GCM', false, ['decrypt'])
    const plain = await subtle.decrypt(
      { name: 'AES-GCM', iv: packed.subarray(0, 12) },
      key,
      packed.subarray(12)
    )
    return JSON.parse(new TextDecoder().decode(plain))
  } catch {
    try {
      win.sessionStorage.removeItem(name + '.id')
      win.sessionStorage.removeItem(name + '.data')
    } catch {
      /* 存储被禁用 */
    }
    return null
  }
}

export async function resolveWorkspaceSnapshot(win, result, reload, onAvailable) {
  const info = result?.workspaceCache
  if (!info) return result
  const { version, keys } = result
  if (!info.reused) {
    if (Array.isArray(keys?.workspace?.nodes)) {
      void seal(win, WORKSPACE, keys.workspace, info)
        .then(() => {
          if (win.sessionStorage.getItem(WORKSPACE + '.id') === info.id) onAvailable?.(info.id)
        })
        .catch(() => {})
    }
    return { version, keys }
  }
  const workspace = await unseal(win, WORKSPACE, info)
  // 校验失败时必须取得完整工作区，不能用空页签启动写回。
  if (!Array.isArray(workspace?.nodes)) return reload()
  onAvailable?.(info.id)
  return { version, keys: { ...keys, workspace } }
}

/** 只在内存目录为空时读一次标签页缓存。常规轮询直接合并内存增量。 */
export async function restoreSessionIndex(win, options, read) {
  let since
  try {
    if (!win.crypto?.subtle || !win.sessionStorage) return read(options)
    const id = win.sessionStorage.getItem(INDEX + '.id')
    since = id && id.length <= 128 ? id : ''
  } catch {
    return read(options)
  }
  let result = await read({ ...options, since, cacheIndex: true })
  if (result.unchanged || result.delta) {
    const key = result.indexCache?.baseKey
    const previous = key && since && (await unseal(win, INDEX, { id: since, key }))
    const next =
      Array.isArray(previous) &&
      (!result.unchanged || result.etag === since) &&
      applySessionListUpdate(previous, result, since)
    if (!next) result = await read({ ...options, since: '', cachedOnly: true, cacheIndex: true })
    else if (result.unchanged) return { etag: result.etag, sessions: next }
    else result = { etag: result.etag, sessions: next, indexCache: result.indexCache }
  }
  const { etag, sessions, indexCache } = result
  if (indexCache?.key && etag && Array.isArray(sessions)) {
    const save = () =>
      void seal(win, INDEX, sessions, { key: indexCache.key, id: etag }).catch(() => {})
    if (win.requestIdleCallback) win.requestIdleCallback(save, { timeout: 2000 })
    else win.setTimeout(save, 0)
  }
  return { etag, sessions }
}
