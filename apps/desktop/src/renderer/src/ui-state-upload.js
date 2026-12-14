// 同一页发出的写入按调用顺序交给 fetch。仅对大补丁使用浏览器原生 gzip，
// 等待压缩时后续小补丁不能抢跑，也不必等待上一份补丁的网络往返。
export function createUiStateUpload(send) {
  let preparing
  return (patch) => {
    const text = JSON.stringify({ channel: 'ui-state:patch', payload: patch })
    const compress = text.length >= 8192 && typeof CompressionStream === 'function'
    if (!compress && !preparing) return send(text, false)
    const previous = preparing
    const ready = (async () => {
      if (previous) await previous
      if (compress) {
        try {
          const source = new Blob([text])
          const stream = source.stream().pipeThrough(new CompressionStream('gzip'))
          const bytes = await new Response(stream).arrayBuffer()
          if (bytes.byteLength < source.size) return bytes
        } catch {
          // 还没发出请求，缺少浏览器能力时可直接发送原文。
        }
      }
      return text
    })()
    preparing = ready
    return ready.then((body) => {
      if (preparing === ready) preparing = null
      return send(body, typeof body !== 'string')
    })
  }
}
