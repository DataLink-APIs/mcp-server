import { DataLinkError, QuotaExceededError, RateLimitError } from '@datalinkapis/sdk'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'

export const KEYS_URL = 'https://www.datalinkapis.com/dashboard/keys'
export const TOKENS_URL = 'https://www.datalinkapis.com/dashboard/settings/tokens'

export function ok(value: object): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] }
}

export function fail(message: string): CallToolResult {
  return { isError: true, content: [{ type: 'text', text: message }] }
}

export const NO_KEY =
  `No DataLink API key is set up. Ask the user to generate a bootstrap token at ${TOKENS_URL} ` +
  'and give it to you, then call create_api_key. Alternatively they can set DATALINK_API_KEY in this server\'s configuration.'

/** A message the assistant can act on. Never includes the key. */
export function describeError(error: unknown, source: 'env' | 'file'): string {
  if (error instanceof QuotaExceededError) {
    return `The DataLink account is out of credits.${error.upgradeUrl ? ` The user can add credits at ${error.upgradeUrl}` : ''}`
  }
  if (error instanceof RateLimitError) {
    return `DataLink rate limit reached.${error.retryAfter ? ` Try again in ${error.retryAfter} seconds.` : ' Try again shortly.'}`
  }
  if (error instanceof DataLinkError) {
    if (error.status === 401) {
      const fix =
        source === 'env'
          ? 'Ask the user to update DATALINK_API_KEY in this server\'s configuration.'
          : `To replace the saved key, ask the user for a new token from ${TOKENS_URL}, then call create_api_key with replace_existing set to true.`
      return `The DataLink API key was rejected (${error.code}). It may have been revoked (${KEYS_URL}). ${fix}`
    }
    return `DataLink error ${error.code}: ${error.message}`
  }
  // The SDK's own setup errors name the problem and never include the key
  if (error instanceof TypeError && error.message.startsWith('DataLinkClient:')) return error.message
  return 'Unexpected error while calling DataLink.'
}
