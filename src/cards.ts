/**
 * A2A Agent Cards bound to DIDs.
 *
 * An agent declares the SSI trust extension in its Agent Card, with its DID in
 * the extension params, and signs the card with a key of that DID: a detached
 * JWS over the JCS-canonicalized card without its `signatures` field, as in
 * the A2A specification, with the DID URL of the key as `kid`. Its DID
 * document lists the card URL as an `AgentCard` service. A client that starts
 * from the DID checks both directions of this binding and the signature with
 * the DID's current key, resolved on-chain.
 *
 * Cards are plain JSON here: this module does not depend on an A2A SDK. Any
 * field it does not know is signed and returned as it is.
 */
import type { DIDDocument, IIdentifier } from '@veramo/core-types'
import { performance } from 'node:perf_hooks'
import type { Actor } from './actor.js'
import { type ActionSchemas, validateActionSchemas } from './constraints.js'
import type { CheckResult } from './events.js'
import { resolveDidDocument } from './identity.js'
import { canonicalJson, fromBase64url, signJws, verifyJws } from './jws.js'
import { REASON } from './verification.js'

/**
 * URI of the SSI trust extension, versioned: a new major version gets a new
 * URI ending in `/v2`. It identifies the extension in Agent Cards
 * (`capabilities.extensions[].uri`), in the extension activation header and
 * as the metadata key of its messages. It should point to the published
 * specification, `spec/ssi-trust/v1/SPEC.md`: set the final URL here.
 */
export const EXTENSION_URI = 'https://example.org/a2a/ext/ssi-trust/v1'
/** @deprecated The former name of {@link EXTENSION_URI}. */
export const SSI_EXTENSION_URI = EXTENSION_URI
/** Type of the DID document service that points to the Agent Card. */
export const AGENT_CARD_SERVICE_TYPE = 'AgentCard'
/** Where A2A agents serve their card, relative to their base URL. */
export const AGENT_CARD_PATH = '.well-known/agent-card.json'
/** Proof format of the credentials the agents present. */
export const JWT_CREDENTIAL_FORMAT = 'application/vc+jwt'

export interface AgentExtensionLike {
  uri: string
  description?: string
  required?: boolean
  params?: Record<string, unknown>
}

export interface AgentCardSignatureLike {
  /** Base64url-encoded protected header. */
  protected: string
  /** Base64url-encoded signature. */
  signature: string
  header?: Record<string, unknown>
}

/** The fields of an A2A Agent Card this module reads or writes. */
export interface AgentCardLike {
  name?: string
  url?: string
  skills?: Array<{ id: string; [key: string]: unknown }>
  capabilities?: { extensions?: AgentExtensionLike[]; [key: string]: unknown }
  signatures?: AgentCardSignatureLike[]
  [key: string]: unknown
}

/** What an agent requires from the agents that call it. */
export interface CallerRequirements {
  /** Every request is a JWS signed by the caller's DID over a nonce of the agent. */
  signedRequests: boolean
  /** Actions the agent executes only under a delegation chain rooted at a principal. */
  delegatedActions: string[]
  /** Accepted formats of the delegation credentials. */
  delegationFormats: string[]
  /** Longest accepted delegation chain, root included. */
  maxDelegationDepth: number
}

/** The params of the SSI extension in an Agent Card. */
export interface SsiExtensionParams {
  did: string
  credentialFormats: string[]
  /** Skills for which the agent presents credentials. */
  attestedSkills: string[]
  callerRequirements?: CallerRequirements
  /** The schema of each action the agent executes: the constraints a delegation may set, and how they narrow. */
  actions?: ActionSchemas
  /**
   * DIDs of the arbiters the agent accepts for disputes about its delegated
   * actions. A chain for one of them must name one of these in the terms of
   * its last delegation, among the arbiters its root lists (arbiters.ts).
   */
  acceptedArbiters?: string[]
}

export const SSI_EXTENSION_DESCRIPTION = 'DID binding, VP exchange and delegation chains'

export function agentCardUrl(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/${AGENT_CARD_PATH}`
}

/** The extension entry to put in `capabilities.extensions`. */
export function ssiExtension(params: SsiExtensionParams, options: { required?: boolean } = {}): AgentExtensionLike {
  return {
    uri: EXTENSION_URI,
    description: SSI_EXTENSION_DESCRIPTION,
    required: options.required ?? true,
    params: { ...params },
  }
}

/**
 * A copy of the card that declares the SSI extension, replacing any previous
 * declaration. `card` is any Agent Card object, e.g. an `AgentCard` of the A2A SDK.
 */
export function withSsiExtension<T extends object>(card: T, params: SsiExtensionParams, options: { required?: boolean } = {}): T {
  const capabilities = (card as AgentCardLike).capabilities
  const extensions = (capabilities?.extensions ?? []).filter((e) => e.uri !== EXTENSION_URI)
  return {
    ...card,
    capabilities: { ...capabilities, extensions: [...extensions, ssiExtension(params, options)] },
  } as T
}

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((v) => typeof v === 'string')

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const CALLER_REQUIREMENT_KEYS = ['signedRequests', 'delegatedActions', 'delegationFormats', 'maxDelegationDepth']
const EXTENSION_PARAM_KEYS = ['did', 'credentialFormats', 'attestedSkills', 'callerRequirements', 'actions', 'acceptedArbiters']

/**
 * What is wrong with (untrusted) extension params; empty when they are well
 * formed. `callerRequirements`, `actions` and `acceptedArbiters` are
 * optional, but when present they must follow the extension's schema
 * exactly, and every delegated action must have a schema.
 */
export function extensionParamErrors(params: unknown): string[] {
  if (!isObject(params)) return ['params must be an object']
  const errors = Object.keys(params)
    .filter((key) => !EXTENSION_PARAM_KEYS.includes(key))
    .map((key) => `unknown param "${key}"`)
  if (typeof params.did !== 'string' || !params.did.startsWith('did:')) errors.push('did must be a DID')
  if (!isStringArray(params.credentialFormats)) errors.push('credentialFormats must be an array of strings')
  if (!isStringArray(params.attestedSkills)) errors.push('attestedSkills must be an array of strings')
  const arbiters = params.acceptedArbiters
  if (arbiters !== undefined && (!isStringArray(arbiters) || !arbiters.every((did) => did.startsWith('did:')) || new Set(arbiters).size !== arbiters.length)) {
    errors.push('acceptedArbiters must be an array of distinct DIDs')
  }
  let actions: ActionSchemas | undefined
  if (params.actions !== undefined) {
    const validation = validateActionSchemas(params.actions)
    if (validation.ok) actions = validation.schemas
    else errors.push(...validation.errors.map((e) => `actions: ${e}`))
  }
  const requirements = params.callerRequirements
  if (requirements !== undefined) {
    if (!isObject(requirements)) {
      errors.push('callerRequirements must be an object')
    } else {
      for (const key of Object.keys(requirements)) {
        if (!CALLER_REQUIREMENT_KEYS.includes(key)) errors.push(`callerRequirements: unknown key "${key}"`)
      }
      if (typeof requirements.signedRequests !== 'boolean') errors.push('callerRequirements.signedRequests must be a boolean')
      if (!isStringArray(requirements.delegationFormats)) errors.push('callerRequirements.delegationFormats must be an array of strings')
      const depth = requirements.maxDelegationDepth
      if (typeof depth !== 'number' || !Number.isInteger(depth) || depth < 1) {
        errors.push('callerRequirements.maxDelegationDepth must be a positive integer')
      }
      if (!isStringArray(requirements.delegatedActions)) {
        errors.push('callerRequirements.delegatedActions must be an array of strings')
      } else {
        for (const action of requirements.delegatedActions) {
          if (!actions || !(action in actions)) errors.push(`callerRequirements: delegated action "${action}" has no schema in actions`)
        }
      }
    }
  }
  return errors
}

/**
 * The SSI extension declared by an (untrusted) card, if it names a DID.
 * Missing skill and format lists read as empty; `callerRequirements`,
 * `actions` and `acceptedArbiters` are returned only if the params are well
 * formed (see
 * {@link extensionParamErrors}, which `verifyAgentCard` applies).
 */
export function ssiExtensionOf(card: unknown): (AgentExtensionLike & { params: SsiExtensionParams }) | undefined {
  if (typeof card !== 'object' || card === null) return undefined
  const extensions = (card as AgentCardLike).capabilities?.extensions
  if (!Array.isArray(extensions)) return undefined
  const extension = extensions.find((e) => typeof e === 'object' && e !== null && e.uri === EXTENSION_URI)
  const params = extension?.params as Partial<SsiExtensionParams> | undefined
  if (!extension || typeof params?.did !== 'string') return undefined
  const wellFormed = extensionParamErrors(params).length === 0
  return {
    ...extension,
    params: {
      did: params.did,
      credentialFormats: isStringArray(params.credentialFormats) ? params.credentialFormats : [],
      attestedSkills: isStringArray(params.attestedSkills) ? params.attestedSkills : [],
      ...(wellFormed && params.callerRequirements ? { callerRequirements: params.callerRequirements } : {}),
      ...(wellFormed && params.actions ? { actions: params.actions } : {}),
      ...(wellFormed && params.acceptedArbiters ? { acceptedArbiters: [...params.acceptedArbiters] } : {}),
    },
  }
}

/** Skill ids listed in an (untrusted) card. */
export function skillIdsOf(card: unknown): string[] {
  const skills = typeof card === 'object' && card !== null ? (card as AgentCardLike).skills : undefined
  if (!Array.isArray(skills)) return []
  return skills.flatMap((s) => (typeof s === 'object' && s !== null && typeof s.id === 'string' ? [s.id] : []))
}

/** The bytes a card signature covers: the JCS serialization of the card without `signatures`. */
export function agentCardSigningPayload(card: object): string {
  const { signatures: _signatures, ...unsigned } = card as AgentCardLike
  return canonicalJson(unsigned)
}

/**
 * Signs the card with the identifier's controller key and returns a copy with
 * the signature in `signatures`. Previous signatures are dropped: they would
 * cover different content.
 */
export async function signAgentCard<T extends object>(actor: Actor, identifier: IIdentifier, card: T): Promise<T> {
  const { signatures: _previous, ...unsigned } = card as AgentCardLike
  const jws = await signJws(actor, identifier, agentCardSigningPayload(unsigned), { detached: true })
  const [encodedHeader, , signature] = jws.split('.') as [string, string, string]
  return { ...unsigned, signatures: [{ protected: encodedHeader, signature }] } as T
}

export interface FetchAgentCardOptions {
  timeoutMs?: number
  fetch?: typeof fetch
}

/**
 * Fetches a card as untrusted JSON. Redirects are refused: the card must be
 * served at the URL listed in the DID document.
 */
export async function fetchAgentCard(url: string, options: FetchAgentCardOptions = {}): Promise<unknown> {
  const fetchImpl = options.fetch ?? fetch
  const response = await fetchImpl(url, {
    redirect: 'error',
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(options.timeoutMs ?? 5000),
  })
  if (!response.ok) throw new Error(`HTTP ${response.status} from ${url}`)
  return (await response.json()) as unknown
}

/** The `AgentCard` service endpoints of a DID document. */
export function agentCardServices(document: DIDDocument): string[] {
  return (document.service ?? []).flatMap((service) =>
    service.type === AGENT_CARD_SERVICE_TYPE && typeof service.serviceEndpoint === 'string' ? [service.serviceEndpoint] : [],
  )
}

export interface VerifyAgentCardOptions {
  /** The DID the card must be bound to, e.g. the one found in a discovery index. */
  did: string
  /** The URL the card was fetched from. */
  cardUrl: string
  /** The DID document of `did`, if already resolved; resolved on-chain otherwise. */
  document?: DIDDocument
  /** A skill the card must list and attest. */
  skill?: string
}

/**
 * Verifies an (untrusted) Agent Card fetched from `cardUrl` for `did`:
 *
 * 1. the card declares the SSI extension and names `did` in its params;
 * 2. one of its signatures verifies with a key that `did` currently lists in
 *    its DID document (`assertionMethod`), over the JCS-canonicalized card;
 * 3. the extension params are well formed, including the caller
 *    requirements and the action schemas ({@link extensionParamErrors});
 * 4. the DID document lists `cardUrl` as an `AgentCard` service;
 * 5. when `skill` is given, the card lists it among its skills and its
 *    attested skills.
 *
 * Reasons: `Agent Card verified`, `Agent Card not bound to DID`, `DID resolution
 * failed`, `unsigned Agent Card`, `invalid Agent Card signature`, `Agent Card
 * key not in DID document`, `invalid extension params`, `skill not in Agent Card`.
 */
export async function verifyAgentCard(verifier: Actor, card: unknown, options: VerifyAgentCardOptions): Promise<CheckResult> {
  const start = performance.now()
  const elapsed = () => Math.round((performance.now() - start) * 100) / 100
  const { did, cardUrl } = options
  const fail = (reason: string, details: Record<string, unknown> = {}): CheckResult => ({
    ok: false,
    reason,
    durationMs: elapsed(),
    details: { did, cardUrl, ...details },
  })

  if (typeof card !== 'object' || card === null || Array.isArray(card)) {
    return fail(REASON.cardBinding, { message: 'the card is not a JSON object' })
  }
  const extension = ssiExtensionOf(card)
  if (!extension) return fail(REASON.cardBinding, { message: 'the card does not declare the SSI extension' })
  if (extension.params.did !== did) return fail(REASON.cardBinding, { cardDid: extension.params.did })

  let document = options.document
  if (!document || document.id !== did) {
    try {
      document = await resolveDidDocument(verifier, did)
    } catch (e) {
      return fail(REASON.resolution, { message: (e as Error).message })
    }
  }

  const signatures = (card as AgentCardLike).signatures
  if (!Array.isArray(signatures) || signatures.length === 0) return fail(REASON.cardUnsigned)
  const payload = agentCardSigningPayload(card as AgentCardLike)
  const failures: Array<{ reason: string; details?: Record<string, unknown> }> = []
  let kid: string | undefined
  for (const entry of signatures) {
    if (typeof entry?.protected !== 'string' || typeof entry?.signature !== 'string') {
      failures.push({ reason: REASON.signatureMalformed })
      continue
    }
    const result = await verifyJws(verifier, `${entry.protected}..${entry.signature}`, { payload, signer: did, document })
    if (result.ok) {
      kid = result.header?.kid
      break
    }
    failures.push({ reason: result.reason, ...(result.details ? { details: result.details } : {}) })
  }
  if (!kid) {
    const reason = failures.some((f) => f.reason === REASON.keyNotInDocument) ? REASON.cardKey : REASON.cardSignature
    return fail(reason, { signatures: failures })
  }

  const rawParams = (card as AgentCardLike).capabilities?.extensions?.find((e) => e?.uri === EXTENSION_URI)?.params
  const paramErrors = extensionParamErrors(rawParams)
  if (paramErrors.length > 0) return fail(REASON.cardParams, { kid, errors: paramErrors })

  const services = agentCardServices(document)
  if (!services.includes(cardUrl)) return fail(REASON.cardBinding, { kid, services })

  if (options.skill !== undefined) {
    const listed = skillIdsOf(card).includes(options.skill)
    const attested = extension.params.attestedSkills.includes(options.skill)
    if (!listed || !attested) return fail(REASON.cardSkill, { kid, skill: options.skill, listed, attested })
  }
  return { ok: true, reason: REASON.cardVerified, durationMs: elapsed(), details: { did, cardUrl, kid } }
}

export interface ResolvedAgentCard extends CheckResult {
  /** The card, present when it was fetched (even if it did not verify). */
  card?: AgentCardLike
  cardUrl?: string
  document?: DIDDocument
}

/**
 * Starts from a DID only: resolves it on-chain, fetches the card listed in its
 * DID document and verifies it with {@link verifyAgentCard}.
 * Additional reasons: `service endpoint missing`, `Agent Card unavailable`.
 */
export async function resolveAndVerifyAgentCard(
  verifier: Actor,
  did: string,
  options: { skill?: string } & FetchAgentCardOptions = {},
): Promise<ResolvedAgentCard> {
  const start = performance.now()
  const elapsed = () => Math.round((performance.now() - start) * 100) / 100
  let document: DIDDocument
  try {
    document = await resolveDidDocument(verifier, did)
  } catch (e) {
    return { ok: false, reason: REASON.resolution, durationMs: elapsed(), details: { did, message: (e as Error).message } }
  }
  const cardUrl = agentCardServices(document)[0]
  if (!cardUrl) {
    return { ok: false, reason: REASON.serviceMissing, durationMs: elapsed(), details: { did }, document }
  }
  let card: unknown
  try {
    card = await fetchAgentCard(cardUrl, options)
  } catch (e) {
    return {
      ok: false,
      reason: REASON.cardUnavailable,
      durationMs: elapsed(),
      details: { did, cardUrl, message: (e as Error).message },
      cardUrl,
      document,
    }
  }
  const result = await verifyAgentCard(verifier, card, {
    did,
    cardUrl,
    document,
    ...(options.skill !== undefined ? { skill: options.skill } : {}),
  })
  return {
    ...result,
    durationMs: elapsed(),
    ...(typeof card === 'object' && card !== null ? { card: card as AgentCardLike } : {}),
    cardUrl,
    document,
  }
}

/** Decodes the protected header of a card signature, for display. */
export function cardSignatureHeader(signature: AgentCardSignatureLike): Record<string, unknown> | undefined {
  try {
    return JSON.parse(fromBase64url(signature.protected).toString('utf8')) as Record<string, unknown>
  } catch {
    return undefined
  }
}
