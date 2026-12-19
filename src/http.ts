/**
 * Optional Streamable HTTP transport, for programs on this computer only. It listens on the loopback
 * address and refuses requests that name another host or come from a web page on another origin,
 * because anyone who can call it spends the account's credits.
 */
import { createServer as createHttpServer, type IncomingMessage, type Server } from 'node:http'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { createServer } from './tools.js'

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])

export function isLocalRequest(req: IncomingMessage): boolean {
  const hostname = (value: string | undefined, prefix = '') => {
    try {
      return new URL(prefix + value).hostname
    } catch {
      return ''
    }
  }
  if (!LOCAL_HOSTS.has(hostname(req.headers.host, 'http://'))) return false
  return req.headers.origin === undefined || LOCAL_HOSTS.has(hostname(req.headers.origin))
}

export function startHttp(port: number): Server {
  const http = createHttpServer(async (req, res) => {
    const reply = (status: number, message: string) => {
      res.writeHead(status, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message }, id: null }))
    }
    try {
      if (!isLocalRequest(req)) return reply(403, 'Only local requests are accepted')
      // Compared as text: parsing a hostile path (for example "//[") can throw
      if (req.url?.split('?')[0] !== '/mcp') return reply(404, 'Use /mcp')
      if (req.method !== 'POST') return reply(405, 'Method not allowed')
      // Stateless: a fresh server and transport per request
      const server = createServer()
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined })
      res.on('close', () => {
        void transport.close()
        void server.close()
      })
      await server.connect(transport)
      await transport.handleRequest(req, res)
    } catch (error) {
      console.error('[datalink] request failed:', (error as Error).name)
      if (!res.headersSent) reply(500, 'Internal error')
    }
  })
  http.on('error', (error: NodeJS.ErrnoException) => {
    console.error(`[datalink] cannot listen on port ${port}: ${error.code ?? error.message}`)
    process.exit(1)
  })
  http.listen(port, '127.0.0.1', () => console.error(`[datalink] listening on http://127.0.0.1:${port}/mcp`))
  return http
}
