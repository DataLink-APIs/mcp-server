// Drives the built server as an MCP client would, against a stand-in DataLink API on localhost.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer, request as httpRequest } from 'node:http'
import { mkdtemp, readFile, rm, stat, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const SERVER = fileURLToPath(new URL('../dist/index.js', import.meta.url))
const KEY = 'dl_live_test_key_from_exchange_000000000000000'
const calls = []
const spent = new Set()
let api, base

before(async () => {
  api = createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {}
      const auth = req.headers.authorization
      calls.push({ path: req.url, auth, body })
      const send = (status, payload) => {
        res.writeHead(status, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(payload))
      }
      if (req.url === '/v1/bootstrap/exchange') {
        if (body.key_name === 'Redirect me') {
          res.writeHead(307, { Location: '/elsewhere' })
          return res.end()
        }
        if (body.key_name === 'Too many') return send(429, { error: 'RATE_LIMIT_EXCEEDED', message: 'Slow down', status: 429 })
        if (body.key_name === 'Taken name') return send(409, { error: 'KEY_NAME_TAKEN', message: 'You already have a key with this name.', status: 409 })
        if (!body.bootstrap_token.startsWith('bt_good') || spent.has(body.bootstrap_token)) {
          return send(401, { error: 'INVALID_BOOTSTRAP_TOKEN', message: 'invalid', status: 401 })
        }
        spent.add(body.bootstrap_token)
        return send(201, { api_key: KEY, key_id: 'key_123', created_at: '2026-12-19T00:00:00.000Z' })
      }
      if (auth === 'Bearer dl_live_broke') return send(402, { error: 'INSUFFICIENT_CREDITS', message: 'Out of credits', status: 402, upgrade_url: 'https://example.test/up' })
      if (auth === 'Bearer dl_live_revoked') return send(401, { error: 'INVALID_API_KEY', message: 'Invalid API key', status: 401 })
      if (req.url === '/v1/domain' && body.domain === 'down.test') return send(503, { error: 'UPSTREAM_ERROR', message: 'Upstream unavailable', status: 503 })
      send(200, { success: true, endpoint: req.url.slice(4), credits_used: 1, credits_remaining: 99, data: { echo: body }, meta: { latency_ms: 1, cached: false } })
    })
  })
  await new Promise((r) => api.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${api.address().port}/v1`
})
after(() => api.close())

const newHome = () => mkdtemp(path.join(tmpdir(), 'dl-mcp-'))
const credFile = (home) => path.join(home, '.datalink', 'credentials')

async function connect(home, env = {}) {
  const client = new Client({ name: 'test', version: '1' })
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER],
    env: { HOME: home, PATH: process.env.PATH, DATALINK_BASE_URL: base, ...env },
    stderr: 'pipe',
  })
  let stderr = ''
  transport.stderr.on('data', (d) => (stderr += d))
  await client.connect(transport)
  return { client, stderr: () => stderr, call: async (name, args) => {
    const r = await client.callTool({ name, arguments: args })
    return { error: !!r.isError, text: r.content[0].text }
  } }
}

test('starts within 3 seconds with no key and lists five tools', async () => {
  const started = Date.now()
  const { client, call } = await connect(await newHome())
  assert.ok(Date.now() - started < 3000)
  const { tools } = await client.listTools()
  assert.deepEqual(tools.map((t) => t.name).sort(), ['audit_lead', 'create_api_key', 'enrich_domain_ip', 'lookup_phone', 'verify_email'])
  const r = await call('verify_email', { email: 'a@b.co' })
  assert.ok(r.error && r.text.includes('create_api_key') && r.text.includes('/dashboard/settings/tokens'))
  await client.close()
})

test('create_api_key saves the key privately, never shows it, and lookups use it at once', async () => {
  const home = await newHome()
  const { client, call, stderr } = await connect(home)
  const r = await call('create_api_key', { bootstrap_token: 'bt_good_1', key_name: 'Claude Desktop' })
  assert.ok(!r.error, r.text)
  assert.ok(r.text.includes('key_123') && !r.text.includes(KEY) && !r.text.includes('dl_live_'))
  assert.equal((await stat(credFile(home))).mode & 0o777, 0o600)
  assert.equal(JSON.parse(await readFile(credFile(home), 'utf8')).api_key, KEY)

  calls.length = 0
  const v = await call('verify_email', { email: 'a@b.co' })
  assert.ok(!v.error, v.text)
  assert.equal(calls[0].auth, `Bearer ${KEY}`)
  assert.equal(JSON.parse(v.text).credits_remaining, 99)
  assert.ok(!stderr().includes(KEY))
  await client.close()

  // a restart picks the saved key up; asking again does not spend another token
  const again = await connect(home)
  calls.length = 0
  assert.ok(!(await again.call('lookup_phone', { phone: '+447700900123' })).error)
  calls.length = 0
  const second = await again.call('create_api_key', { bootstrap_token: 'bt_good_2', key_name: 'Second key' })
  assert.ok(second.error && second.text.includes('has not been used'))
  assert.equal(calls.length, 0)
  const replaced = await again.call('create_api_key', { bootstrap_token: 'bt_good_2', key_name: 'Second key', replace_existing: true })
  assert.ok(!replaced.error, replaced.text)
  await again.client.close()
})

test('a saved key is never sent to a different API address', async () => {
  const home = await newHome()
  await mkdir(path.join(home, '.datalink'), { recursive: true })
  await writeFile(credFile(home), JSON.stringify({ api_key: KEY, base_url: 'https://api.datalinkapis.com/v1' }))
  const { client, call } = await connect(home)
  calls.length = 0
  assert.ok((await call('verify_email', { email: 'a@b.co' })).error)
  assert.equal(calls.length, 0)
  await client.close()
})

test('a bad token or taken name gives a clear error and saves nothing', async () => {
  const home = await newHome()
  const { client, call } = await connect(home)
  const bad = await call('create_api_key', { bootstrap_token: 'bt_nope', key_name: 'Claude Desktop' })
  assert.ok(bad.error && bad.text.includes('generate a new one'))
  const taken = await call('create_api_key', { bootstrap_token: 'bt_good_3', key_name: 'Taken name' })
  assert.ok(taken.error && taken.text.includes('KEY_NAME_TAKEN'))
  await assert.rejects(stat(credFile(home)))
  assert.deepEqual(await (await import('node:fs/promises')).readdir(path.join(home, '.datalink')), [])
  await client.close()
})

test('an unwritable key folder is detected before the token is spent', async () => {
  const home = await newHome()
  await writeFile(path.join(home, '.datalink'), 'a file, not a folder')
  const { client, call } = await connect(home)
  calls.length = 0
  const r = await call('create_api_key', { bootstrap_token: 'bt_good_4', key_name: 'Claude Desktop' })
  assert.ok(r.error && r.text.includes('has not been used'))
  assert.equal(calls.length, 0)
  await client.close()
})

test('DATALINK_API_KEY wins, and errors are explained without the key', async () => {
  for (const [key, expected] of [['dl_live_broke', 'https://example.test/up'], ['dl_live_revoked', 'rejected']]) {
    const { client, call } = await connect(await newHome(), { DATALINK_API_KEY: key })
    const r = await call('audit_lead', { email: 'a@b.co' })
    assert.ok(r.error && r.text.includes(expected) && !r.text.includes(key), r.text)
    const c = await call('create_api_key', { bootstrap_token: 'bt_good_5', key_name: 'Claude Desktop' })
    assert.ok(c.error && c.text.includes('has not been used'))
    await client.close()
  }
})

test('enrich_domain_ip: needs an input, combines both, and keeps the half that worked', async () => {
  const { client, call } = await connect(await newHome(), { DATALINK_API_KEY: 'dl_live_ok' })
  assert.ok((await call('enrich_domain_ip', {})).error)
  const both = JSON.parse((await call('enrich_domain_ip', { domain: 'acme.com', ip: '8.8.8.8' })).text)
  assert.ok(both.domain && both.ip && both.credits_used === 2 && !both.errors)
  const half = JSON.parse((await call('enrich_domain_ip', { domain: 'down.test', ip: '8.8.8.8' })).text)
  assert.ok(half.ip && half.errors.domain.includes('UPSTREAM_ERROR'))
  assert.ok((await call('enrich_domain_ip', { domain: 'down.test' })).error)
  await client.close()
})

test('stdout carries only JSON-RPC frames', async () => {
  const child = spawn(process.execPath, [SERVER], { env: { HOME: await newHome(), PATH: process.env.PATH, DATALINK_BASE_URL: base } })
  let out = ''
  child.stdout.on('data', (d) => (out += d))
  const send = (m) => child.stdin.write(`${JSON.stringify(m)}\n`)
  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } })
  send({ jsonrpc: '2.0', method: 'notifications/initialized' })
  send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'verify_email', arguments: { email: 'a@b.co' } } })
  await new Promise((r) => setTimeout(r, 1500))
  child.kill()
  const lines = out.split('\n').filter(Boolean)
  assert.equal(lines.length, 2)
  for (const line of lines) assert.equal(JSON.parse(line).jsonrpc, '2.0')
})

test('HTTP mode answers local requests and refuses other hosts and web origins', async () => {
  const port = 40000 + Math.floor(Math.random() * 10000)
  const child = spawn(process.execPath, [SERVER], { env: { HOME: await newHome(), PATH: process.env.PATH, TRANSPORT: 'http', PORT: String(port), DATALINK_BASE_URL: base } })
  await new Promise((r) => child.stderr.once('data', r))
  const post = (headers) =>
    new Promise((resolve, reject) => {
      const req = httpRequest({ host: '127.0.0.1', port, path: '/mcp', method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers } }, (res) => {
        let text = ''
        res.on('data', (d) => (text += d))
        res.on('end', () => resolve({ status: res.statusCode, text }))
      })
      req.on('error', reject)
      req.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }))
    })
  try {
    const local = await post({})
    assert.equal(local.status, 200)
    assert.ok(local.text.includes('create_api_key'))
    assert.equal((await post({ Origin: 'http://localhost:5173' })).status, 200)
    assert.equal((await post({ Host: 'evil.example' })).status, 403)
    assert.equal((await post({ Origin: 'https://evil.example' })).status, 403)
    assert.equal((await post({ Origin: 'null' })).status, 403)
    // a hostile path must not take the server down
    const hostile = await new Promise((resolve, reject) =>
      httpRequest({ host: '127.0.0.1', port, path: '//[' }, (res) => resolve(res.statusCode)).on('error', reject).end(),
    )
    assert.equal(hostile, 404)
    assert.equal((await post({})).status, 200)
  } finally {
    child.kill()
  }
})

test('redirects are not followed, and a 429 from the exchange saves nothing', async () => {
  const home = await newHome()
  const { client, call } = await connect(home)
  calls.length = 0
  assert.ok((await call('create_api_key', { bootstrap_token: 'bt_good_6', key_name: 'Redirect me' })).error)
  assert.deepEqual(calls.map((c) => c.path), ['/v1/bootstrap/exchange'])
  const limited = await call('create_api_key', { bootstrap_token: 'bt_good_6', key_name: 'Too many' })
  assert.ok(limited.error && limited.text.includes('RATE_LIMIT_EXCEEDED'))
  await assert.rejects(stat(credFile(home)))
  await client.close()
})

test('a key for another address, an unreadable file or a folder in the way is never overwritten by accident', async () => {
  for (const content of [JSON.stringify({ api_key: KEY, base_url: 'https://api.datalinkapis.com/v1' }), 'not json']) {
    const home = await newHome()
    await mkdir(path.join(home, '.datalink'), { recursive: true })
    await writeFile(credFile(home), content)
    const { client, call } = await connect(home)
    calls.length = 0
    const r = await call('create_api_key', { bootstrap_token: 'bt_good_7', key_name: 'Claude Desktop' })
    assert.ok(r.error && r.text.includes('has not been used'), r.text)
    assert.equal(calls.length, 0)
    assert.equal(await readFile(credFile(home), 'utf8'), content)
    await client.close()
  }
  const home = await newHome()
  await mkdir(credFile(home), { recursive: true })
  const { client, call } = await connect(home)
  calls.length = 0
  const r = await call('create_api_key', { bootstrap_token: 'bt_good_8', key_name: 'Claude Desktop', replace_existing: true })
  assert.ok(r.error && r.text.includes('has not been used'), r.text)
  assert.equal(calls.length, 0)
  await client.close()
})

test('a rejected saved key says how to replace it', async () => {
  const home = await newHome()
  await mkdir(path.join(home, '.datalink'), { recursive: true })
  await writeFile(credFile(home), JSON.stringify({ api_key: 'dl_live_revoked', base_url: base }))
  const { client, call } = await connect(home)
  const r = await call('verify_email', { email: 'a@b.co' })
  assert.ok(r.error && r.text.includes('replace_existing') && !r.text.includes('dl_live_'))
  await client.close()
})

const run = (env) =>
  new Promise((resolve) => {
    const child = spawn(process.execPath, [SERVER], { env: { PATH: process.env.PATH, ...env } })
    let stderr = ''
    child.stderr.on('data', (d) => (stderr += d))
    child.on('exit', (code) => resolve({ code, stderr }))
  })

test('plain http to another machine is refused, and a busy port exits cleanly', async () => {
  const bad = await run({ HOME: await newHome(), DATALINK_BASE_URL: 'http://example.com/v1' })
  assert.equal(bad.code, 1)
  assert.match(bad.stderr, /must use https/)
  const busy = await run({ HOME: await newHome(), TRANSPORT: 'http', PORT: String(api.address().port) })
  assert.equal(busy.code, 1)
  assert.match(busy.stderr, /EADDRINUSE/)
  assert.doesNotMatch(busy.stderr, /node:events/)
})
