/**
 * The messages of the SSI extension between a client and a server agent,
 * independent of any agent framework and of the transport:
 *
 *   client → server   challenge: the client's DID and a fresh nonce n
 *   server → client   a presentation of the server's credentials, signed over
 *                     n and addressed to the client's DID, and a nonce m of
 *                     the server's own
 *   client → server   the task request, signed by the client over m
 *   server → client   the answer, with a new nonce for the next request
 *
 * The presentation proves that the server holds its credentials now, since n
 * is fresh. The signature over m proves that the request is fresh and comes
 * from the client's DID. The server accepts m once, from the DID it was
 * issued to, so a replayed request is rejected. Nonces are random, single
 * use, bound to the DID they were issued to, and expire after a minute by
 * default.
 *
 * A request that belongs to a task is a leaf of the task log (tasklog.ts): it
 * names the task, the exchange (`seq`) and the step, and commits to its
 * content with a salted hash. The server's answer then carries its receipt of
 * the request and its signed response, two more leaves; the client signs a
 * receipt of the response and sends it with its next request, or when it
 * closes the conversation (`close`), to which the server answers with the
 * signed root of the conversation (`subtree-root`). Co-signing the task root
 * is the last exchange (`cosign-request`, see cosign.ts).
 *
 * The messages are plain JSON, carried by the transport (in A2A, in the
 * metadata of the messages, under the extension URI).
 */
import type { IIdentifier, W3CVerifiableCredential } from '@veramo/core-types'
import { performance } from 'node:perf_hooks'
import type { Actor } from './actor.js'
import { createPresentation, jwtHash, randomNonce } from './credentials.js'
import type { CheckResult } from './events.js'
import { fromBase64url, signJws, verifyJws } from './jws.js'
import { isMerkleHash, leafHash, type MerkleHash } from './merkle.js'
import { isSalt, type LogClaims, newSalt, readRecord, saltedHash, verifyRecord } from './tasklog.js'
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
  /** The salt of the request's payload hash. */
  salt: string
  /**
   * The delegation chain the request is made under, root first, as compact
   * JWTs; the claims name the last one in `authorization` (delegation.ts).
   */
  delegations?: string[]
  /** The client's receipts of the server's earlier responses in the task. */
  receipts?: string[]
}

/** What the server adds to its answer to a task request. */
export interface TaskResponse {
  type: 'task-response'
  /** DID of the server. */
  did: string
  /** A new nonce of the server, issued to the client, for its next request. */
  nonce: string
  /** For a request of a task: the server's receipt of the request, a leaf. */
  receipt?: string
  /** For a request of a task: the server's signed response, a leaf. */
  response?: string
  /** The salt of the response's payload hash. */
  salt?: string
}

/** The client's last receipts in a conversation: the server answers with the signed root of the conversation. */
export interface ConversationClose {
  type: 'close'
  /** DID of the client. */
  did: string
  taskId: string
  /** The client's receipts of the server's last responses. */
  receipts: string[]
}

/** The server's signed root of a conversation. */
export interface SubtreeRootMessage {
  type: 'subtree-root'
  /** DID of the server. */
  did: string
  /** The server's `subtree-root` leaf. */
  leaf: string
}

/** The client asks a server to co-sign the root of a task tree that holds the server's subtree root. */
export interface CosignRequest {
  type: 'cosign-request'
  taskId: string
  root: MerkleHash
  size: number
  /** The server's `subtree-root` leaf, a leaf of the task tree. */
  leaf: string
  /** The inclusion proof of that leaf. */
  index: number
  path: MerkleHash[]
}

export interface CosignatureMessage {
  type: 'cosignature'
  did: string
  /** The server's signed `cosignature` record of the root. */
  cosignature: string
}

export interface CosignRefusal {
  type: 'cosign-refusal'
  did: string
  reason: string
}

export type SsiMessage =
  | ChallengeRequest
  | ChallengeResponse
  | SignedTaskRequest
  | TaskResponse
  | ConversationClose
  | SubtreeRootMessage
  | CosignRequest
  | CosignatureMessage
  | CosignRefusal

/** The claims of a signed task request: with a task, a `request` leaf of the task log. */
export interface TaskRequestClaims {
  kind: 'request'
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
  /** SHA-256(salt ‖ JCS(content)), base64url. */
  payloadHash: string
  /** The task the request belongs to; with `seq` and `step`, the request is a leaf of the task log. */
  taskId?: string
  /** The exchange of the conversation the request opens, from 1. */
  seq?: number
  /** The step of the task, e.g. `quote` or `booking`. */
  step?: string
  /** base64url SHA-256 of the last delegation of the chain the request is made under. */
  authorization?: string
}

const isString = (value: unknown): value is string => typeof value === 'string' && value.length > 0
const isStrings = (value: unknown): value is string[] => Array.isArray(value) && value.every(isString)
const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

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
      if (!isString(m.request) || !isString(m.salt)) return undefined
      if (m.delegations !== undefined && !isStrings(m.delegations)) return undefined
      if (m.receipts !== undefined && !isStrings(m.receipts)) return undefined
      return {
        type: 'task-request',
        request: m.request,
        salt: m.salt,
        ...(m.delegations !== undefined ? { delegations: [...(m.delegations as string[])] } : {}),
        ...(m.receipts !== undefined ? { receipts: [...(m.receipts as string[])] } : {}),
      }
    }
    case 'task-response': {
      if (!isString(m.did) || !isString(m.nonce)) return undefined
      const leaves = ['receipt', 'response', 'salt'] as const
      if (leaves.some((k) => m[k] !== undefined && !isString(m[k]))) return undefined
      return {
        type: 'task-response',
        did: m.did,
        nonce: m.nonce,
        ...Object.fromEntries(leaves.filter((k) => m[k] !== undefined).map((k) => [k, m[k] as string])),
      }
    }
    case 'close':
      return isString(m.did) && isString(m.taskId) && isStrings(m.receipts)
        ? { type: 'close', did: m.did, taskId: m.taskId, receipts: [...m.receipts] }
        : undefined
    case 'subtree-root':
      return isString(m.did) && isString(m.leaf) ? { type: 'subtree-root', did: m.did, leaf: m.leaf } : undefined
    case 'cosign-request':
      return isString(m.taskId) &&
        isMerkleHash(m.root) &&
        isCount(m.size) &&
        isString(m.leaf) &&
        isCount(m.index) &&
        Array.isArray(m.path) &&
        m.path.every(isMerkleHash)
        ? { type: 'cosign-request', taskId: m.taskId, root: m.root, size: m.size, leaf: m.leaf, index: m.index, path: [...m.path] }
        : undefined
    case 'cosignature':
      return isString(m.did) && isString(m.cosignature) ? { type: 'cosignature', did: m.did, cosignature: m.cosignature } : undefined
    case 'cosign-refusal':
      return isString(m.did) && isString(m.reason) ? { type: 'cosign-refusal', did: m.did, reason: m.reason } : undefined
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
  /** The server's nonce, from its challenge response or its last answer. */
  nonce: string
  /** Identifier of the transport message that carries the request. */
  messageId: string
  /** What the client asks for, e.g. the parts of the A2A message: the payload of the request. */
  content: unknown
  /** Validity of the signed request (default 120 s). */
  ttlSeconds?: number
  /** The task the request belongs to: with `seq` and `step`, the request is a leaf of the task log. */
  taskId?: string
  /** The exchange of the conversation, from 1. Required with a task. */
  seq?: number
  /** The step of the task, e.g. `quote` or `booking`. Required with a task. */
  step?: string
  /** The delegation chain the request is made under, root first: sent along, the last one named in the claims. */
  delegations?: string[]
  /** The client's receipts of the server's earlier responses in the task, sent along. */
  receipts?: string[]
}

/**
 * Signs a task request over the server's nonce with the client's controller
 * key. The content is committed to with a fresh salt, sent along. With a
 * delegation chain, the claims name its last link (`authorization`) and the
 * chain travels with the request.
 */
export async function signTaskRequest(
  actor: Actor,
  identifier: IIdentifier,
  input: TaskRequestInput,
): Promise<SignedTaskRequest> {
  if (input.taskId !== undefined && (!isCount(input.seq) || input.seq < 1 || !isString(input.step))) {
    throw new Error('a request of a task needs its exchange number (seq, from 1) and its step')
  }
  const iat = Math.floor(Date.now() / 1000)
  const salt = newSalt()
  const leaf = input.delegations?.at(-1)
  const claims: TaskRequestClaims = {
    kind: 'request',
    iss: identifier.did,
    aud: input.audience,
    nonce: input.nonce,
    jti: input.messageId,
    iat,
    exp: iat + (input.ttlSeconds ?? 120),
    payloadHash: saltedHash(input.content, salt),
    ...(input.taskId !== undefined ? { taskId: input.taskId, seq: input.seq!, step: input.step! } : {}),
    ...(leaf !== undefined ? { authorization: jwtHash(leaf) } : {}),
  }
  const request = await signJws(actor, identifier, JSON.stringify(claims), { header: { typ: 'JWT' } })
  return {
    type: 'task-request',
    request,
    salt,
    ...(input.delegations ? { delegations: [...input.delegations] } : {}),
    ...(input.receipts && input.receipts.length > 0 ? { receipts: [...input.receipts] } : {}),
  }
}

export interface VerifyTaskRequestOptions {
  /** DID of the server: the request must be addressed to it. */
  audience: string
  /** The server's nonces. */
  nonces: NonceStore
  /** Identifier of the transport message that carried the request. */
  messageId: string
  /** The content the server received, compared with the signed hash. */
  content: unknown
  /** The context the request arrived in (A2A `contextId`): a request of a task must arrive in that task's. */
  contextId?: string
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
 * 2. it is a request, addressed to the server and not expired;
 * 3. it covers the message that carried it (`jti`) and its content (salted hash);
 * 4. a request of a task names its exchange and step, and arrives in the task's context;
 * 5. its nonce was issued by the server to `iss` and was not used before.
 *
 * Reasons: `request verified`, `missing signed request`, `invalid request
 * signature`, `DID resolution failed`, `request audience mismatch`, `expired
 * request`, `request content mismatch`, `request task mismatch`, `unknown
 * nonce`, `nonce already used`, `expired nonce`.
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
  if (claims.kind !== 'request') return fail(REASON.requestMissing, { caller, message: `a ${String(claims.kind)}, not a request` })
  if (claims.aud !== options.audience) return fail(REASON.requestAudience, { caller, aud: claims.aud })
  const now = Math.floor(Date.now() / 1000)
  const skew = options.clockSkewSeconds ?? 30
  if (typeof claims.exp !== 'number' || typeof claims.iat !== 'number' || claims.exp + skew < now || claims.iat > now + skew) {
    return fail(REASON.requestExpired, { caller, iat: claims.iat, exp: claims.exp })
  }
  if (claims.jti !== options.messageId || !isSalt(message.salt) || claims.payloadHash !== saltedHash(options.content, message.salt)) {
    return fail(REASON.requestContent, { caller, jti: claims.jti, messageId: options.messageId })
  }
  if (claims.taskId !== undefined) {
    if (!isString(claims.taskId) || !isCount(claims.seq) || claims.seq < 1 || !isString(claims.step)) {
      return fail(REASON.requestContent, { caller, message: 'a request of a task needs its exchange number and its step' })
    }
    if (options.contextId !== undefined && options.contextId !== claims.taskId) {
      return fail(REASON.requestTask, { caller, taskId: claims.taskId, contextId: options.contextId })
    }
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
    details: {
      caller,
      nonce: claims.nonce,
      kid: signature.header?.kid,
      ...(claims.taskId ? { taskId: claims.taskId, seq: claims.seq, step: claims.step } : {}),
    },
    caller,
    claims,
  }
}

export interface VerifyTaskResponseOptions {
  /** DID of the server. */
  server: string
  /** The signed request the response answers (a `request` leaf). */
  request: string
  /** What the server answered, e.g. the parts of its A2A answer: the payload of the response. */
  content: unknown
}

export interface TaskResponseVerification extends CheckResult {
  /** The claims of the server's response and receipt, when accepted. */
  response?: LogClaims
  receipt?: LogClaims
}

/**
 * Verifies, on the client side, the leaves the server sent with its answer
 * to a request of a task: its signed response (signed by the server, addressed
 * to the client, in the same task, exchange and step, answering this request,
 * committing to the content received) and its receipt of the request.
 * Reasons: `response verified`, `missing signed response`, `invalid signed
 * response`, `response content mismatch`, `invalid receipt`.
 */
export async function verifyTaskResponse(
  verifier: Actor,
  message: unknown,
  options: VerifyTaskResponseOptions,
): Promise<TaskResponseVerification> {
  const start = performance.now()
  const elapsed = () => Math.round((performance.now() - start) * 100) / 100
  const fail = (reason: string, details: Record<string, unknown> = {}): TaskResponseVerification => ({
    ok: false,
    reason,
    durationMs: elapsed(),
    details: { server: options.server, ...details },
  })
  const request = readRecord(options.request)
  if (request?.kind !== 'request') return fail(REASON.requestMissing, { message: 'the request is not a leaf of a task' })
  const answer = parseSsiMessage(message)
  if (answer?.type !== 'task-response' || answer.did !== options.server || !answer.response || !answer.receipt || !answer.salt) {
    return fail(REASON.responseMissing)
  }
  const requestHash = leafHash(options.request)
  const sameExchange = (claims: LogClaims) =>
    claims.aud === request.iss && claims.taskId === request.taskId && claims.seq === request.seq && claims.step === request.step

  const response = await verifyRecord(verifier, answer.response, { kind: 'response', signer: options.server })
  if (!response.ok) return fail(REASON.responseInvalid, { message: response.message ?? response.reason })
  if (!sameExchange(response.claims) || response.claims.inReplyTo !== requestHash) {
    return fail(REASON.responseInvalid, { message: 'the response does not answer this request' })
  }
  if (!isSalt(answer.salt) || response.claims.payloadHash !== saltedHash(options.content, answer.salt)) {
    return fail(REASON.responseContent)
  }
  const receipt = await verifyRecord(verifier, answer.receipt, { kind: 'receipt', signer: options.server })
  if (!receipt.ok || !sameExchange(receipt.claims) || receipt.claims.of !== requestHash) {
    return fail(REASON.receiptInvalid, { message: receipt.ok ? 'the receipt is not of this request' : (receipt.message ?? receipt.reason) })
  }
  return {
    ok: true,
    reason: REASON.responseVerified,
    durationMs: elapsed(),
    details: { server: options.server, taskId: request.taskId, seq: request.seq, step: request.step },
    response: response.claims,
    receipt: receipt.claims,
  }
}
