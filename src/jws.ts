/**
 * Canonical JSON and JSON Web Signatures made with did:ethr keys.
 *
 * - JSON is canonicalized with JCS (RFC 8785), so that the same object always
 *   gives the same bytes to sign or hash, whatever the order of its keys.
 * - A JWS is signed with ES256K by the secp256k1 key that controls the
 *   signer's did:ethr, inside the signer's own key management system. The
 *   `kid` of the protected header is the DID URL of that key in the DID
 *   document, e.g. `did:ethr:development:0x02…#controllerKey`.
 * - A verifier resolves the DID of the `kid` on-chain and checks the signature
 *   with the verification method of the *current* document. A signature made
 *   with a key the DID no longer lists (for example after an owner change)
 *   does not verify.
 *
 * Both the compact form `header.payload.signature` and the detached form
 * `header..signature` (RFC 7515, appendix F) are supported. In the detached
 * form the verifier supplies the payload, as for a signed Agent Card.
 */
import type { DIDDocument, IIdentifier } from '@veramo/core-types'
import canonicalizeModule from 'canonicalize'
import { verifyJWS } from 'did-jwt'
import type { VerificationMethod } from 'did-resolver'
import { createHash } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import type { Actor } from './actor.js'
import type { CheckResult } from './events.js'
import { controllerKey, resolveDidDocument } from './identity.js'
import { REASON } from './verification.js'

export const JWS_ALG = 'ES256K'

// `canonicalize` is a CommonJS module whose typings declare an ES default export.
const serialize: (input: unknown) => string | undefined =
  typeof canonicalizeModule === 'function'
    ? canonicalizeModule
    : (canonicalizeModule as unknown as { default: (input: unknown) => string | undefined }).default

/** The JCS (RFC 8785) serialization of a JSON value. */
export function canonicalJson(value: unknown): string {
  const json = serialize(value)
  if (json === undefined) throw new Error('value cannot be serialized as JSON')
  return json
}

export function base64url(input: string | Uint8Array): string {
  return Buffer.from(typeof input === 'string' ? Buffer.from(input, 'utf8') : input).toString('base64url')
}

export function fromBase64url(input: string): Buffer {
  return Buffer.from(input, 'base64url')
}

/** SHA-256 of the JCS serialization of a JSON value, base64url-encoded. */
export function digestJson(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value), 'utf8').digest('base64url')
}

export interface JwsHeader {
  alg: string
  /** DID URL of the signing key. */
  kid: string
  typ?: string
  [key: string]: unknown
}

const PUBLIC_KEY_DID = /^did:ethr:(?:[^:]+:)?0x0[23][0-9a-fA-F]{64}$/

/**
 * The DID URL of the verification method that holds the identifier's
 * controller key. A did:ethr made of a public key lists that key as
 * `#controllerKey`; a did:ethr made of an address only has the recovery
 * method `#controller`.
 */
export function signingKeyId(identifier: IIdentifier): string {
  return PUBLIC_KEY_DID.test(identifier.did) ? `${identifier.did}#controllerKey` : `${identifier.did}#controller`
}

export interface SignJwsOptions {
  /** Leave the payload out of the serialization: `header..signature`. */
  detached?: boolean
  /** Extra protected header parameters, e.g. `typ`. */
  header?: Record<string, unknown>
}

/** Signs `payload` with the identifier's controller key. Returns the compact (or detached) JWS. */
export async function signJws(
  actor: Actor,
  identifier: IIdentifier,
  payload: string | Uint8Array,
  options: SignJwsOptions = {},
): Promise<string> {
  const header: JwsHeader = { ...options.header, alg: JWS_ALG, kid: signingKeyId(identifier) }
  const encodedHeader = base64url(JSON.stringify(header))
  const encodedPayload = base64url(payload)
  const signature = await actor.agent.keyManagerSign({
    keyRef: controllerKey(identifier).kid,
    algorithm: JWS_ALG,
    data: `${encodedHeader}.${encodedPayload}`,
    encoding: 'utf-8',
  })
  return `${encodedHeader}.${options.detached ? '' : encodedPayload}.${signature}`
}

export type ProofPurpose = 'assertionMethod' | 'authentication'

export interface VerifyJwsOptions {
  /** The payload of a detached JWS. */
  payload?: string | Uint8Array
  /** The DID that must have signed. */
  signer?: string
  /** The signer's DID document, already resolved by the caller; resolved on-chain otherwise. */
  document?: DIDDocument
  /** Section of the DID document that must list the key (default `assertionMethod`). */
  proofPurpose?: ProofPurpose
}

export interface JwsVerification extends CheckResult {
  header?: JwsHeader
  /** The verified payload (for a compact JWS, the embedded one). */
  payload?: Buffer
  /** DID of the signer, taken from the `kid`. */
  signer?: string
}

function elapsedSince(start: number): number {
  return Math.round((performance.now() - start) * 100) / 100
}

function fullId(did: string, id: string): string {
  return id.startsWith('#') ? `${did}${id}` : id
}

/** The verification methods the document lists for `purpose`, by reference or embedded. */
function verificationMethodsOf(document: DIDDocument, purpose: ProofPurpose): VerificationMethod[] {
  return (document[purpose] ?? []).flatMap((entry) => {
    if (typeof entry !== 'string') return [entry]
    const method = (document.verificationMethod ?? []).find((vm) => fullId(document.id, vm.id) === fullId(document.id, entry))
    return method ? [method] : []
  })
}

/**
 * The verification method `kid` of the document, provided the document lists
 * it for `purpose` (by reference or embedded).
 */
export function findVerificationMethod(
  document: DIDDocument,
  kid: string,
  purpose: ProofPurpose = 'assertionMethod',
): VerificationMethod | undefined {
  return verificationMethodsOf(document, purpose).find((vm) => fullId(document.id, vm.id) === kid)
}

/**
 * Whether a compact JWS is signed with a key that `document` lists for
 * `purpose`: for a JWT credential, whose header does not name its key.
 */
export function signedWithKeyOf(document: DIDDocument, jws: string, purpose: ProofPurpose = 'assertionMethod'): boolean {
  try {
    verifyJWS(jws, verificationMethodsOf(document, purpose))
    return true
  } catch {
    return false
  }
}

function parseHeader(encoded: string): JwsHeader | undefined {
  try {
    const header = JSON.parse(fromBase64url(encoded).toString('utf8')) as Partial<JwsHeader>
    if (typeof header !== 'object' || header === null) return undefined
    if (typeof header.alg !== 'string' || typeof header.kid !== 'string') return undefined
    return header as JwsHeader
  } catch {
    return undefined
  }
}

/**
 * Verifies a JWS signed with a DID key. The result is `ok` when the signature
 * verifies with the key named by `kid` in the signer's current DID document.
 * Reasons: `malformed signature`, `signer mismatch`, `DID resolution failed`,
 * `key not in DID document`, `invalid signature`.
 */
export async function verifyJws(verifier: Actor, jws: string, options: VerifyJwsOptions = {}): Promise<JwsVerification> {
  const start = performance.now()
  const fail = (reason: string, details: Record<string, unknown> = {}, extra: Partial<JwsVerification> = {}) => ({
    ok: false,
    reason,
    durationMs: elapsedSince(start),
    details,
    ...extra,
  })

  const parts = typeof jws === 'string' ? jws.split('.') : []
  if (parts.length !== 3) return fail(REASON.signatureMalformed, { message: 'expected three dot-separated parts' })
  const [encodedHeader, embeddedPayload, signature] = parts as [string, string, string]
  const header = parseHeader(encodedHeader)
  if (!header) return fail(REASON.signatureMalformed, { message: 'invalid protected header' })
  if (header.alg !== JWS_ALG) return fail(REASON.signatureMalformed, { message: `unsupported alg ${header.alg}` })
  const signer = header.kid.split('#')[0]!
  if (!signer.startsWith('did:') || !header.kid.includes('#')) {
    return fail(REASON.signatureMalformed, { message: `kid is not a DID URL: ${header.kid}` })
  }
  if (options.signer !== undefined && signer !== options.signer) {
    return fail(REASON.signerMismatch, { expected: options.signer, kid: header.kid }, { header, signer })
  }

  let encodedPayload = embeddedPayload
  if (options.payload !== undefined) {
    if (embeddedPayload !== '' && embeddedPayload !== base64url(options.payload)) {
      return fail(REASON.signatureInvalid, { message: 'embedded payload differs from the expected one' }, { header, signer })
    }
    encodedPayload = base64url(options.payload)
  } else if (embeddedPayload === '') {
    return fail(REASON.signatureMalformed, { message: 'detached JWS without a payload' }, { header, signer })
  }

  let document = options.document
  if (!document || document.id !== signer) {
    try {
      document = await resolveDidDocument(verifier, signer)
    } catch (e) {
      return fail(REASON.resolution, { did: signer, message: (e as Error).message }, { header, signer })
    }
  }
  const method = findVerificationMethod(document, header.kid, options.proofPurpose)
  if (!method) {
    return fail(
      REASON.keyNotInDocument,
      { kid: header.kid, proofPurpose: options.proofPurpose ?? 'assertionMethod' },
      { header, signer },
    )
  }
  try {
    verifyJWS(`${encodedHeader}.${encodedPayload}.${signature}`, [method])
  } catch (e) {
    return fail(REASON.signatureInvalid, { kid: header.kid, message: (e as Error).message }, { header, signer })
  }
  return {
    ok: true,
    reason: REASON.signatureValid,
    durationMs: elapsedSince(start),
    details: { kid: header.kid },
    header,
    payload: fromBase64url(encodedPayload),
    signer,
  }
}
