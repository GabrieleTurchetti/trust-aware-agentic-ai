/**
 * Co-signing and anchoring a task root.
 *
 * Once every conversation of a task is closed, the client (the AI Assistant)
 * computes the root of its task tree (tasklog.ts) and asks each server for a
 * co-signature: it sends the root, the tree size, the server's own
 * `subtree-root` leaf and the inclusion proof of that leaf. The server checks
 * that the leaf is one it signed, that it is the root of the whole
 * conversation in its own log, and that the proof leads from it to the task
 * root. Only then does it sign a `cosignature` record of (task, root, size):
 * every message of the conversation is under that root.
 *
 * There is a deadline (5 s by default): whoever has not answered by then is
 * recorded as missing, a refusal is recorded with its reason, and nobody can
 * hold the task back. The client then anchors the root on-chain
 * (`TaskAnchor.anchor`, anchor.ts) and signs an `anchor-record` that lists
 * the co-signatures, the missing and refusing servers, and the transaction.
 */
import type { DIDDocument, IIdentifier } from '@veramo/core-types'
import { performance } from 'node:perf_hooks'
import type { Actor } from './actor.js'
import { anchorTaskRoot, type AnchorTransaction, type TaskAnchorLocation } from './anchor.js'
import { type CosignatureMessage, type CosignRefusal, type CosignRequest, parseSsiMessage } from './challenge.js'
import { inclusionProof, leafHash, type MerkleHash, verifyInclusion } from './merkle.js'
import { conversationTree, type LogClaims, type LogTree, type RecordVerification, signRecord, type TaskLog, verifyRecord } from './tasklog.js'
import { REASON } from './verification.js'

/** Default time the servers have to co-sign: 5 seconds. */
export const DEFAULT_COSIGN_DEADLINE_MS = 5000

/** What a co-signature is about. */
export interface TaskRoot {
  taskId: string
  root: MerkleHash
  size: number
}

/** Signs a `cosignature` record of a task root. */
export function signCosignature(actor: Actor, identifier: IIdentifier, root: TaskRoot): Promise<string> {
  return signRecord(actor, identifier, { kind: 'cosignature', taskId: root.taskId, root: root.root, size: root.size })
}

/** Verifies a co-signature: signed by `signer` (with its current key, or that of `document`), of this task root. */
export async function verifyCosignature(
  verifier: Actor,
  jws: string,
  options: TaskRoot & { signer: string; document?: DIDDocument },
): Promise<RecordVerification> {
  const verified = await verifyRecord(verifier, jws, {
    kind: 'cosignature',
    signer: options.signer,
    ...(options.document ? { document: options.document } : {}),
  })
  if (!verified.ok) return verified
  const { taskId, root, size } = verified.claims
  if (taskId !== options.taskId || root !== options.root || size !== options.size) {
    return { ok: false, reason: REASON.cosignInvalid, message: 'it co-signs another root' }
  }
  return verified
}

/**
 * The server side: answers a co-sign request with a co-signature if its own
 * entries are in the tree, with a refusal otherwise. They are when the leaf
 * is a subtree root it signed (it is in its log), that root covers the whole
 * conversation as the server's log has it now, and the proof leads from the
 * leaf to the task root. An earlier root of the conversation is refused: the
 * messages after it, e.g. a confirmation, would be missing from the task
 * root. The co-signature is recorded.
 */
export async function answerCosignRequest(
  actor: Actor,
  identifier: IIdentifier,
  log: TaskLog,
  request: CosignRequest,
): Promise<CosignatureMessage | CosignRefusal> {
  const refuse = (reason: string): CosignRefusal => ({ type: 'cosign-refusal', did: identifier.did, reason })
  const mine = log.get(request.taskId, leafHash(request.leaf))
  if (mine?.claims.kind !== 'subtree-root' || mine.claims.iss !== identifier.did) return refuse('not a subtree root of mine')
  const conversation = conversationTree(log, request.taskId, mine.claims.aud!, identifier.did)
  if (mine.claims.root !== conversation.root || mine.claims.size !== conversation.size) return refuse('not the root of the whole conversation')
  if (!verifyInclusion(request.leaf, { index: request.index, size: request.size, path: request.path }, request.root)) {
    return refuse(REASON.proofInvalid)
  }
  const cosignature = await signCosignature(actor, identifier, { taskId: request.taskId, root: request.root, size: request.size })
  log.record(cosignature)
  return { type: 'cosignature', did: identifier.did, cosignature }
}

/** A server asked to co-sign: its DID and its subtree-root leaf in the task tree. */
export interface CosignTarget {
  did: string
  name?: string
  /** The server's `subtree-root` leaf. */
  leaf: string
}

export type CosignStatus = 'signed' | 'refused' | 'missing'

export interface CosignOutcome {
  did: string
  name?: string
  status: CosignStatus
  /** `root co-signed`, or why not. */
  reason: string
  /** The verified co-signature, when signed. */
  cosignature?: string
  durationMs: number
}

/** Sends a co-sign request to a server and returns its answer (an SSI message), e.g. over A2A. */
export type CosignTransport = (target: CosignTarget, request: CosignRequest) => Promise<unknown>

export interface CollectCosignaturesOptions {
  /** Time the servers have, all together (default {@link DEFAULT_COSIGN_DEADLINE_MS}). */
  deadlineMs?: number
}

/**
 * Asks every target to co-sign the root of `tree`, all at once, and waits
 * until the deadline at most. Each answer is verified; a refusal, an invalid
 * answer or an error counts as refused, no answer in time as missing.
 */
export async function collectCosignatures(
  verifier: Actor,
  taskId: string,
  tree: Pick<LogTree, 'root' | 'size' | 'leaves'>,
  targets: CosignTarget[],
  transport: CosignTransport,
  options: CollectCosignaturesOptions = {},
): Promise<CosignOutcome[]> {
  const deadlineMs = options.deadlineMs ?? DEFAULT_COSIGN_DEADLINE_MS
  const start = performance.now()
  const elapsed = () => Math.round((performance.now() - start) * 100) / 100
  let timer: NodeJS.Timeout | undefined
  const deadline = new Promise<'deadline'>((resolve) => (timer = setTimeout(() => resolve('deadline'), deadlineMs)))

  const ask = async (target: CosignTarget): Promise<CosignOutcome> => {
    const base = { did: target.did, ...(target.name ? { name: target.name } : {}) }
    const index = tree.leaves.indexOf(leafHash(target.leaf))
    if (index < 0) return { ...base, status: 'refused', reason: 'its subtree root is not in the task tree', durationMs: elapsed() }
    const proof = inclusionProof(tree.leaves, index)
    const request: CosignRequest = { type: 'cosign-request', taskId, root: tree.root, size: tree.size, leaf: target.leaf, index, path: proof.path }
    let answer: unknown
    try {
      answer = await Promise.race([transport(target, request), deadline])
    } catch (e) {
      return { ...base, status: 'refused', reason: `no co-signature: ${(e as Error).message}`, durationMs: elapsed() }
    }
    if (answer === 'deadline') return { ...base, status: 'missing', reason: REASON.cosignMissing, durationMs: elapsed() }
    const message = parseSsiMessage(answer)
    if (message?.type === 'cosign-refusal' && message.did === target.did) {
      return { ...base, status: 'refused', reason: `${REASON.cosignRefused}: ${message.reason}`, durationMs: elapsed() }
    }
    if (message?.type !== 'cosignature' || message.did !== target.did) {
      return { ...base, status: 'refused', reason: REASON.cosignInvalid, durationMs: elapsed() }
    }
    const verified = await verifyCosignature(verifier, message.cosignature, { signer: target.did, taskId, root: tree.root, size: tree.size })
    if (!verified.ok) return { ...base, status: 'refused', reason: REASON.cosignInvalid, durationMs: elapsed() }
    return { ...base, status: 'signed', reason: REASON.cosigned, cosignature: message.cosignature, durationMs: elapsed() }
  }

  try {
    return await Promise.all(targets.map(ask))
  } finally {
    clearTimeout(timer)
  }
}

/** The anchor record: the root, who co-signed it, who did not, and the transaction that anchored it. */
export interface AnchorRecordClaims extends LogClaims {
  kind: 'anchor-record'
  root: MerkleHash
  size: number
  /** The co-signatures, as compact JWS. */
  cosignatures: string[]
  /** DIDs of the servers that did not answer in time. */
  missing: string[]
  /** Servers that refused, and why. */
  refused: Array<{ did: string; reason: string }>
  /** The anchor transaction. */
  anchor: { chainId: number; contract: string; txHash: string; blockNumber: number; identity: string }
}

export interface AnchoredTask {
  /** The signed anchor record. */
  record: string
  transaction: AnchorTransaction
}

/**
 * Anchors the root of a task tree on-chain, then signs the anchor record and
 * keeps it in the log. The root is anchored whatever the co-signatures say:
 * the record says who co-signed it.
 */
export async function anchorTask(
  actor: Actor,
  identifier: IIdentifier,
  location: TaskAnchorLocation,
  input: TaskRoot & { outcomes: CosignOutcome[]; log?: TaskLog },
): Promise<AnchoredTask> {
  const transaction = await anchorTaskRoot(actor, identifier, location, { taskId: input.taskId, root: input.root })
  const record = await signRecord(actor, identifier, {
    kind: 'anchor-record',
    taskId: input.taskId,
    root: input.root,
    size: input.size,
    cosignatures: input.outcomes.flatMap((o) => (o.cosignature ? [o.cosignature] : [])),
    missing: input.outcomes.filter((o) => o.status === 'missing').map((o) => o.did),
    refused: input.outcomes.filter((o) => o.status === 'refused').map((o) => ({ did: o.did, reason: o.reason })),
    anchor: {
      chainId: location.chainId,
      contract: location.address,
      txHash: transaction.txHash,
      blockNumber: transaction.blockNumber,
      identity: transaction.identity,
    },
  })
  input.log?.record(record)
  return { record, transaction }
}
