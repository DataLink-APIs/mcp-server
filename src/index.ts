#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { baseUrl } from './credentials.js'
import { startHttp } from './http.js'
import { createServer } from './tools.js'

// stdout carries the protocol and nothing else: send any stray logging to stderr
console.log = console.info = console.debug = console.warn = console.error

async function main() {
  baseUrl() // fail now, not on the first call, if the address is unusable
  const transport = process.env.TRANSPORT?.trim().toLowerCase() || 'stdio'
  if (transport === 'http') {
    const port = Number(process.env.PORT || 3100)
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT must be a number from 1 to 65535')
    startHttp(port)
  } else if (transport === 'stdio') {
    await createServer().connect(new StdioServerTransport())
  } else {
    throw new Error('TRANSPORT must be "stdio" or "http"')
  }
}

main().catch((error) => {
  console.error('[datalink]', (error as Error).message)
  process.exit(1)
})
