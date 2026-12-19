/**
 * Where the API key comes from, and where a key obtained with a bootstrap token is kept.
 *
 * DATALINK_API_KEY wins. Otherwise the key is read from ~/.datalink/credentials (readable by this
 * user only). The saved key is tied to the API address it was issued by, so pointing the server at a
 * different address never sends it there.
 */
import { chmod, mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'

export const DEFAULT_BASE_URL = 'https://api.datalinkapis.com/v1'

export function baseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.DATALINK_BASE_URL?.trim() || DEFAULT_BASE_URL
  const url = new URL(raw)
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
    throw new Error('DATALINK_BASE_URL must use https')
  }
  return raw.replace(/\/+$/, '')
}

export function credentialsPath(): string {
  return path.join(homedir(), '.datalink', 'credentials')
}

export interface SavedCredentials {
  api_key: string
  key_id: string
  key_name: string
  base_url: string
  created_at: string
}

export async function readSaved(): Promise<SavedCredentials | null> {
  try {
    const parsed = JSON.parse(await readFile(credentialsPath(), 'utf8')) as SavedCredentials
    return typeof parsed?.api_key === 'string' && parsed.base_url === baseUrl() ? parsed : null
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    console.error(`[datalink] could not read ${credentialsPath()}: ${(error as Error).name}`)
    return null
  }
}

export async function currentKey(): Promise<{ key: string; source: 'env' | 'file' } | null> {
  const fromEnv = process.env.DATALINK_API_KEY?.trim()
  if (fromEnv) return { key: fromEnv, source: 'env' }
  const saved = await readSaved()
  return saved ? { key: saved.api_key, source: 'file' } : null
}

/**
 * Prove the file can be written BEFORE a bootstrap token is spent, then return the function that
 * writes it. A key that cannot be saved would otherwise be lost: it is only ever returned once.
 */
export async function prepareSave(): Promise<{ save(c: SavedCredentials): Promise<void>; discard(): Promise<void> }> {
  const target = credentialsPath()
  const dir = path.dirname(target)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const temp = `${target}.${process.pid}.tmp`
  await rm(temp, { force: true })
  const handle = await open(temp, 'wx', 0o600)
  return {
    async save(credentials) {
      await handle.writeFile(`${JSON.stringify(credentials, null, 2)}\n`)
      await handle.close()
      await chmod(temp, 0o600)
      await rename(temp, target)
    },
    async discard() {
      await handle.close().catch(() => {})
      await rm(temp, { force: true })
    },
  }
}
