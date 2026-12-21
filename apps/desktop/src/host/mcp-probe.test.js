import { afterEach, describe, expect, it } from 'bun:test'
import { createServer } from 'node:http'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js'
import { ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { clearMcpProbeCache, probeMcpServers } from './mcp-probe.js'

async function startMcp() {
  const server = createServer((req, res) => {
    void (async () => {
      const mcp = new Server(
        { name: 'demo', version: '1.0.0' },
        { capabilities: { tools: {} } }
      )
      mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: [
          {
            name: 'demo_tool',
            description: '示例工具',
            inputSchema: { type: 'object', properties: {} }
          }
        ]
      }))
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true
      })
      res.on('close', () => {
        void transport.close()
        void mcp.close()
      })
      await mcp.connect(transport)
      await transport.handleRequest(req, res)
    })().catch(() => {
      if (!res.headersSent) res.writeHead(500)
      res.end()
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return {
    url: `http://127.0.0.1:${port}/mcp/demo`,
    close: () => new Promise((resolve) => server.close(resolve))
  }
}

async function startSseMcp() {
  const sessions = new Map()
  const server = createServer((req, res) => {
    void (async () => {
      if (req.method === 'GET' && req.url === '/sse') {
        const mcp = new Server(
          { name: 'demo-sse', version: '1.0.0' },
          { capabilities: { tools: {} } }
        )
        mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
          tools: [{ name: 'sse_tool', description: 'SSE 示例工具', inputSchema: { type: 'object', properties: {} } }]
        }))
        const transport = new SSEServerTransport('/messages', res)
        sessions.set(transport.sessionId, { mcp, transport })
        res.on('close', () => {
          sessions.delete(transport.sessionId)
          void mcp.close()
        })
        await mcp.connect(transport)
        return
      }
      const url = new URL(req.url || '/', 'http://127.0.0.1')
      if (req.method === 'POST' && url.pathname === '/messages') {
        const session = sessions.get(url.searchParams.get('sessionId'))
        if (!session) {
          res.writeHead(404).end()
          return
        }
        await session.transport.handlePostMessage(req, res)
        return
      }
      res.writeHead(404).end()
    })().catch(() => {
      if (!res.headersSent) res.writeHead(500)
      res.end()
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return {
    url: `http://127.0.0.1:${port}/sse`,
    close: () => new Promise((resolve) => server.close(resolve))
  }
}

afterEach(() => clearMcpProbeCache())

describe('probeMcpServers', () => {
  it('handshakes a live http server and reports the real tool count', async () => {
    const runtime = await startMcp()
    try {
      const results = await probeMcpServers({ demo: { type: 'http', url: runtime.url } })

      const result = results.get('demo')
      expect(result.status).toBe('connected')
      expect(result.toolCount).toBe(1)
      expect(result.tools[0].name).toBe('demo_tool')
      expect(result.error).toBeUndefined()
    } finally {
      await runtime.close()
    }
  })

  it('reports a closed port as failed instead of throwing', async () => {
    const runtime = await startMcp()
    const url = runtime.url
    await runtime.close()

    const results = await probeMcpServers({ demo: { type: 'http', url } })
    const result = results.get('demo')
    expect(result.status).toBe('failed')
    expect(typeof result.error).toBe('string')
  })

  it('handshakes a legacy SSE server and reports its tools', async () => {
    const runtime = await startSseMcp()
    try {
      const results = await probeMcpServers({ demo: { transport: 'sse', url: runtime.url } })

      const result = results.get('demo')
      expect(result.status).toBe('connected')
      expect(result.toolCount).toBe(1)
      expect(result.tools[0].name).toBe('sse_tool')
    } finally {
      await runtime.close()
    }
  })
})
