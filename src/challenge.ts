/**
 * The SSI challenge between a client and a server agent, independent of any
 * agent framework and of the transport:
 *
 *   client → server   challenge: the client's DID and a fresh nonce n
 *   server → client   a presentation of the server's credentials, signed over
 *                     n and addressed to the client's DID, and a nonce m of
 *                     the server's own
 *   client → server   the task request, signed by the client over m
 *
 * The presentation proves that the server holds its credentials now, since n
 * is fresh. The signature over m proves that the request is fresh and comes
 * from the client's DID. The server accepts m once, from the DID it was
 * issued to, so a replayed request is rejected.
 *
 * Every answer to a task request carries a new nonce of the server
 * (`task-response`), so the client can send its next request in the same
 * session without a new challenge. Nonces are random, single use, bound to
 * the DID they were issued to, and expire after a minute by default.
 *
 * The messages are plain JSON, carried by the transport (in A2A, in the
 * metadata of the messages, under the extension URI).
 */
import type { IIdentifier, W3CVerifiableCredential } from '@veramo/core-types'
import { performance } from 'node:perf_hooks'
import type { Actor } from './actor.js'
import { createPresentation, jwtHash, randomNonce } from './credentials.js'
import type { CheckResult } from './events.js'
import { digestJson, fromBase64url, signJws, verifyJws } from './jws.js'
import { REASON, verifyPresentation, type VerifyPresentationOptions } from './verification.js'

export interface ChallengeRequest {
  type: 'challenge'
  /** DID of the client, the audience of the presentation. */
  did: string
  nonce: string
}

export interface ChallengeResponse {
  type: 'challenge-response'
  /** DID of the server. */
  did: string
  /** Compact JWT of the presentation, signed over the client's nonce. */
  presentation: string
  /** The server's nonce, to sign the task request over. */
  nonce: string
}

export interface SignedTaskRequest {
  type: 'task-request'
  /** Compact JWS of {@link TaskRequestClaims}. */
  request: string
  /**
   * The delegation chain the request is made under, root first, as compact
   * JWTs; the claims name the last one in `authorization` (delegation.ts).
   */
  delegations?: string[]
}

/** What the server adds to its answer to a task request. */
export interface TaskResponse {
  type: 'task-response'
  /** DID of the server. */
  did: string
  /** A new nonce of the server, issued to the client, for its next request. */
  nonce: string
}

export type SsiMessage = ChallengeRequest | ChallengeResponse | SignedTaskRequest | TaskResponse

/** The claims of a signed task request. */
export interface TaskRequestClaims {
  /** DID of the client. */
  iss: string
  /** DID of the server. */
  aud: string
  /** The server's nonce. */
  nonce: string
  /** Identifier of the transport message that carries the request. */
  jti: string
  iat: number
  exp: number
  /** base64url SHA-256 of the JCS-canonicalized content of the request. */
  content: string
  /** The task the request belongs to; a delegation bound to a task is valid only in it. */
  taskId?: string
  /** base64url SHA-256 of the last delegation of the chain the request is made under. */
  authorization?: string
}

const isString = (value: unknown): value is string => typeof value === 'string' && value.length > 0

/** Reads an SSI message from untrusted input; `undefined` if it is not one. */
export function parseSsiMessage(value: unknown): SsiMessage | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const m = value as Record<string, unknown>
  switch (m.type) {
    case 'challenge':
      return isString(m.did) && isString(m.nonce) ? { type: 'challenge', did: m.did, nonce: m.nonce } : undefined
    case 'challenge-response':
      return isString(m.did) && isString(m.presentation) && isString(m.nonce)
        ? { type: 'challenge-response', did: m.did, presentation: m.presentation, nonce: m.nonce }
        : undefined
    case 'task-request': {
      if (!isString(m.request)) return undefined
      if (m.delegations === undefined) return { type: 'task-request', request: m.request }
      return Array.isArray(m.delegations) && m.delegations.every(isString)
        ? { type: 'task-request', request: m.request, delegations: [...m.delegations] }
        : undefined
    }
    case 'task-response':
      return isString(m.did) && isString(m.nonce) ? { type: 'task-response', did: m.did, nonce: m.nonce } : undefined
    default:
      return undefined
  }
}

export type NonceCheck = 'ok' | 'unknown' | 'used' | 'expired' | 'peer'

/** Default validity of a nonce: one minute. */
export const DEFAULT_NONCE_TTL_MS = 60_000

export interface NonceStoreOptions {
  /** Validity of an issued nonce (default {@link DEFAULT_NONCE_TTL_MS}). */
  ttlMs?: number
  /** Clock, for tests. */
  now?: () => number
}

/**
 * Nonces issued by a server: each one is bound to the DID it was issued to,
 * expires, and is accepted only once.
 */
export class NonceStore {
  private readonly nonces = new Map<string, { peer: string; expiresAt: number; used: boolean }>()
  private readonly ttlMs: number
  private readonly now: () => number

  constructor(options: NonceStoreOptions = {}) {
    this.ttlMs = options.ttlMs ?? DEFAULT_NONCE_TTL_MS
    this.now = options.now ?? Date.now
  }

  /** A fresh nonce for `peer`. */
  issue(peer: string): string {
    this.prune()
    const nonce = randomNonce()
    this.nonces.set(nonce, { peer, expiresAt: this.now() + this.ttlMs, used: false })
    return nonce
  }

  /** Accepts `nonce` from `peer` once: `ok`, or why it is refused. */
  consume(nonce: string, peer: string): NonceCheck {
    const entry = this.nonces.get(nonce)
    if (!entry) return 'unknown'
    if (entry.used) return 'used'
    if (entry.expiresAt <= this.now()) return 'expired'
    if (entry.peer !== peer) return 'peer'
    entry.used = true
    return 'ok'
  }

  get size(): number {
    return this.nonces.size
  }

  /** Forgets nonces that expired more than one TTL ago (used ones are kept until then, to report replays). */
  private prune(): void {
    const limit = this.now() - this.ttlMs
    for (const [nonce, entry] of this.nonces) if (entry.expiresAt < limit) this.nonces.delete(nonce)
  }
}

/** The client's challenge: its DID and a fresh nonce. */
export function createChallenge(clientDid: string): ChallengeRequest {
  return { type: 'challenge', did: clientDid, nonce: randomNonce() }
}

/**
 * The server's answer: a presentation of `credentials` signed over the
 * client's nonce and addressed to the client's DID, and a nonce issued to the
 * client.
 */
export async function answerChallenge(
  holder: Actor,
  identifier: IIdentifier,
  challenge: ChallengeRequest,
  options: { credentials: W3CVerifiableCredential[]; nonces: NonceStore },
): Promise<ChallengeResponse> {
  const presentation = await createPresentation(holder, {
    holder: identifier.did,
    credentials: options.credentials,
    challenge: challenge.nonce,
    verifier: challenge.did,
  })
  const jwt: unknown = presentation.proof?.jwt
  if (typeof jwt !== 'string') throw new Error('the presentation has no JWT proof')
  return { type: 'challenge-response', did: identifier.did, presentation: jwt, nonce: options.nonces.issue(challenge.did) }
}

export interface VerifyChallengeResponseOptions extends Omit<VerifyPresentationOptions, 'challenge'> {
  /** The challenge the client sent. */
  challenge: ChallengeRequest
  /** DID of the agent being verified: the presentation must be its own. */
  did: string
  /** When the client sent the challenge (ms since the epoch): an older answer than `maxAgeMs` is refused. */
  issuedAt?: number
  /** How long the client's nonce stays valid (default {@link DEFAULT_NONCE_TTL_MS}). */
  maxAgeMs?: number
  /** Clock, for tests. */
  now?: () => number
}

export interface ChallengeVerification extends CheckResult {
  /** The server's nonce, present when the response is accepted. */
  serverNonce?: string
}

/**
 * Verifies the server's answer to `challenge`: the presentation is checked
 * with {@link verifyPresentation} (signature, nonce, audience, credentials,
 * status bits, skill, trusted issuers), and its holder must be `did`. When
 * the time of the challenge is given, a late answer is refused: the client's
 * nonce is short-lived too.
 * Additional reasons: `invalid challenge response`, `holder mismatch`, `expired nonce`.
 */
export async function verifyChallengeResponse(
  verifier: Actor,
  response: unknown,
  options: VerifyChallengeResponseOptions,
): Promise<ChallengeVerification> {
  const start = performance.now()
  const elapsed = () => Math.round((performance.now() - start) * 100) / 100
  const message = parseSsiMessage(response)
  if (message?.type !== 'challenge-response') {
    return { ok: false, reason: REASON.challengeResponse, durationMs: elapsed(), details: { did: options.did } }
  }
  if (message.did !== options.did) {
    return { ok: false, reason: REASON.holder, durationMs: elapsed(), details: { did: options.did, claimed: message.did } }
  }
  const { challenge, did, issuedAt, maxAgeMs, now, ...policy } = options
  if (issuedAt !== undefined) {
    const age = (now ?? Date.now)() - issuedAt
    if (age > (maxAgeMs ?? DEFAULT_NONCE_TTL_MS)) {
      return { ok: false, reason: REASON.nonceExpired, durationMs: elapsed(), details: { did, ageMs: age } }
    }
  }
  const result = await verifyPresentation(verifier, message.presentation, { ...policy, challenge: challenge.nonce })
  if (!result.ok) return { ...result, durationMs: elapsed() }
  if (result.details?.holder !== did) {
    return { ok: false, reason: REASON.holder, durationMs: elapsed(), details: { ...result.details, did } }
  }
  return { ...result, durationMs: elapsed(), serverNonce: message.nonce }
}

export interface TaskRequestInput {
  /** DID of the server. */
  audience: string
  /** The server's nonce, from its challenge response. */
  nonce: string
  /** Identifier of the transport message that carries the request. */
  messageId: string
  /** What the client asks for, e.g. the parts of the A2A message. */
  content: unknown
  /** Validity of the signed request (default 120 s). */
  ttlSeconds?: number
  /** The task the request belongs to. */
  taskId?: string
  /** The delegation chain the request is made under, root first: sent along, the last one named in the claims. */
  delegations?: string[]
}

/**
 * Signs a task request over the server's nonce with the client's controller
 * key. With a delegation chain, the claims name its last link
 * (`authorization`) and the chain travels with the request.
 */
export async function signTaskRequest(
  actor: Actor,
  identifier: IIdentifier,
  input: TaskRequestInput,
): Promise<SignedTaskRequest> {
  const iat = Math.floor(Date.now() / 1000)
  const leaf = input.delegations?.at(-1)
  const claims: TaskRequestClaims = {
    iss: identifier.did,
    aud: input.audience,
    nonce: input.nonce,
    jti: input.messageId,
    iat,
    exp: iat + (input.ttlSeconds ?? 120),
    content: digestJson(input.content),
    ...(input.taskId !== undefined ? { taskId: input.taskId } : {}),
    ...(leaf !== undefined ? { authorization: jwtHash(leaf) } : {}),
  }
  const request = await signJws(actor, identifier, JSON.stringify(claims), { header: { typ: 'JWT' } })
  return { type: 'task-request', request, ...(input.delegations ? { delegations: [...input.delegations] } : {}) }
}

export interface VerifyTaskRequestOptions {
  /** DID of the server: the request must be addressed to it. */
  audience: string
  /** The server's nonces. */
  nonces: NonceStore
  /** Identifier of the transport message that carried the request. */
  messageId: string
  /** The content the server received, compared with the signed digest. */
  content: unknown
  /** Tolerated clock difference, in seconds (default 30). */
  clockSkewSeconds?: number
}

export interface TaskRequestVerification extends CheckResult {
  /** DID of the client, present when the request is accepted. */
  caller?: string
  claims?: TaskRequestClaims
}

function decodeClaims(payload: Buffer | string | undefined): Partial<TaskRequestClaims> | undefined {
  if (payload === undefined) return undefined
  try {
    const value = JSON.parse(typeof payload === 'string' ? fromBase64url(payload).toString('utf8') : payload.toString('utf8'))
    return typeof value === 'object' && value !== null ? (value as Partial<TaskRequestClaims>) : undefined
  } catch {
    return undefined
  }
}

/**
 * Verifies a signed task request on the server side:
 *
 * 1. the JWS verifies with the current key of the DID in `iss` (`authentication`);
 * 2. it is addressed to the server and not expired;
 * 3. it covers the message that carried it (`jti`) and its content (digest);
 * 4. its nonce was issued by the server to `iss` and was not used before.
 *
 * Reasons: `request verified`, `missing signed request`, `invalid request
 * signature`, `DID resolution failed`, `request audience mismatch`, `expired
 * request`, `request content mismatch`, `unknown nonce`, `nonce already used`,
 * `expired nonce`.
 */
export async function verifyTaskRequest(
  verifier: Actor,
  envelope: unknown,
  options: VerifyTaskRequestOptions,
): Promise<TaskRequestVerification> {
  const start = performance.now()
  const elapsed = () => Math.round((performance.now() - start) * 100) / 100
  const fail = (reason: string, details: Record<string, unknown> = {}): TaskRequestVerification => ({
    ok: false,
    reason,
    durationMs: elapsed(),
    details,
  })

  const message = parseSsiMessage(envelope)
  if (message?.type !== 'task-request') return fail(REASON.requestMissing)
  const unverified = decodeClaims(message.request.split('.')[1])
  if (!isString(unverified?.iss)) return fail(REASON.requestSignature, { message: 'no issuer in the request' })

  const signature = await verifyJws(verifier, message.request, { signer: unverified.iss, proofPurpose: 'authentication' })
  if (!signature.ok) {
    return fail(signature.reason === REASON.resolution ? REASON.resolution : REASON.requestSignature, {
      caller: unverified.iss,
      signature: signature.reason,
      ...signature.details,
    })
  }
  const claims = decodeClaims(signature.payload) as TaskRequestClaims
  const caller = claims.iss
  if (claims.aud !== options.audience) return fail(REASON.requestAudience, { caller, aud: claims.aud })
  const now = Math.floor(Date.now() / 1000)
  const skew = options.clockSkewSeconds ?? 30
  if (typeof claims.exp !== 'number' || typeof claims.iat !== 'number' || claims.exp + skew < now || claims.iat > now + skew) {
    return fail(REASON.requestExpired, { caller, iat: claims.iat, exp: claims.exp })
  }
  if (claims.jti !== options.messageId || claims.content !== digestJson(options.content)) {
    return fail(REASON.requestContent, { caller, jti: claims.jti, messageId: options.messageId })
  }
  const nonce = isString(claims.nonce) ? options.nonces.consume(claims.nonce, caller) : 'unknown'
  if (nonce !== 'ok') {
    const reason = nonce === 'used' ? REASON.nonceReplayed : nonce === 'expired' ? REASON.nonceExpired : REASON.nonceUnknown
    return fail(reason, { caller, nonce: claims.nonce, ...(nonce === 'peer' ? { message: 'nonce issued to another DID' } : {}) })
  }
  return {
    ok: true,
    reason: REASON.requestVerified,
    durationMs: elapsed(),
    details: { caller, nonce: claims.nonce, kid: signature.header?.kid },
    caller,
    claims,
  }
}
