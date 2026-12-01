/**
 * Endorsements: the edges of the Web of Trust.
 *
 * An `EndorsementCredential` is a W3C VC 1.1 JWT, signed with ES256K, in which
 * one issuer (the endorser, the VC issuer) vouches for another issuer (the
 * endorsed one, the credential subject) for some skills, with a weight:
 *
 * ```json
 * "credentialSubject": { "id": "<endorsed issuer DID>", "scope": ["hotel-booking"], "weight": 0.9 }
 * ```
 *
 * Like any credential of the library it can carry a `credentialStatus`
 * entry, so the endorser can revoke it on-chain.
 *
 * Endorsements are found through an {@link EndorsementSource}: the list
 * published by the endorsed issuer at the `EndorsementList` service of its DID
 * document, or an index. Either way they are untrusted until verified: the
 * Web of Trust (trust.ts) checks every signature, date, scope and status bit.
 */
import type { CredentialStatusReference, VerifiableCredential } from '@veramo/core-types'
import { decodeCredentialToObject, extractIssuer } from '@veramo/utils'
import { createHash } from 'node:crypto'
import type { Actor } from './actor.js'
import { CREDENTIALS_CONTEXT } from './credentials.js'
import { resolveDidDocument } from './identity.js'
import { fromBase64url } from './jws.js'

export const ENDORSEMENT_CREDENTIAL_TYPE = 'EndorsementCredential'
/** Type of the DID document service that points to an issuer's list of endorsements. */
export const ENDORSEMENT_LIST_SERVICE_TYPE = 'EndorsementList'

const ONE_YEAR_MS = 365 * 24 * 3600 * 1000

export interface EndorsementInput {
  /** DID of the endorser; it must be managed by the issuing actor. */
  issuer: string
  /** DID of the endorsed issuer. */
  subject: string
  /** Skills the endorsement covers, e.g. `['hotel-booking']`. */
  scope: string[]
  /** How much the endorser vouches for the subject, in (0, 1]. */
  weight: number
  issuanceDate?: Date
  /** Defaults to one year after the issuance date. */
  expirationDate?: Date
  credentialStatus?: CredentialStatusReference
}

function checkWeight(weight: unknown): weight is number {
  return typeof weight === 'number' && Number.isFinite(weight) && weight > 0 && weight <= 1
}

function checkScope(scope: unknown): scope is string[] {
  return Array.isArray(scope) && scope.length > 0 && scope.every((s) => typeof s === 'string' && s.length > 0)
}

/** Issues an `EndorsementCredential` signed by the endorser's controller key. */
export async function issueEndorsement(endorser: Actor, input: EndorsementInput): Promise<VerifiableCredential> {
  if (!checkWeight(input.weight)) throw new Error(`invalid endorsement weight: ${input.weight} (expected a number in (0, 1])`)
  if (!checkScope(input.scope)) throw new Error('an endorsement needs a non-empty scope of skills')
  if (input.issuer === input.subject) throw new Error('an issuer cannot endorse itself')
  const issuanceDate = input.issuanceDate ?? new Date()
  const expirationDate = input.expirationDate ?? new Date(issuanceDate.getTime() + ONE_YEAR_MS)
  return endorser.agent.createVerifiableCredential({
    credential: {
      '@context': [CREDENTIALS_CONTEXT],
      type: ['VerifiableCredential', ENDORSEMENT_CREDENTIAL_TYPE],
      issuer: { id: input.issuer },
      issuanceDate: issuanceDate.toISOString(),
      expirationDate: expirationDate.toISOString(),
      credentialSubject: { id: input.subject, scope: [...input.scope], weight: input.weight },
      ...(input.credentialStatus ? { credentialStatus: input.credentialStatus } : {}),
    },
    proofFormat: 'jwt',
  })
}

/** The compact JWT of a credential issued with the JWT proof format. */
export function credentialJwt(credential: VerifiableCredential | string): string {
  const jwt = typeof credential === 'string' ? credential : credential.proof?.jwt
  if (typeof jwt !== 'string') throw new Error('the credential has no JWT proof')
  return jwt
}

/** base64url SHA-256 of a JWT: how a credential is referred to in logs and decisions. */
export function jwtHash(jwt: string): string {
  return createHash('sha256').update(jwt, 'ascii').digest('base64url')
}

/** An endorsement read from its signed JWT. */
export interface Endorsement {
  jwt: string
  /** {@link jwtHash} of the JWT. */
  hash: string
  endorser: string
  endorsed: string
  scope: string[]
  weight: number
  /** Start of validity (`nbf`), ms since the epoch. */
  issuedAt: number
  /** End of validity (`exp`), ms since the epoch, if any. */
  expiresAt?: number
  credential: VerifiableCredential
}

/**
 * Reads an endorsement from a JWT whose signature was verified, or explains
 * why it is not a well-formed one. The fields are taken from the signed
 * payload only.
 */
export function parseEndorsement(jwt: string): { ok: true; endorsement: Endorsement } | { ok: false; reason: string } {
  let credential: VerifiableCredential
  let payload: { nbf?: unknown; exp?: unknown }
  try {
    credential = decodeCredentialToObject(jwt)
    payload = JSON.parse(fromBase64url(jwt.split('.')[1] ?? '').toString('utf8')) as typeof payload
  } catch {
    return { ok: false, reason: 'not a credential' }
  }
  const types = Array.isArray(credential.type) ? credential.type : [credential.type]
  if (!types.includes(ENDORSEMENT_CREDENTIAL_TYPE)) return { ok: false, reason: 'not an endorsement' }
  const subject = credential.credentialSubject as { id?: unknown; scope?: unknown; weight?: unknown }
  if (typeof subject.id !== 'string') return { ok: false, reason: 'endorsement without subject' }
  if (!checkScope(subject.scope)) return { ok: false, reason: 'endorsement without scope' }
  if (!checkWeight(subject.weight)) return { ok: false, reason: 'invalid endorsement weight' }
  if (typeof payload.nbf !== 'number') return { ok: false, reason: 'endorsement without issuance date' }
  const endorser = extractIssuer(credential, { removeParameters: true })
  if (endorser === subject.id) return { ok: false, reason: 'self-endorsement' }
  return {
    ok: true,
    endorsement: {
      jwt,
      hash: jwtHash(jwt),
      endorser,
      endorsed: subject.id,
      scope: subject.scope,
      weight: subject.weight,
      issuedAt: payload.nbf * 1000,
      ...(typeof payload.exp === 'number' ? { expiresAt: payload.exp * 1000 } : {}),
      credential,
    },
  }
}

/**
 * Verifies only the signature of an endorsement JWT, with the endorser's
 * current key: dates and status are checked later, on the endorsement that
 * counts (the most recent one of its endorser), so that an expired or revoked
 * newer endorsement is not replaced by an older one.
 */
export async function verifyEndorsementSignature(
  verifier: Actor,
  jwt: string,
): Promise<{ ok: true; endorsement: Endorsement } | { ok: false; reason: string }> {
  let verified: boolean
  try {
    const result = await verifier.agent.verifyCredential({
      credential: jwt,
      policies: { credentialStatus: false, expirationDate: false, issuanceDate: false },
    })
    verified = result.verified
  } catch {
    verified = false
  }
  if (!verified) return { ok: false, reason: 'invalid endorsement signature' }
  return parseEndorsement(jwt)
}

/** What a source knows about the endorsements of one issuer. Untrusted. */
export interface EndorsementListing {
  /** Endorsement JWTs whose subject is the issuer, according to the source. */
  endorsements: string[]
  /** Problems met while reading the list, e.g. an unreachable or oversized list. */
  problems?: string[]
}

/** Where a verifier finds the endorsements of an issuer. */
export interface EndorsementSource {
  endorsementsOf(issuer: string): Promise<EndorsementListing>
}

/** The JSON document published at an `EndorsementList` service. */
export interface EndorsementListDocument {
  issuer: string
  endorsements: string[]
}

/** Builds the document an issuer publishes at its `EndorsementList` service. */
export function endorsementListDocument(issuer: string, endorsements: Array<VerifiableCredential | string>): EndorsementListDocument {
  return { issuer, endorsements: endorsements.map(credentialJwt) }
}

export interface DidServiceSourceOptions {
  /** Time allowed to fetch one list (default 3 s). */
  timeoutMs?: number
  /** Largest list accepted, in bytes (default 256 KiB). */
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

/**
 * Reads an issuer's endorsements from the `EndorsementList` services of its
 * DID document, resolved through the verifier's own resolver. Each list is
 * fetched with a timeout and a size limit; redirects are refused.
 */
export class DidServiceEndorsementSource implements EndorsementSource {
  constructor(
    private readonly verifier: Actor,
    private readonly options: DidServiceSourceOptions = {},
  ) {}

  async endorsementsOf(issuer: string): Promise<EndorsementListing> {
    const problems: string[] = []
    let urls: string[]
    try {
      const document = await resolveDidDocument(this.verifier, issuer)
      urls = (document.service ?? []).flatMap((s) =>
        s.type === ENDORSEMENT_LIST_SERVICE_TYPE && typeof s.serviceEndpoint === 'string' ? [s.serviceEndpoint] : [],
      )
    } catch (e) {
      return { endorsements: [], problems: [`DID resolution failed: ${(e as Error).message}`] }
    }
    const endorsements: string[] = []
    const fetchImpl = this.options.fetch ?? fetch
    for (const url of urls) {
      try {
        const response = await fetchImpl(url, {
          redirect: 'error',
          headers: { accept: 'application/json' },
          signal: AbortSignal.timeout(this.options.timeoutMs ?? 3000),
        })
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        const document = JSON.parse(await readLimited(response, this.options.maxBytes ?? 256 * 1024)) as Partial<EndorsementListDocument>
        if (!Array.isArray(document.endorsements)) throw new Error('no endorsements array')
        endorsements.push(...document.endorsements.filter((e): e is string => typeof e === 'string'))
      } catch (e) {
        problems.push(`endorsement list ${url} unavailable: ${(e as Error).message}`)
      }
    }
    return problems.length > 0 ? { endorsements, problems } : { endorsements }
  }
}

/**
 * An index of endorsements, kept in memory: subject → endorsement JWTs. It is
 * as untrusted as any other source: it files each JWT under the subject its
 * payload names (or under the subject it is told), and checks nothing.
 */
export class EndorsementIndex implements EndorsementSource {
  private readonly bySubject = new Map<string, string[]>()

  /** Files endorsements under the subject their (unverified) payload names. */
  add(...credentials: Array<VerifiableCredential | string>): this {
    for (const credential of credentials) {
      const jwt = credentialJwt(credential)
      let subject: unknown
      try {
        subject = decodeCredentialToObject(jwt).credentialSubject?.id
      } catch {
        subject = undefined
      }
      if (typeof subject === 'string') this.addFor(subject, jwt)
    }
    return this
  }

  /** Files a JWT under `subject`, whatever it says: what a lying index would do. */
  addFor(subject: string, credential: VerifiableCredential | string): this {
    const list = this.bySubject.get(subject) ?? []
    list.push(credentialJwt(credential))
    this.bySubject.set(subject, list)
    return this
  }

  async endorsementsOf(issuer: string): Promise<EndorsementListing> {
    return { endorsements: [...(this.bySubject.get(issuer) ?? [])] }
  }

  /** Number of endorsements filed. */
  get size(): number {
    let size = 0
    for (const list of this.bySubject.values()) size += list.length
    return size
  }
}
