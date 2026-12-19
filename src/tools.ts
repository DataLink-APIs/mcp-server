import { DataLinkClient, type ApiResponse } from '@datalinkapis/sdk'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import { KeyLeftInTempFile, baseUrl, currentKey, existingFile, prepareSave } from './credentials.js'
import { KEYS_URL, NO_KEY, TOKENS_URL, describeError, fail, ok } from './results.js'
import { VERSION } from './version.js'

/** Run a lookup with whatever key is set up right now, so a key created a moment ago works without a restart. */
async function withClient(run: (client: DataLinkClient, source: 'env' | 'file') => Promise<CallToolResult>): Promise<CallToolResult> {
  const current = await currentKey()
  if (!current) return fail(NO_KEY)
  try {
    return await run(new DataLinkClient({ apiKey: current.key, baseUrl: baseUrl(), fetch: noRedirects }), current.source)
  } catch (error) {
    return fail(describeError(error, current.source))
  }
}

// The API never redirects. Following one could send the token, or a lead's details, to another host.
const noRedirects: typeof fetch = (input, init) => fetch(input, { ...init, redirect: 'error' })

const flatten = <T>(r: ApiResponse<T>) => ({
  ...r.data,
  credits_used: r.credits_used,
  credits_remaining: r.credits_remaining,
  cached: r.meta?.cached ?? false,
})

const email = z.string().min(3).max(320).describe('Email address')
const phone = z.string().min(4).max(20).describe('Phone number in E.164 format, e.g. +447700900123')
const domain = z.string().min(3).max(253).describe('Domain without protocol, e.g. acme.com')
const ip = z.string().min(2).max(45).describe('IPv4 or IPv6 address')
const noCache = z.boolean().optional().describe('Skip your cached result and run a fresh lookup. Full credits are charged.')

const LOOKUP = { readOnlyHint: true, openWorldHint: true }

// One exchange at a time: two in flight would race to write the same file
let exchangeQueue: Promise<unknown> = Promise.resolve()

export function createServer(): McpServer {
  const server = new McpServer({ name: 'datalinkapis', version: VERSION })

  server.registerTool(
    'verify_email',
    {
      title: 'Verify an email address',
      description:
        'Check an email address before sending outreach or importing a lead. Returns whether it is valid and deliverable, ' +
        'the syntax, MX and SMTP results, and whether it is disposable, a role address, a free provider or a known spam trap. ' +
        'valid true with deliverable false means the domain accepts mail for any address (catch-all), so the mailbox cannot be confirmed either way: ' +
        'report it as unconfirmed, not as a bad address. Costs 1 credit.',
      inputSchema: { email, no_cache: noCache },
      annotations: LOOKUP,
    },
    async (args) => withClient(async (c) => ok(flatten(await c.email.verify(args)))),
  )

  server.registerTool(
    'lookup_phone',
    {
      title: 'Look up a phone number',
      description:
        'Check a phone number. Returns whether it is valid, its line type (mobile, landline or voip), carrier, country, ' +
        'and for mobiles whether it is currently reachable on the network. Costs 2 credits.',
      inputSchema: { phone },
      annotations: LOOKUP,
    },
    async (args) => withClient(async (c) => ok(flatten(await c.phone.lookup(args)))),
  )

  server.registerTool(
    'enrich_domain_ip',
    {
      title: 'Check a domain or IP address',
      description:
        'Assess a domain, an IP address or both for fraud signals. A domain returns registration age, registrar, DNS and ' +
        'email records and a safety score (2 credits). An IP returns location, ISP, ASN, VPN, proxy, Tor and datacenter flags ' +
        'and a threat score (1 credit). Give at least one.',
      inputSchema: { domain: domain.optional(), ip: ip.optional(), no_cache: noCache },
      annotations: LOOKUP,
    },
    async ({ domain, ip, no_cache }) => {
      if (!domain && !ip) return fail('Give a domain, an IP address or both.')
      return withClient(async (c, source) => {
        const [d, i] = await Promise.allSettled([
          domain ? c.domain.enrich({ domain, no_cache }) : Promise.resolve(null),
          ip ? c.ip.enrich({ ip, no_cache }) : Promise.resolve(null),
        ])
        const result: Record<string, unknown> = {}
        const errors: Record<string, string> = {}
        let used = 0
        let remaining: number | undefined
        let cached = true
        for (const [name, settled] of [['domain', d], ['ip', i]] as const) {
          if (settled.status === 'rejected') errors[name] = describeError(settled.reason, source)
          else if (settled.value) {
            result[name] = settled.value.data
            used += settled.value.credits_used
            remaining = Math.min(remaining ?? Infinity, settled.value.credits_remaining)
            cached = cached && (settled.value.meta?.cached ?? false)
          }
        }
        if (Object.keys(result).length === 0) return fail(Object.values(errors).join(' '))
        return ok({ ...result, credits_used: used, credits_remaining: remaining, cached, ...(Object.keys(errors).length ? { errors } : {}) })
      })
    },
  )

  server.registerTool(
    'audit_lead',
    {
      title: 'Score a lead',
      description:
        'Score how trustworthy a lead is from any of email, phone, domain and IP. Returns lead_quality_score (0-100, higher is better) ' +
        'and recommended_action: approve (70 and above), review (40-69) or reject (below 40), with the signals behind them. ' +
        'A score needs at least two fields; with fewer usable results the score is null and score_computed is false, so do not guess one. ' +
        'Use it before onboarding a user, approving a transaction or enriching a CRM record. Costs 1-5 credits.',
      inputSchema: { email: email.optional(), phone: phone.optional(), domain: domain.optional(), ip: ip.optional(), no_cache: noCache },
      annotations: LOOKUP,
    },
    async (args) => {
      if (!args.email && !args.phone && !args.domain && !args.ip) return fail('Give at least one of email, phone, domain or ip (two for a score).')
      return withClient(async (c) => ok(flatten(await c.lead.audit(args))))
    },
  )

  server.registerTool(
    'create_api_key',
    {
      title: 'Set up a DataLink API key',
      description:
        `Use once, during setup, to turn a bootstrap token into a permanent DataLink API key. The user generates the token at ${TOKENS_URL}; ` +
        'it expires after 15 minutes and works once. The key is saved privately on this computer and used straight away. ' +
        'It is not shown to you, and there is nothing to copy or restart.',
      inputSchema: {
        bootstrap_token: z.string().min(1).max(200).describe('The token the user generated. Starts with bt_'),
        key_name: z.string().min(5).max(100).describe('Name for the key, shown in the dashboard, e.g. "Claude Desktop"'),
        replace_existing: z.boolean().optional().describe('Set to true only if the user asked to replace a key saved earlier'),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    async (args) => {
      const run = exchangeQueue.then(() => createApiKey(args))
      exchangeQueue = run.catch(() => {})
      return run
    },
  )

  return server
}

async function createApiKey(args: { bootstrap_token: string; key_name: string; replace_existing?: boolean }): Promise<CallToolResult> {
  if (process.env.DATALINK_API_KEY?.trim()) {
    return fail('DATALINK_API_KEY is already set for this server, and it takes priority over a saved key. The token has not been used.')
  }
  const existing = args.replace_existing ? null : await existingFile()
  if (existing) {
    const what =
      existing.baseUrl === baseUrl()
        ? 'A DataLink API key is already saved on this computer, so the lookup tools work now.'
        : existing.baseUrl
          ? `A DataLink API key for a different address (${existing.baseUrl}) is saved on this computer.`
          : 'A DataLink key file is already on this computer but cannot be read.'
    return fail(`${what} The token has not been used. To replace the saved key, ask the user, then call again with replace_existing set to true.`)
  }

  let slot: Awaited<ReturnType<typeof prepareSave>>
  try {
    slot = await prepareSave()
  } catch {
    return fail('The key could not be saved on this computer (the ~/.datalink folder is not writable), so the token has not been used.')
  }

  let keyId = ''
  try {
    const response = await fetch(`${baseUrl()}/bootstrap/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ bootstrap_token: args.bootstrap_token.trim(), key_name: args.key_name }),
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
    })
    const body = (await response.json().catch(() => null)) as Record<string, string> | null
    if (response.status !== 201 || typeof body?.api_key !== 'string') {
      await slot.discard()
      if (body?.error === 'INVALID_BOOTSTRAP_TOKEN') {
        return fail(`That bootstrap token is invalid, expired or already used. Ask the user to generate a new one at ${TOKENS_URL}`)
      }
      return fail(body?.message ? `DataLink error ${body.error}: ${body.message}` : `The exchange failed with status ${response.status}.`)
    }
    keyId = body.key_id
    await slot.save({ api_key: body.api_key, key_id: body.key_id, key_name: args.key_name, base_url: baseUrl(), created_at: body.created_at })
    return ok({
      key_id: body.key_id,
      key_name: args.key_name,
      message: 'API key created and saved on this computer. The lookup tools work now. The user can review or revoke it at ' + KEYS_URL,
    })
  } catch (error) {
    if (error instanceof KeyLeftInTempFile) {
      return fail(
        `A key was created (id ${keyId}) and written to ${error.path}, but could not be moved into place. ` +
          'Ask the user to rename that file to "credentials" in the same folder.',
      )
    }
    await slot.discard()
    return fail(
      keyId
        ? `A key was created (id ${keyId}) but could not be saved. Ask the user to revoke it at ${KEYS_URL}`
        : `Could not complete the exchange with DataLink. If a new key appears at ${KEYS_URL}, revoke it and use a new token.`,
    )
  }
}
