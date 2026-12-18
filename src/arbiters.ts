/**
 * Arbiters: who settles the disputes of a mandate, and how much a verifier
 * trusts the arbiter of a ruling.
 *
 * The arbiters of a mandate. The principal lists the arbiters it accepts, in
 * its order of preference, in the signed terms of the root of the chain
 * (`terms.arbiters`: DID, name, card URL). An agent publishes the arbiters it
 * accepts in its Agent Card (`acceptedArbiters`, cards.ts). The arbiter of an
 * engagement is the first arbiter of the mandate that the agent accepts
 * ({@link chooseArbiter}); the delegation to the agent names it in its own
 * terms (`terms.arbiter`), and the agent accepts the chain only if the root
 * lists it and the agent accepts it ({@link chainArbiter}, run by
 * `verifyDelegationChain`). With no arbiter in common, an agent may quote,
 * but it cannot be engaged under the mandate.
 *
 * The trust in an arbiter.
 * An arbiter is an identity like any other. It holds a `SkillCredential` for
 * the skill `arbitration`, and lists it at the `CredentialList` service of its
 * DID document (an ERC-1056 attribute), so that any verifier can find it from
 * the arbiter's address in a ruling record (rulings.ts). The verifier's trust
 * in the arbiter, t ∈ [0, 1], is the score that its own Web of Trust gives,
 * for `arbitration`, to the issuer of that credential. t is 0 when no listed
 * credential verifies (signature, dates, status bit, subject, skill) or when
 * the issuer has no path from the verifier's anchors. Nothing the arbiter or
 * the registry says raises it: like the issuers of agents, arbiters are
 * scored from the verifier's own anchors.
 */
import type { VerifiableCredential } from '@veramo/core-types'
import { decodeCredentialToObject } from '@veramo/utils'
import type { Actor } from './actor.js'
import { credentialJwt, jwtHash, SKILL_CREDENTIAL_TYPE } from './credentials.js'
import type { DidServiceSourceOptions } from './endorsements.js'
import { fetchJsonDocument, serviceUrls } from './fetchjson.js'
import type { Delegation } from './delegation.js'
import { didEthrAddress, resolveDidDocument } from './identity.js'
import { type ArbiterTrust, type ArbiterTrustResult, identityAddress } from './rulings.js'
import type { WebOfTrust } from './trust.js'
import { type StatusChecker, verifyCredential } from './verification.js'

/** The skill of arbiters: settling disputes. */
export const ARBITRATION_SKILL = 'arbitration'

// ---------------------------------------------------------------------------
// The arbiters of a mandate
// ---------------------------------------------------------------------------

/** The key of a root's terms that lists the arbiters the principal accepts. */
export const ARBITERS_TERM = 'arbiters'
/** The key of a delegation's terms that names the arbiter of the engagement. */
export const ARBITER_TERM = 'arbiter'

/** An arbiter the principal accepts, as the root of its mandate lists it. */
export interface MandateArbiter {
  did: string
  /** Its name, as the principal read it before signing. */
  name: string
  /** Where the arbiter describes itself, if it does. */
  cardUrl?: string
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isDid = (value: unknown): value is string => typeof value === 'string' && /^did:[a-z0-9]+:\S+$/.test(value)

/** What is wrong with an (untrusted) list of arbiters; empty when it is well formed. */
export function mandateArbitersErrors(value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0) return ['the arbiters must be a non-empty list']
  const errors: string[] = []
  for (const [index, entry] of value.entries()) {
    if (!isObject(entry)) {
      errors.push(`arbiter ${index}: not an object`)
      continue
    }
    const extra = Object.keys(entry).filter((key) => !['did', 'name', 'cardUrl'].includes(key))
    if (extra.length > 0) errors.push(`arbiter ${index}: unknown fields ${extra.join(', ')}`)
    if (!isDid(entry.did)) errors.push(`arbiter ${index}: did must be a DID`)
    if (typeof entry.name !== 'string' || entry.name.trim() === '') errors.push(`arbiter ${index}: name must be a non-empty string`)
    if (entry.cardUrl !== undefined && (typeof entry.cardUrl !== 'string' || !/^https?:\/\/\S+$/.test(entry.cardUrl))) {
      errors.push(`arbiter ${index}: cardUrl must be an http(s) URL`)
    }
  }
  const dids = value.flatMap((entry) => (isObject(entry) && typeof entry.did === 'string' ? [entry.did] : []))
  if (new Set(dids).size !== dids.length) errors.push('an arbiter is listed twice')
  return errors
}

/** The arbiters a root lists in its terms, if the list is well formed. */
export function mandateArbitersOf(terms: Record<string, unknown> | undefined): MandateArbiter[] | undefined {
  const listed = terms?.[ARBITERS_TERM]
  if (mandateArbitersErrors(listed).length > 0) return undefined
  return (listed as MandateArbiter[]).map((a) => ({ did: a.did, name: a.name, ...(a.cardUrl !== undefined ? { cardUrl: a.cardUrl } : {}) }))
}

/**
 * The arbiter of an engagement: the first arbiter of the mandate, in the
 * principal's order, that the agent accepts; `undefined` when they have none
 * in common.
 */
export function chooseArbiter(arbiters: readonly MandateArbiter[], accepted: readonly string[]): MandateArbiter | undefined {
  return arbiters.find((arbiter) => accepted.includes(arbiter.did))
}

/**
 * The arbiter a chain names: the DID in the terms of its last delegation
 * (`terms.arbiter`), provided the root lists it (`terms.arbiters`) and the
 * verifier accepts it. Otherwise, why not.
 */
export function chainArbiter(
  chain: ReadonlyArray<Pick<Delegation, 'terms'>>,
  accepted: readonly string[],
): { ok: true; arbiter: string } | { ok: false; message: string } {
  const named = chain.at(-1)?.terms?.[ARBITER_TERM]
  if (!isDid(named)) return { ok: false, message: 'the last delegation names no arbiter (terms.arbiter)' }
  const listed = mandateArbitersOf(chain[0]?.terms)
  if (!listed) return { ok: false, message: 'the root lists no arbiters (terms.arbiters)' }
  if (!listed.some((arbiter) => arbiter.did === named)) return { ok: false, message: `the root does not list ${named} among its arbiters` }
  if (!accepted.includes(named)) return { ok: false, message: `${named} is not an arbiter this agent accepts` }
  return { ok: true, arbiter: named }
}

// ---------------------------------------------------------------------------
// The trust in an arbiter
// ---------------------------------------------------------------------------

/** Type of the DID document service that points to a holder's list of credentials. */
export const CREDENTIAL_LIST_SERVICE_TYPE = 'CredentialList'

/** The JSON document published at a `CredentialList` service. */
export interface CredentialListDocument {
  holder: string
  credentials: string[]
}

/** Builds the document a holder publishes at its `CredentialList` service. */
export function credentialListDocument(holder: string, credentials: Array<VerifiableCredential | string>): CredentialListDocument {
  return { holder, credentials: credentials.map(credentialJwt) }
}

/** What the `CredentialList` services of a DID document list. Untrusted. */
export interface CredentialListing {
  credentials: string[]
  /** Problems met while reading, e.g. an unreachable list. */
  problems?: string[]
}

/**
 * The credentials listed at the `CredentialList` services of a DID document,
 * resolved through the verifier's own resolver. Each list is fetched with a
 * timeout and a size limit; redirects are refused. Nothing is verified here.
 */
export async function listedCredentials(verifier: Actor, did: string, options: DidServiceSourceOptions = {}): Promise<CredentialListing> {
  let urls: string[]
  try {
    urls = serviceUrls(await resolveDidDocument(verifier, did), CREDENTIAL_LIST_SERVICE_TYPE)
  } catch (e) {
    return { credentials: [], problems: [`DID resolution failed: ${(e as Error).message}`] }
  }
  const credentials: string[] = []
  const problems: string[] = []
  for (const url of urls) {
    try {
      const listed = ((await fetchJsonDocument(url, options)) as Partial<CredentialListDocument> | null)?.credentials
      if (!Array.isArray(listed)) throw new Error('no credentials array')
      credentials.push(...listed.filter((c): c is string => typeof c === 'string'))
    } catch (e) {
      problems.push(`credential list ${url} unavailable: ${(e as Error).message}`)
    }
  }
  return problems.length > 0 ? { credentials, problems } : { credentials }
}

export interface ArbiterTrustOptions extends DidServiceSourceOptions {
  /** The verifier's Web of Trust: its anchors for `arbitration` decide. */
  web: WebOfTrust
  /** Reads the status bits of the credentials; without it, a credential with a status entry does not count. */
  statusChecker?: StatusChecker
  /** At most this many distinct credentials of one arbiter are verified (default 20). */
  maxCredentials?: number
}

/**
 * The verifier's trust in an arbiter, given as a did:ethr or as the address
 * of a ruling record: t = the verifier's Web of Trust score, for
 * `arbitration`, of the issuer of the arbiter's `SkillCredential`. With
 * several valid credentials the best score counts. Nothing is cached: each
 * call reads the list, verifies the credentials and scores their issuers
 * again (the Web of Trust keeps its own cache, see trust.ts).
 */
export function webOfTrustArbiterTrust(verifier: Actor, options: ArbiterTrustOptions): ArbiterTrust {
  return async (arbiter): Promise<ArbiterTrustResult> => {
    const address = identityAddress(arbiter)
    const did = arbiter.startsWith('did:') ? arbiter : `did:ethr:${verifier.ethr.name}:${address}`
    const listing = await listedCredentials(verifier, did, options)
    const reasons = [...(listing.problems ?? [])]
    let best: ArbiterTrustResult | undefined
    for (const jwt of [...new Set(listing.credentials)].slice(0, options.maxCredentials ?? 20)) {
      const hash = jwtHash(jwt)
      const check = await verifyCredential(verifier, jwt, options.statusChecker ? { statusChecker: options.statusChecker } : {})
      if (!check.ok) {
        reasons.push(`credential ${hash}: ${check.reason}`)
        continue
      }
      const vc = decodeCredentialToObject(jwt)
      const subject = vc.credentialSubject as { id?: unknown; skill?: unknown }
      if (![vc.type].flat().includes(SKILL_CREDENTIAL_TYPE) || subject.skill !== ARBITRATION_SKILL) continue
      if (typeof subject.id !== 'string' || didEthrAddress(subject.id) !== address) {
        reasons.push(`credential ${hash}: about another identity`)
        continue
      }
      const issuer = String(check.details?.issuer)
      const { score } = await options.web.scoreIssuer(issuer, ARBITRATION_SKILL)
      if (score === 0) reasons.push(`credential ${hash}: its issuer ${issuer} has no trust path for ${ARBITRATION_SKILL}`)
      else if (!best || score > best.t) best = { arbiter: address, t: score, issuer, credential: hash }
    }
    return best ?? { arbiter: address, t: 0, reason: reasons.length > 0 ? reasons.join('; ') : `no ${ARBITRATION_SKILL} credential listed` }
  }
}
