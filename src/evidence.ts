/**
 * The audit of a task: evidence of what an agent answered, that anyone can
 * verify.
 *
 * An evidence bundle holds one answer of an agent, e.g. the confirmation of a
 * booking, and what it answered:
 *
 * 1. the answer: a signed leaf of a conversation, with the payload and the
 *    salt its `payloadHash` commits to;
 * 2. the agent's DID document as it was at the block of the task's anchor,
 *    which shows that the key was valid when the root was anchored;
 * 3. the nested inclusion proof from that leaf, through the root of the
 *    conversation that the agent signed, to the anchored task root;
 * 4. the agent's co-signature of that root;
 * 5. the request it answers, with its payload and its salt;
 * 6. for a delegated action, the delegations the request was made under, from
 *    the root to the last one; the root that this root narrows, if it names
 *    one (`terms.narrows`, e.g. in the approval of a booking); and the
 *    agent's signed Agent Card, which publishes the rule that narrows each
 *    constraint.
 *
 * Only the answer comes with an inclusion proof. The rest is bound to it by
 * hash: the answer names its request (`inReplyTo`), the request its
 * delegation (`authorization`), each delegation the one before it (`parent`)
 * and a root the root it narrows. The card is bound to the agent by its
 * signature; it carries no date, so it shows rules the agent published, not
 * when.
 *
 * {@link verifyEvidence} trusts none of it: it reads the root from the chain,
 * in the anchor of the coordinator that the bundle names (TaskAnchor.sol keys
 * anchors by identity), resolves the DID of every signer at the block of the
 * anchor, and checks every signature with those documents. It reports what it
 * verified and what failed. It does not judge who is right, and it publishes
 * nothing.
 *
 * It does not check whether a delegation was revoked when the request was
 * made: a status bit tells its state now. The `StatusChanged` events of the
 * StatusList contract tell when a bit was set.
 *
 * This module uses the log, the chain, the DIDs and the delegations; none of
 * them uses it.
 */
import type { DIDDocument } from '@veramo/core-types'
import { performance } from 'node:perf_hooks'
import type { Actor } from './actor.js'
import { isBytes32, readTaskAnchor, type TaskAnchorLocation, type TaskAnchorRecord } from './anchor.js'
import { type AgentCardLike, agentCardServices, ssiExtensionOf, verifyAgentCard } from './cards.js'
import type { ActionSchemas } from './constraints.js'
import { verifyCosignature } from './cosign.js'
import { jwtHash } from './credentials.js'
import { actionRequestOf, type Delegation, delegationNarrowingErrors, parseDelegation, verifyDelegationChain, verifyMandate } from './delegation.js'
import type { CheckResult } from './events.js'
import { didEthrAddress, resolveDidDocumentAt } from './identity.js'
import { canonicalJson } from './jws.js'
import { leafHash, type MerkleHash, verifyInclusion } from './merkle.js'
import {
  isSalt,
  type LogClaims,
  type LogEntry,
  type NestedInclusionProof,
  proveNested,
  readRecord,
  saltedHash,
  type TaskLog,
  taskTree,
  verifyRecord,
} from './tasklog.js'
import { REASON } from './verification.js'

/** A signed message of the log, with the payload and the salt its hash commits to. */
export interface RevealedMessage {
  record: string
  payload: unknown
  salt: string
}

/** One answer of an agent, proven in the anchored root, with what it answered. */
export interface EvidenceBundle {
  type: 'evidence'
  taskId: string
  /** DID of the coordinator, whose anchor holds the task root and whose request the agent answered. */
  anchoredBy: string
  /** The answer: a `response` leaf of a conversation, signed by the agent. */
  leaf: string
  /** The payload the leaf commits to, and the salt. */
  payload: unknown
  salt: string
  /** The agent's DID document at the block of the anchor. */
  signerDocument: DIDDocument
  /** From the leaf, through the conversation's subtree root, to the task root. */
  proof: NestedInclusionProof
  /** The agent's co-signature of the task root. */
  cosignature: string
  /** The request the leaf answers, signed by the coordinator. */
  request: RevealedMessage
  /** For a delegated action: the delegations the request was made under, root first, as compact JWTs. */
  delegations?: string[]
  /** The root that the first of them narrows, when its terms name one (`narrows`), as a compact JWT. */
  mandate?: string
  /** For a delegated action: the agent's signed Agent Card, which publishes the schema of the action. */
  card?: AgentCardLike
}

const EVIDENCE_KEYS = [
  'type',
  'taskId',
  'anchoredBy',
  'leaf',
  'payload',
  'salt',
  'signerDocument',
  'proof',
  'cosignature',
  'request',
  'delegations',
  'mandate',
  'card',
]

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

// ---------------------------------------------------------------------------
// Building a bundle
// ---------------------------------------------------------------------------

export interface BuildEvidenceOptions {
  taskId: string
  /** DID of the coordinator: the owner of the task tree, who anchored it. */
  coordinator: string
  /** DID of the agent: the other party of the conversation the leaf belongs to. */
  server: string
  /** Leaf hash of the agent's answer; the log must know its payload. */
  leaf: MerkleHash
  anchor: TaskAnchorLocation
}

/**
 * Builds the bundle of one answer from the coordinator's task log and the
 * chain. The delegations are found by their hash among the coordinator's own
 * entries, in whatever field of the payload holds the JWT; the entry that
 * holds the last delegation must also hold the agent's signed card, as `card`.
 */
export async function buildEvidence(actor: Actor, log: TaskLog, options: BuildEvidenceOptions): Promise<EvidenceBundle> {
  const { taskId, coordinator, server } = options
  const revealed = (hash: MerkleHash, what: string): LogEntry & { salt: string } => {
    const entry = log.get(taskId, hash)
    if (!entry) throw new Error(`no ${what} ${hash} in the log of task ${taskId}`)
    if (entry.salt === undefined) throw new Error(`the log does not know the payload of the ${what} ${hash}`)
    return entry as LogEntry & { salt: string }
  }
  const answer = revealed(options.leaf, 'leaf')
  if (answer.claims.kind !== 'response' || answer.claims.iss !== server) throw new Error(`leaf ${options.leaf} is not an answer of ${server}`)
  const request = revealed(answer.claims.inReplyTo!, 'request')

  const anchor = await readTaskAnchor(actor.provider, options.anchor, { identity: coordinator, taskId })
  if (!anchor) throw new Error(`task ${taskId} was not anchored by ${coordinator}`)
  if (taskTree(log, taskId, coordinator).root !== anchor.root) throw new Error('the log does not give the anchored root')
  const cosignature = log
    .entries(taskId)
    .filter((e) => e.claims.kind === 'anchor-record' && e.claims.root === anchor.root)
    .flatMap((e) => (e.claims.cosignatures as string[] | undefined) ?? [])
    .find((jws) => readRecord(jws)?.iss === server)
  if (!cosignature) throw new Error(`${server} did not co-sign the anchored root`)

  const authorization = request.claims.authorization
  return {
    type: 'evidence',
    taskId,
    anchoredBy: coordinator,
    leaf: answer.record,
    payload: answer.payload,
    salt: answer.salt,
    signerDocument: await resolveDidDocumentAt(actor, server, anchor.blockNumber),
    proof: proveNested(log, taskId, coordinator, server, options.leaf),
    cosignature,
    request: { record: request.record, payload: request.payload, salt: request.salt },
    ...(typeof authorization === 'string' ? delegationsOf(log, taskId, coordinator, authorization) : {}),
  }
}

/** The chain that ends with the delegation `hash`, the root it narrows and the agent's card, from the coordinator's entries. */
function delegationsOf(log: TaskLog, taskId: string, coordinator: string, hash: string): Pick<EvidenceBundle, 'delegations' | 'mandate' | 'card'> {
  const payloads = log
    .entries(taskId)
    .filter((e) => e.claims.kind === 'entry' && e.claims.iss === coordinator)
    .flatMap((e) => (isObject(e.payload) ? [e.payload] : []))
  const find = (wanted: string): { delegation: Delegation; payload: Record<string, unknown> } => {
    for (const payload of payloads) {
      const jwt = Object.values(payload).find((value): value is string => typeof value === 'string' && jwtHash(value) === wanted)
      const parsed = jwt !== undefined ? parseDelegation(jwt) : undefined
      if (parsed?.ok) return { delegation: parsed.delegation, payload }
    }
    throw new Error(`no delegation ${wanted} in the log of task ${taskId}`)
  }
  const last = find(hash)
  if (!isObject(last.payload.card)) throw new Error(`no Agent Card next to the delegation ${hash} in the log of task ${taskId}`)
  const chain = [last.delegation]
  while (chain[0]!.parent !== undefined) chain.unshift(find(chain[0]!.parent).delegation)
  const narrows = chain[0]!.terms?.narrows
  return {
    delegations: chain.map((link) => link.jwt),
    ...(typeof narrows === 'string' ? { mandate: find(narrows).delegation.jwt } : {}),
    card: last.payload.card as AgentCardLike,
  }
}

// ---------------------------------------------------------------------------
// Verifying a bundle
// ---------------------------------------------------------------------------

/** One check of the verification, for the auditor's report. */
export interface EvidenceCheck {
  check: string
  ok: boolean
  /** Why it failed, one of the stable reasons; absent when it passed. */
  reason?: string
  /** What was verified, or what is wrong. */
  detail: string
}

export interface EvidenceVerification extends CheckResult {
  /** Every check made, in order. */
  checks: EvidenceCheck[]
  /** The claims of the answer, and what it said, when the evidence verifies. */
  claims?: LogClaims
  payload?: unknown
  /** The anchor read from the chain. */
  anchor?: TaskAnchorRecord
  /** What the bundle reveals: the payloads of two messages; the rest of the task only as hashes. */
  revealed?: { payloads: number; hashes: number; conversationLeaves: number; taskLeaves: number }
}

/** Thrown by a check that fails, with a stable reason. */
class CheckFailure extends Error {
  constructor(
    readonly reason: string,
    detail: string,
  ) {
    super(detail)
  }
}

const invalid = (detail: string) => new CheckFailure(REASON.evidenceInvalid, detail)

/** The failure of a check made by another module, with what it says is wrong. */
function failureOf(result: { reason: string; message?: string; details?: Record<string, unknown> }): CheckFailure {
  const { link, errors, message = result.message } = (result.details ?? {}) as { link?: number | string; errors?: string[]; message?: string }
  const wrong = errors?.join('; ') || message || result.reason
  return new CheckFailure(result.reason, link === undefined ? wrong : `${typeof link === 'number' ? `delegation ${link}` : `the ${link}`}: ${wrong}`)
}

const isProof = (value: unknown): boolean => isObject(value) && Array.isArray(value.path)

/** What is wrong with the shape of an (untrusted) bundle, if anything. */
function shapeError(bundle: unknown): string | undefined {
  if (!isObject(bundle) || bundle.type !== 'evidence') return 'not an evidence bundle'
  const extra = Object.keys(bundle).filter((k) => !EVIDENCE_KEYS.includes(k))
  if (extra.length > 0) return `unexpected fields: ${extra.join(', ')}`
  const { taskId, anchoredBy, leaf, salt, signerDocument, proof, cosignature, request, delegations = [], mandate, card } = bundle
  if (!isBytes32(taskId)) return 'taskId is not a task id'
  if (typeof anchoredBy !== 'string' || didEthrAddress(anchoredBy) === undefined) return 'anchoredBy is not a did:ethr'
  if (typeof leaf !== 'string' || readRecord(leaf)?.kind !== 'response') return 'the leaf is not a signed answer'
  if (!isSalt(salt)) return 'the leaf has no salt'
  if (!isObject(signerDocument)) return 'no DID document of the signer'
  if (!isObject(proof) || !isProof(proof.inner) || !isProof(proof.outer) || typeof proof.subtreeRoot !== 'string') return 'no nested inclusion proof'
  if (typeof cosignature !== 'string') return 'no co-signature'
  if (!isObject(request) || typeof request.record !== 'string' || readRecord(request.record)?.kind !== 'request') return 'no signed request'
  if (!isSalt(request.salt)) return 'the request has no salt'
  if (!Array.isArray(delegations) || !delegations.every((jwt) => typeof jwt === 'string')) return 'the delegations are not a list of JWTs'
  if (mandate !== undefined && typeof mandate !== 'string') return 'the mandate is not a JWT'
  if (card !== undefined && !isObject(card)) return 'the card is not a JSON object'
  return undefined
}

/** What the checks of one bundle share. */
interface Audit {
  verifier: Actor
  bundle: EvidenceBundle
  /** The claims of the answer and of the request, as they stand in the bundle. */
  answer: LogClaims
  request: LogClaims
  /** A DID document at the block of the anchor. */
  documentOf: (did: string) => Promise<DIDDocument>
  /** Runs one check, which returns what it verified or throws what is wrong, and adds it to the report. */
  check: (name: string, verify: () => string | Promise<string>) => Promise<void>
}

/**
 * Verifies an evidence bundle against the chain. First its shape and the
 * anchor of the coordinator: without them nothing else can be checked, and
 * the verification stops. Then each of these, whatever the others say:
 *
 * - `signer document`: the document in the bundle is the agent's at the block
 *   of the anchor, as the verifier resolves it;
 * - `signed message` and `payload`: the agent signed the answer, for the
 *   coordinator in this task, and it says what the payload says;
 * - `subtree root`: the agent signed the root of the conversation;
 * - `inclusion proof`: from the answer to that root, and from it to the
 *   anchored root;
 * - `co-signature`: the agent co-signed the anchored root;
 * - `request`: the one the answer names, signed by the coordinator for the
 *   agent, with its payload;
 * - for a delegated action, `agent card`: signed by the agent; `delegation
 *   chain`: that of the request, from its root, valid when the request was
 *   signed, each link narrowing the one before it and the request the last,
 *   under the rules of the card; and `approval`: when the root names a root it
 *   narrows, that it does.
 *
 * Every signature is checked with the signer's document at the block of the
 * anchor. `reason` is `evidence verified`, or that of the first failed check.
 *
 * It rejects when the anchor cannot be read, which says nothing about the
 * evidence. A DID that does not resolve fails the checks that need its
 * document, with the reason `DID resolution failed`.
 */
export async function verifyEvidence(verifier: Actor, bundle: unknown, options: { anchor: TaskAnchorLocation }): Promise<EvidenceVerification> {
  const start = performance.now()
  const checks: EvidenceCheck[] = []
  const check: Audit['check'] = async (name, verify) => {
    try {
      checks.push({ check: name, ok: true, detail: await verify() })
    } catch (e) {
      const reason = e instanceof CheckFailure ? e.reason : REASON.evidenceInvalid
      checks.push({ check: name, ok: false, reason, detail: (e as Error).message })
    }
  }
  const report = (verified: Partial<EvidenceVerification> = {}): EvidenceVerification => {
    const failed = checks.find((c) => !c.ok)
    const result = { ok: !failed, reason: failed?.reason ?? REASON.evidenceVerified, durationMs: Math.round((performance.now() - start) * 100) / 100, checks }
    return failed ? result : { ...result, ...verified }
  }

  const malformed = shapeError(bundle)
  await check('bundle', () => {
    if (malformed) throw invalid(malformed)
    return 'one answer with its proof, and the request it answers'
  })
  if (malformed) return report()
  const b = bundle as EvidenceBundle
  const { taskId, anchoredBy: coordinator, proof } = b
  const answer = readRecord(b.leaf)!
  const agent = answer.iss

  // The root comes from the chain, never from the bundle.
  const anchor = await readTaskAnchor(verifier.provider, options.anchor, { identity: coordinator, taskId })
  await check('anchor', () => {
    if (!anchor) throw new CheckFailure(REASON.notAnchored, `${coordinator} anchored no root for task ${taskId}: nothing else can be checked`)
    return `root ${anchor.root}, anchored by ${coordinator} in block ${anchor.blockNumber}`
  })
  if (!anchor) return report()
  const at = `at block ${anchor.blockNumber}`
  const documents = new Map<string, Promise<DIDDocument>>()
  const documentOf = async (did: string): Promise<DIDDocument> => {
    if (!documents.has(did)) documents.set(did, resolveDidDocumentAt(verifier, did, anchor.blockNumber))
    try {
      return await documents.get(did)!
    } catch (e) {
      throw new CheckFailure(REASON.resolution, (e as Error).message)
    }
  }

  await check('signer document', async () => {
    if (canonicalJson(await documentOf(agent)) !== canonicalJson(b.signerDocument)) throw invalid(`the document in the bundle is not that of ${agent} ${at}`)
    return `${agent} ${at}`
  })
  await check('signed message', async () => {
    const signed = await verifyRecord(verifier, b.leaf, { signer: agent, document: await documentOf(agent) })
    if (!signed.ok) throw failureOf(signed)
    if (answer.taskId !== taskId || answer.aud !== coordinator) throw invalid(`not an answer to ${coordinator} in this task`)
    return `an answer (${answer.step}) of ${agent}, signed with a key of its document ${at}`
  })
  await check('payload', () => {
    if (answer.payloadHash !== saltedHash(b.payload, b.salt)) throw invalid('the payload and the salt do not give the hash in the message')
    return 'the payload and the salt give the hash in the message'
  })

  const subtree = readRecord(proof.subtreeRoot)
  await check('subtree root', async () => {
    const signed = await verifyRecord(verifier, proof.subtreeRoot, { kind: 'subtree-root', signer: agent, document: await documentOf(agent) })
    if (!signed.ok) throw failureOf(signed)
    if (signed.claims.taskId !== taskId || signed.claims.aud !== coordinator) throw invalid(`not the root of a conversation with ${coordinator} in this task`)
    return `the root of the conversation, ${signed.claims.size} leaves, signed by ${agent}`
  })
  await check('inclusion proof', () => {
    const wrong: string[] = []
    if (!verifyInclusion(b.leaf, proof.inner, subtree?.root ?? '') || proof.inner.size !== subtree?.size) wrong.push('the message is not in the conversation root')
    if (!verifyInclusion(proof.subtreeRoot, proof.outer, anchor.root)) wrong.push('the conversation root is not in the anchored root')
    if (wrong.length > 0) throw new CheckFailure(REASON.proofInvalid, wrong.join('; '))
    return `message → conversation root → anchored root (${proof.inner.path.length + proof.outer.path.length} hashes)`
  })
  await check('co-signature', async () => {
    const document = await documentOf(agent)
    const cosigned = await verifyCosignature(verifier, b.cosignature, { signer: agent, taskId, root: anchor.root, size: proof.outer.size, document })
    if (!cosigned.ok) throw new CheckFailure(REASON.cosignInvalid, cosigned.message || cosigned.reason)
    return `${agent} co-signed the anchored root`
  })

  const request = readRecord(b.request.record)!
  await check('request', async () => {
    if (answer.inReplyTo !== leafHash(b.request.record)) throw invalid('not the request that the message answers')
    const signed = await verifyRecord(verifier, b.request.record, { signer: coordinator, document: await documentOf(coordinator), proofPurpose: 'authentication' })
    if (!signed.ok) throw failureOf(signed)
    if (request.taskId !== taskId || request.aud !== agent) throw invalid(`not a request to ${agent} in this task`)
    if (request.payloadHash !== saltedHash(b.request.payload, b.request.salt)) throw invalid('the payload and the salt do not give the hash in the request')
    return `the request that the message answers, signed by ${coordinator} with a key of its document ${at}`
  })
  await checkAuthorization({ verifier, bundle: b, answer, request, documentOf, check })

  return report({
    claims: answer,
    payload: b.payload,
    anchor,
    revealed: {
      payloads: 2,
      hashes: proof.inner.path.length + proof.outer.path.length,
      conversationLeaves: proof.inner.size,
      taskLeaves: proof.outer.size,
    },
  })
}

/** Checks the delegations of a request for a delegated action, under the rules of the agent's card. */
async function checkAuthorization({ verifier, bundle, answer, request, documentOf, check }: Audit): Promise<void> {
  const { delegations, mandate, card } = bundle
  const { authorization } = request
  const agent = answer.iss
  const action = actionRequestOf(bundle.request.payload)
  if (!action && authorization === undefined && !delegations && mandate === undefined && !card) return

  let schemas: ActionSchemas | undefined
  let maxDepth: number | undefined
  await check('agent card', async () => {
    if (!card) throw invalid('the card of the agent, which holds the rules of its actions, is not in the bundle')
    const document = await documentOf(agent)
    const verified = await verifyAgentCard(verifier, card, { did: agent, cardUrl: agentCardServices(document)[0] ?? '', document })
    if (!verified.ok) throw failureOf(verified)
    const { params } = ssiExtensionOf(card)!
    schemas = params.actions ?? {}
    maxDepth = params.callerRequirements?.maxDelegationDepth
    return `the card of ${agent}, signed with a key of its document`
  })

  // As they stood when the request was signed; revocation is not checked.
  const then = { documentOf, statusChecker: false, now: request.iat * 1000 } as const
  await check('delegation chain', async () => {
    if (!action) throw invalid('the request asks for no delegated action')
    if (!schemas) throw invalid('it cannot be checked without the card')
    const asked = {
      signer: bundle.anchoredBy,
      audience: agent,
      action: action.action,
      constraints: action.constraints,
      taskId: request.taskId,
      contextId: request.taskId,
      ...(typeof authorization === 'string' ? { authorization } : {}),
    }
    const verified = await verifyDelegationChain(verifier, delegations, asked, { ...then, schemas, ...(maxDepth !== undefined ? { maxDepth } : {}) })
    if (!verified.ok) throw failureOf(verified)
    return `${verified.chain!.length} delegations on behalf of ${verified.principal}, for ${action.action}: each narrows the one before it, the request narrows the last`
  })

  const first = parseDelegation(delegations?.[0] ?? '')
  const root = first.ok ? first.delegation : undefined
  const narrows = root?.terms?.narrows
  if (narrows === undefined && mandate === undefined) return
  await check('approval', async () => {
    if (!root || narrows === undefined) throw invalid('the bundle holds a mandate that the root of the chain does not name')
    if (mandate === undefined) throw invalid(`the root of the chain narrows the mandate ${String(narrows)}, which is not in the bundle`)
    if (jwtHash(mandate) !== narrows) throw invalid(`the mandate in the bundle is not the one that the root of the chain names, ${String(narrows)}`)
    if (!action || !schemas) throw invalid('it cannot be checked without the card and the action')
    const verified = await verifyMandate(verifier, mandate, { ...then, delegate: root.subject })
    if (!verified.ok) throw failureOf(verified)
    const narrowed = verified.chain![0]!
    if (narrowed.issuer !== root.issuer) throw invalid(`the mandate is signed by ${narrowed.issuer}, the root of the chain by ${root.issuer}`)
    const errors = delegationNarrowingErrors(schemas, action.action, narrowed, root)
    if (errors.length > 0) throw new CheckFailure(REASON.delegationWidens, errors.join('; '))
    return `the root of the chain narrows the mandate that it names, signed by ${root.issuer} too`
  })
}

/** The report of a verification, one line per check, and the result. */
export function evidenceReport(verification: EvidenceVerification): string[] {
  const { checks } = verification
  const failed = checks.filter((c) => !c.ok).length
  return [
    ...checks.map((c) => (c.ok ? `✓ ${c.check}: ${c.detail}` : `✗ ${c.check}: ${c.reason === c.detail ? c.detail : `${c.reason}: ${c.detail}`}`)),
    failed === 0 ? `Verified: all ${checks.length} checks passed.` : `Not verified: ${failed} of ${checks.length} checks failed.`,
  ]
}
