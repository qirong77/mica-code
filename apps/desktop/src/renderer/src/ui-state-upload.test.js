import { expect, it, mock } from 'bun:test'
import { gunzipSync } from 'node:zlib'
import { createUiStateUpload } from './ui-state-upload.js'

const large = { workspace: { nodes: Array.from({ length: 809 }, (_, i) => ({ id: `测试-${i}` })) } }

it('压缩大补丁，后发的小补丁按顺序提交，无需等上一次回应', async () => {
  const received = []
  const first = Promise.withResolvers()
  const upload = createUiStateUpload((body, gzip) => {
    const text = gzip ? gunzipSync(body).toString('utf8') : body
    received.push([JSON.parse(text), gzip, body.byteLength || body.length])
    if (gzip) return first.promise
  })
  const pending = upload(large)
  const patch = { drafts: { key: '下一次输入' } }
  await upload(patch)
  expect(received[0][1]).toBe(true)
  expect(received[0][2]).toBeLessThan(JSON.stringify(large).length / 2)
  expect(received[1][1]).toBe(false)
  expect(received.map(([value]) => value)).toEqual([
    { channel: 'ui-state:patch', payload: large },
    { channel: 'ui-state:patch', payload: patch }
  ])
  first.resolve()
  await pending
})

it('网络失败不能重发，浏览器无 gzip 时仍可写入', async () => {
  const send = mock(async () => {
    throw new Error('network')
  })
  await expect(createUiStateUpload(send)(large)).rejects.toThrow('network')
  expect(send).toHaveBeenCalledTimes(1)
  const original = globalThis.CompressionStream
  try {
    globalThis.CompressionStream = undefined
    const result = await createUiStateUpload((body, gzip) => [JSON.parse(body).payload, gzip])(
      large
    )
    expect(result).toEqual([large, false])
  } finally {
    globalThis.CompressionStream = original
  }
})
