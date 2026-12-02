/**
 * Evidence for a dispute, and the ruling.
 *
 * An evidence bundle proves what one party said in a task, and nothing else:
 *
 * 1. the disputed message: a signed leaf of a conversation, with the payload
 *    and the salt its `payloadHash` commits to;
 * 2. the signer's DID document as it was at the block of the task's anchor,
 *    which shows that the key was valid when the root was anchored;
 * 3. the nested inclusion proof from that leaf, through the signer's own
 *    subtree root, to the anchored task root;
 * 4. the signer's co-signature of that root.
 *
 * The verifier (an arbiter) trusts none of it blindly: it reads the root from
 * the chain, in the anchor of the coordinator the bundle names
 * (TaskAnchor.sol keys anchors by identity), resolves the signer's DID at the
 * anchor's block itself, and checks every signature with that document. The
 * bundle reveals one payload; the rest of the task appears only as hashes.
 *
 * A ruling is a `DisputeRulingCredential` signed by the arbiter, about the
 * party ruled against. A verifier that trusts the arbiter counts the rulings
 * upheld against an agent in its behaviour factor (trust.ts).
 */
import type { CredentialStatusReference, DIDDocument, VerifiableCredential } from '@veramo/core-types'
import { decodeCredentialToObject, extractIssuer } from '@veramo/utils'
import { performance } from 'node:perf_hooks'
import type { Actor } from './actor.js'
import { readTaskAnchor, type TaskAnchorLocation, type TaskAnchorRecord } from './anchor.js'
import { verifyCosignature } from './cosign.js'
import { CREDENTIALS_CONTEXT, credentialJwt, jwtHash } from './credentials.js'
import type { CheckResult } from './events.js'
import { resolveDidDocumentAt } from './identity.js'
import { canonicalJson } from './jws.js'
import { isMerkleHash, leafHash, type MerkleHash } from './merkle.js'
import {
  isSalt,
  type LogClaims,
  type NestedInclusionProof,
  nestedRootOf,
  proveNested,
  readRecord,
  saltedHash,
  type TaskLog,
  taskTree,
  verifyRecord,
} from './tasklog.js'
import { behaviourFactor, type BehaviourPolicy, type BehaviourSource, DEFAULT_BEHAVIOUR_POLICY } from './trust.js'
import { REASON, type StatusChecker, verifyCredential } from './verification.js'

/** One signed message of a task, proven in the anchored root. */
export interface EvidenceBundle {
  type: 'evidence'
  taskId: string
  /** DID of the coordinator, whose anchor holds the task root. */
  anchoredBy: string
  /** The disputed message, a signed leaf of a conversation. */
  leaf: string
  /** The payload the leaf commits to, and the salt. */
  payload: unknown
  salt: string
  /** The signer's DID document at the block of the anchor. */
  signerDocument: DIDDocument
  /** From the leaf, through the conversation's subtree root, to the task root. */
  proof: NestedInclusionProof
  /** The signer's co-signature of the task root. */
  cosignature: string
}

const EVIDENCE_KEYS = ['type', 'taskId', 'anchoredBy', 'leaf', 'payload', 'salt', 'signerDocument', 'proof', 'cosignature']

export interface BuildEvidenceOptions {
  taskId: string
  /** DID of the coordinator: the owner of the task tree, who anchored it. */
  coordinator: string
  /** DID of the other party of the conversation the leaf belongs to. */
  server: string
  /** Leaf hash of the disputed message; the log must know its payload. */
  leaf: MerkleHash
  anchor: TaskAnchorLocation
}

/**
 * Builds the bundle of one message, from the coordinator's task log: the
 * leaf with its payload, the proof to the task root, the signer's document at
 * the anchor's block and its co-signature from the anchor record.
 */
export async function buildEvidence(actor: Actor, log: TaskLog, options: BuildEvidenceOptions): Promise<EvidenceBundle> {
  const { taskId, coordinator, server } = options
  const entry = log.get(taskId, options.leaf)
  if (!entry) throw new Error(`no leaf ${options.leaf} in the log of task ${taskId}`)
  if (entry.salt === undefined) throw new Error('the log does not know the payload of this leaf')
  const anchor = await readTaskAnchor(actor.provider, options.anchor, { identity: coordinator, taskId })
  if (!anchor) throw new Error(`task ${taskId} was not anchored by ${coordinator}`)
  const tree = taskTree(log, taskId, coordinator)
  if (tree.root !== anchor.root) throw new Error('the log does not give the anchored root')
  const signer = entry.claims.iss
  const cosignature = log
    .entries(taskId)
    .filter((e) => e.claims.kind === 'anchor-record' && e.claims.root === anchor.root)
    .flatMap((e) => (e.claims.cosignatures as string[] | undefined) ?? [])
    .find((jws) => readRecord(jws)?.iss === signer)
  if (!cosignature) throw new Error(`${signer} did not co-sign the anchored root`)
  return {
    type: 'evidence',
    taskId,
    anchoredBy: coordinator,
    leaf: entry.record,
    payload: entry.payload,
    salt: entry.salt,
    signerDocument: await resolveDidDocumentAt(actor, signer, anchor.blockNumber),
    proof: proveNested(log, taskId, coordinator, server, options.leaf),
    cosignature,
  }
}

/** One check of the verification, for the arbiter's report. */
export interface EvidenceCheck {
  check: string
  ok: boolean
  detail: string
}

export interface EvidenceVerification extends CheckResult {
  checks: EvidenceCheck[]
  /** The claims of the disputed message, and what it said. */
  claims?: LogClaims
  payload?: unknown
  /** The anchor read from the chain. */
  anchor?: TaskAnchorRecord
  /** What the bundle reveals: one payload; the rest of the task only as hashes. */
  revealed?: { payloads: number; hashes: number; conversationLeaves: number; taskLeaves: number }
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Verifies an evidence bundle, in order: its shape; the anchor of the
 * coordinator on-chain; the signer's document at the anchor's block, resolved
 * by the verifier and compared with the bundle's; the signature of the leaf
 * and its payload; the subtree root, signed by a party of the conversation;
 * the nested proof to the anchored root; the signer's co-signature of that
 * root. Reasons: `evidence verified`, or the reason of the first failed check.
 */
export async function verifyEvidence(verifier: Actor, bundle: unknown, options: { anchor: TaskAnchorLocation }): Promise<EvidenceVerification> {
  const start = performance.now()
  const checks: EvidenceCheck[] = []
  const elapsed = () => Math.round((performance.now() - start) * 100) / 100
  const fail = (check: string, reason: string, detail: string): EvidenceVerification => {
    checks.push({ check, ok: false, detail })
    return { ok: false, reason, durationMs: elapsed(), checks }
  }
  const pass = (check: string, detail: string) => checks.push({ check, ok: true, detail })

  // 1. Shape.
  if (!isObject(bundle) || bundle.type !== 'evidence') return fail('bundle', REASON.evidenceInvalid, 'not an evidence bundle')
  const extra = Object.keys(bundle).filter((k) => !EVIDENCE_KEYS.includes(k))
  if (extra.length > 0) return fail('bundle', REASON.evidenceInvalid, `unexpected fields: ${extra.join(', ')}`)
  const b = bundle as unknown as EvidenceBundle
  const proof = b.proof as Partial<NestedInclusionProof> | undefined
  if (
    typeof b.taskId !== 'string' ||
    typeof b.anchoredBy !== 'string' ||
    typeof b.leaf !== 'string' ||
    !isSalt(b.salt) ||
    !isObject(b.signerDocument) ||
    !isObject(proof) ||
    typeof proof.subtreeRoot !== 'string' ||
    !isObject(proof.inner) ||
    !isObject(proof.outer) ||
    typeof b.cosignature !== 'string'
  ) {
    return fail('bundle', REASON.evidenceInvalid, 'missing or malformed fields')
  }
  const claimed = readRecord(b.leaf)
  if (!claimed?.payloadHash) return fail('bundle', REASON.evidenceInvalid, 'the leaf is not a signed message with a payload')
  pass('bundle', 'one leaf, its payload and salt, a document, a nested proof, a co-signature')

  // 2. The anchor, read from the chain: the bundle is not trusted for the root.
  let anchor: TaskAnchorRecord | undefined
  try {
    anchor = await readTaskAnchor(verifier.provider, options.anchor, { identity: b.anchoredBy, taskId: b.taskId })
  } catch (e) {
    return fail('anchor', REASON.evidenceInvalid, (e as Error).message)
  }
  if (!anchor) return fail('anchor', REASON.notAnchored, `${b.anchoredBy} anchored no root for task ${b.taskId}`)
  pass('anchor', `root ${anchor.root} anchored by ${b.anchoredBy} in block ${anchor.blockNumber}`)

  // 3. The signer's document at the anchor's block, resolved by the verifier.
  const signer = claimed.iss
  const documents = new Map<string, DIDDocument>()
  const documentAt = async (did: string) => {
    if (!documents.has(did)) documents.set(did, await resolveDidDocumentAt(verifier, did, anchor!.blockNumber))
    return documents.get(did)!
  }
  let document: DIDDocument
  try {
    document = await documentAt(signer)
  } catch (e) {
    return fail('signer document', REASON.resolution, (e as Error).message)
  }
  if (canonicalJson(document) !== canonicalJson(b.signerDocument)) {
    return fail('signer document', REASON.evidenceInvalid, `the document in the bundle is not ${signer}'s at block ${anchor.blockNumber}`)
  }
  pass('signer document', `${signer} at block ${anchor.blockNumber}`)

  // 4. The disputed message and its payload.
  const leaf = await verifyRecord(verifier, b.leaf, { signer, document })
  if (!leaf.ok) return fail('signed message', leaf.reason, leaf.message ?? leaf.reason)
  if (leaf.claims.taskId !== b.taskId) return fail('signed message', REASON.evidenceInvalid, 'the message belongs to another task')
  if (leaf.claims.payloadHash !== saltedHash(b.payload, b.salt)) {
    return fail('payload', REASON.evidenceInvalid, 'the payload and salt do not give the hash the signer signed')
  }
  pass('signed message', `a ${leaf.claims.kind} (${leaf.claims.step}) of ${signer}, signed with a key of its document at the anchor's block`)
  pass('payload', 'the payload and salt give the signed hash')

  // 5. The subtree root, signed by a party of the conversation.
  const subtree = readRecord(proof.subtreeRoot)
  const parties = [leaf.claims.iss, leaf.claims.aud].filter((d): d is string => typeof d === 'string')
  if (subtree?.kind !== 'subtree-root' || !parties.includes(subtree.iss)) {
    return fail('subtree root', REASON.evidenceInvalid, 'not the subtree root of this conversation')
  }
  const signedRoot = await verifyRecord(verifier, proof.subtreeRoot, { kind: 'subtree-root', signer: subtree.iss, document: await documentAt(subtree.iss) })
  if (!signedRoot.ok || signedRoot.claims.taskId !== b.taskId) return fail('subtree root', REASON.evidenceInvalid, 'invalid signature of the subtree root')
  pass('subtree root', `${subtree.size} leaves, signed by ${subtree.iss}`)

  // 6. The nested proof, up to the anchored root.
  const hash = leafHash(b.leaf)
  const nested = nestedRootOf(hash, proof as NestedInclusionProof)
  if (!nested.ok) return fail('inclusion proof', REASON.proofInvalid, nested.reason)
  if (nested.root !== anchor.root) return fail('inclusion proof', REASON.proofInvalid, 'the proof leads to another root than the anchored one')
  pass('inclusion proof', `leaf → conversation root → anchored task root (${proof.inner!.path!.length + proof.outer!.path!.length} hashes)`)

  // 7. The signer's co-signature of the anchored root.
  const cosigned = await verifyCosignature(verifier, b.cosignature, { signer, taskId: b.taskId, root: anchor.root, size: proof.outer!.size!, document })
  if (!cosigned.ok) return fail('co-signature', REASON.cosignInvalid, cosigned.message ?? cosigned.reason)
  pass('co-signature', `${signer} co-signed the anchored root`)

  const hashes = proof.inner!.path!.length + proof.outer!.path!.length
  if (![...proof.inner!.path!, ...proof.outer!.path!].every(isMerkleHash)) return fail('inclusion proof', REASON.proofInvalid, 'not hashes')
  return {
    ok: true,
    reason: REASON.evidenceVerified,
    durationMs: elapsed(),
    checks,
    claims: leaf.claims,
    payload: b.payload,
    anchor,
    revealed: { payloads: 1, hashes, conversationLeaves: proof.inner!.size!, taskLeaves: proof.outer!.size! },
  }
}

// ---------------------------------------------------------------------------
// Rulings
// ---------------------------------------------------------------------------

export const DISPUTE_RULING_CREDENTIAL_TYPE = 'DisputeRulingCredential'

export type RulingOutcome = 'upheld' | 'dismissed'

export interface RulingInput {
  /** DID of the arbiter; it must be managed by the issuing actor. */
  issuer: string
  /** DID of the party the claim is against (the respondent). */
  subject: string
  /** DID of the party that made the claim. */
  claimant: string
  taskId: string
  /** `upheld`: the claim is proven against the subject. */
  outcome: RulingOutcome
  /** Leaf hash of the message the ruling rests on. */
  evidence: MerkleHash
  summary: string
  issuanceDate?: Date
  credentialStatus?: CredentialStatusReference
}

/** Issues a `DisputeRulingCredential` signed by the arbiter's controller key. */
export async function issueDisputeRuling(arbiter: Actor, input: RulingInput): Promise<VerifiableCredential> {
  return arbiter.agent.createVerifiableCredential({
    credential: {
      '@context': [CREDENTIALS_CONTEXT],
      type: ['VerifiableCredential', DISPUTE_RULING_CREDENTIAL_TYPE],
      issuer: { id: input.issuer },
      issuanceDate: (input.issuanceDate ?? new Date()).toISOString(),
      credentialSubject: {
        id: input.subject,
        claimant: input.claimant,
        taskId: input.taskId,
        outcome: input.outcome,
        evidence: input.evidence,
        summary: input.summary,
      },
      ...(input.credentialStatus ? { credentialStatus: input.credentialStatus } : {}),
    },
    proofFormat: 'jwt',
  })
}

export interface RulingsBehaviourOptions {
  /** The rulings the verifier holds. */
  rulings: () => Promise<Array<VerifiableCredential | string>>
  /** DIDs of the arbiters the verifier trusts. */
  arbiters: string[]
  statusChecker?: StatusChecker
  policy?: BehaviourPolicy
  now?: () => number
}

/**
 * A behaviour source for the trust evaluator: an agent's factor counts the
 * rulings upheld against it, signed by a trusted arbiter, valid and not
 * revoked, in the window of the policy.
 */
export function rulingsBehaviourSource(verifier: Actor, options: RulingsBehaviourOptions): BehaviourSource {
  return async (agent) => {
    const counted: Array<{ id: string; issuedAt: number }> = []
    for (const ruling of await options.rulings()) {
      const jwt = credentialJwt(ruling)
      const vc = decodeCredentialToObject(jwt)
      const types = [vc.type].flat()
      const subject = vc.credentialSubject as { id?: unknown; outcome?: unknown }
      if (!types.includes(DISPUTE_RULING_CREDENTIAL_TYPE) || subject.id !== agent || subject.outcome !== 'upheld') continue
      if (!options.arbiters.includes(extractIssuer(vc, { removeParameters: true }))) continue
      const check = await verifyCredential(verifier, jwt, options.statusChecker ? { statusChecker: options.statusChecker } : {})
      if (!check.ok) continue
      counted.push({ id: jwtHash(jwt), issuedAt: Date.parse(String(vc.issuanceDate)) })
    }
    const now = (options.now ?? Date.now)()
    return {
      factor: behaviourFactor(
        counted.map((r) => r.issuedAt),
        options.policy ?? DEFAULT_BEHAVIOUR_POLICY,
        now,
      ),
      rulings: counted,
    }
  }
}
