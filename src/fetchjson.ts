/**
 * Fetching a JSON document that someone else publishes, such as an issuer's
 * list of endorsements or an arbiter's list of credentials: with a timeout and
 * a size limit, and no redirects, so a slow, large or malicious list cannot
 * stall the reader. Internal: the package does not export this module.
 */
import type { DIDDocument } from '@veramo/core-types'

export interface FetchLimits {
  /** Time allowed to fetch one document (default 3 s). */
  timeoutMs?: number
  /** Largest document accepted, in bytes (default 256 KiB). */
  maxBytes?: number
  fetch?: typeof fetch
}

async function readLimited(response: Response, maxBytes: number): Promise<string> {
  const declared = Number(response.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > maxBytes) throw new Error(`the list is larger than ${maxBytes} bytes`)
  if (!response.body) return ''
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > maxBytes) {
      await reader.cancel()
      throw new Error(`the list is larger than ${maxBytes} bytes`)
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/** GETs `url` and parses the JSON body, within the limits; throws on any failure. */
export async function fetchJsonDocument(url: string, limits: FetchLimits = {}): Promise<unknown> {
  const response = await (limits.fetch ?? fetch)(url, {
    redirect: 'error',
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(limits.timeoutMs ?? 3000),
  })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  return JSON.parse(await readLimited(response, limits.maxBytes ?? 256 * 1024)) as unknown
}

/** The URLs of the services of type `type` in a DID document. */
export function serviceUrls(document: DIDDocument, type: string): string[] {
  return (document.service ?? []).flatMap((s) => (s.type === type && typeof s.serviceEndpoint === 'string' ? [s.serviceEndpoint] : []))
}
