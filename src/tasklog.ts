/**
 * The signed task log.
 *
 * Every message of a task is a *leaf*: a compact JWS signed by its sender
 * with the key of its DID, whose claims say what it is (`kind`), which task
 * it belongs to and where (`taskId`, `seq`, `step`). The content of a message
 * (its payload) is not in the leaf: the leaf holds `payloadHash` =
 * SHA-256(salt ‖ JCS(payload)), with a fresh 16-byte salt that travels with
 * the payload. A leaf can therefore be shown to a third party without what
 * it says, and revealing one payload reveals nothing about the others.
 *
 * Kinds of leaves:
 * - `request`: a task request, signed by the client (challenge.ts);
 * - `response`: its answer, signed by the server, naming the request (`inReplyTo`);
 * - `receipt`: signed by the receiver of a request or a response, naming it (`of`);
 * - `entry`: a record of the signer's own, e.g. a trust decision or a delegation;
 * - `subtree-root`: the root and size of a conversation, signed by the server.
 *
 * The log also keeps two signed records that are not leaves: the
 * `cosignature` of a task root (cosign.ts) and the `anchor-record`.
 *
 * Trees (merkle.ts). The requests, responses and receipts that a client and a
 * server exchange in a task form their *conversation*. Both keep every one of
 * them, and both compute the same tree, since leaves are ordered by (`seq`,
 * leaf hash) whatever the order they arrived in. The server signs the root of
 * the conversation in a `subtree-root` leaf, which enters the client's *task
 * tree* next to the client's own entries. The root of the task tree is what
 * the servers co-sign and what is anchored on-chain; a nested proof leads
 * from any message of any conversation up to it.
 */
import type { DIDDocument, IIdentifier } from '@veramo/core-types'
import { createHash, randomBytes } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Actor } from './actor.js'
import { canonicalJson, fromBase64url, type ProofPurpose, signJws, verifyJws } from './jws.js'
import { type InclusionProof, inclusionProof, isMerkleHash, leafHash, merkleRoot, type MerkleHash, rootFromInclusionProof, verifyInclusion } from './merkle.js'
import { REASON } from './verification.js'

/** Kinds of leaves of the task trees. */
export const LEAF_KINDS = ['request', 'response', 'receipt', 'entry', 'subtree-root'] as const
export type LeafKind = (typeof LEAF_KINDS)[number]

/** Kinds of signed records the log keeps: the leaves, and two records about a task root. */
export const RECORD_KINDS = [...LEAF_KINDS, 'cosignature', 'anchor-record'] as const
export type RecordKind = (typeof RECORD_KINDS)[number]

/** The leaves of a conversation, in its tree. */
const CONVERSATION_KINDS: readonly RecordKind[] = ['request', 'response', 'receipt']

/** The claims of a signed record of the log. */
export interface LogClaims {
  kind: RecordKind
  /** DID of the signer. */
  iss: string
  /** DID of the other party of a message. */
  aud?: string
  taskId: string
  /** Leaves: the exchange the message belongs to, or the place of an entry among its signer's entries. */
  seq?: number
  /** Leaves: the step of the task, e.g. `quote` or `booking`. */
  step?: string
  iat: number
  /** Requests, responses and entries: SHA-256(salt ‖ JCS(payload)), base64url. */
  payloadHash?: string
  /** Responses: the leaf hash of the request answered. */
  inReplyTo?: MerkleHash
  /** Receipts: the leaf hash of the message received. */
  of?: MerkleHash
  /** Subtree roots, co-signatures and anchor records: a tree root, and its size. */
  root?: MerkleHash
  size?: number
  [claim: string]: unknown
}

// ---------------------------------------------------------------------------
// Salted payload hashes
// ---------------------------------------------------------------------------

/** Bytes of a salt. */
export const SALT_BYTES = 16

/** A fresh salt for a payload hash, base64url. */
export function newSalt(): string {
  return randomBytes(SALT_BYTES).toString('base64url')
}

/** `true` for a base64url salt of {@link SALT_BYTES} bytes. */
export function isSalt(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]+$/.test(value) && fromBase64url(value).length === SALT_BYTES
}

/** SHA-256(salt ‖ JCS(payload)), base64url: what a leaf says about its payload. */
export function saltedHash(payload: unknown, salt: string): string {
  if (!isSalt(salt)) throw new Error(`a salt is ${SALT_BYTES} bytes, base64url-encoded`)
  return createHash('sha256').update(fromBase64url(salt)).update(canonicalJson(payload), 'utf8').digest('base64url')
}

// ---------------------------------------------------------------------------
// Signed records
// ---------------------------------------------------------------------------

const isString = (value: unknown): value is string => typeof value === 'string' && value.length > 0
const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

/** Why the claims are not those of a well-formed record; `undefined` when they are. */
function claimsError(claims: Partial<LogClaims>): string | undefined {
  const kind = claims.kind as RecordKind
  if (!RECORD_KINDS.includes(kind)) return `unknown kind ${JSON.stringify(claims.kind)}`
  if (!isString(claims.iss) || !claims.iss.startsWith('did:')) return 'no signer'
  if (!isString(claims.taskId)) return 'no task'
  if (typeof claims.iat !== 'number') return 'no time'
  if ((LEAF_KINDS as readonly string[]).includes(kind)) {
    if (!isCount(claims.seq)) return 'no sequence number'
    if (!isString(claims.step)) return 'no step'
  }
  const hash = (name: 'inReplyTo' | 'of' | 'root') => (isMerkleHash(claims[name]) ? undefined : `no ${name}`)
  switch (kind) {
    case 'request':
    case 'entry':
      return isString(claims.payloadHash) ? undefined : 'no payload hash'
    case 'response':
      return isString(claims.payloadHash) ? hash('inReplyTo') : 'no payload hash'
    case 'receipt':
      return hash('of')
    case 'subtree-root':
    case 'cosignature':
    case 'anchor-record':
      return hash('root') ?? (isCount(claims.size) ? undefined : 'no size')
    default:
      return undefined
  }
}

/** The claims of a signed record, read without checking the signature; `undefined` if it is not one. */
export function readRecord(jws: string): LogClaims | undefined {
  const parts = typeof jws === 'string' ? jws.split('.') : []
  if (parts.length !== 3) return undefined
  try {
    const claims = JSON.parse(fromBase64url(parts[1]!).toString('utf8')) as Partial<LogClaims>
    return typeof claims === 'object' && claims !== null && claimsError(claims) === undefined ? (claims as LogClaims) : undefined
  } catch {
    return undefined
  }
}

/** Signs a record of the log with the identifier's controller key: `iss` and `iat` are added. */
export async function signRecord(
  actor: Actor,
  identifier: IIdentifier,
  claims: Omit<LogClaims, 'iss' | 'iat'> & { iat?: number },
): Promise<string> {
  const full = { ...claims, iss: identifier.did, iat: claims.iat ?? Math.floor(Date.now() / 1000) } as LogClaims
  const error = claimsError(full)
  if (error) throw new Error(`invalid ${String(claims.kind)} record: ${error}`)
  return signJws(actor, identifier, JSON.stringify(full), { header: { typ: 'JWT' } })
}

export interface VerifyRecordOptions {
  /** The kind the record must be. */
  kind?: RecordKind
  /** The DID that must have signed it. */
  signer?: string
  /** The signer's DID document, e.g. resolved at the block of an anchor; resolved now otherwise. */
  document?: DIDDocument
  proofPurpose?: ProofPurpose
}

export type RecordVerification = { ok: true; reason: string; claims: LogClaims } | { ok: false; reason: string; message?: string }

/**
 * Verifies a signed record: the signature with the key of the signer's DID
 * (the current key, or the key of `document`), the shape of the claims, its
 * kind, and that `iss` is the signer.
 */
export async function verifyRecord(verifier: Actor, jws: string, options: VerifyRecordOptions = {}): Promise<RecordVerification> {
  const signature = await verifyJws(verifier, jws, {
    ...(options.signer ? { signer: options.signer } : {}),
    ...(options.document ? { document: options.document } : {}),
    proofPurpose: options.proofPurpose ?? 'assertionMethod',
  })
  if (!signature.ok) return { ok: false, reason: signature.reason, message: String(signature.details?.message ?? '') }
  const claims = readRecord(jws)
  if (!claims) return { ok: false, reason: REASON.recordInvalid, message: 'malformed claims' }
  if (options.kind && claims.kind !== options.kind) return { ok: false, reason: REASON.recordInvalid, message: `a ${claims.kind}, not a ${options.kind}` }
  if (claims.iss !== signature.signer) return { ok: false, reason: REASON.signerMismatch, message: `signed by ${signature.signer}, issued by ${claims.iss}` }
  return { ok: true, reason: REASON.signatureValid, claims }
}

// ---------------------------------------------------------------------------
// The log
// ---------------------------------------------------------------------------

/** A record of the log, with what this actor knows about its payload. */
export interface LogEntry {
  /** The compact JWS. */
  record: string
  /** Its leaf hash. */
  hash: MerkleHash
  claims: LogClaims
  /** What `payloadHash` commits to, when this actor knows it. */
  payload?: unknown
  salt?: string
}

export interface TaskLogOptions {
  /**
   * Folder of the log: one JSON Lines file per task, appended to as records
   * come. Without it, the log lives in memory.
   */
  dir?: string
}

/**
 * One actor's log of its tasks: the leaves it signed or received, with the
 * payloads and salts it knows, and the co-signatures and anchor records. It
 * checks the shape of what it records, not the signatures: verify first.
 */
export class TaskLog {
  private readonly tasks = new Map<string, LogEntry[]>()

  constructor(private readonly options: TaskLogOptions = {}) {}

  private file(taskId: string): string | undefined {
    if (!this.options.dir) return undefined
    if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(taskId)) throw new Error(`task id not usable as a file name: ${taskId}`)
    return join(this.options.dir, `${taskId.replace(/:/g, '_')}.jsonl`)
  }

  private load(taskId: string): LogEntry[] {
    let entries = this.tasks.get(taskId)
    if (entries) return entries
    entries = []
    const file = this.file(taskId)
    if (file && existsSync(file)) {
      for (const line of readFileSync(file, 'utf8').split('\n')) {
        if (!line.trim()) continue
        const stored = JSON.parse(line) as { record: string; payload?: unknown; salt?: string }
        const claims = readRecord(stored.record)
        if (claims) entries.push(entryOf(stored.record, claims, stored))
      }
    }
    this.tasks.set(taskId, entries)
    return entries
  }

  /**
   * Records a signed record once (by its hash); a payload and salt given
   * later are added to it.
   */
  record(jws: string, known: { payload?: unknown; salt?: string } = {}): LogEntry {
    const claims = readRecord(jws)
    if (!claims) throw new Error('not a record of the task log')
    if (known.salt !== undefined && claims.payloadHash !== saltedHash(known.payload, known.salt)) {
      throw new Error('the payload and salt do not match the payload hash')
    }
    const entries = this.load(claims.taskId)
    const hash = leafHash(jws)
    const existing = entries.find((e) => e.hash === hash)
    if (existing && (existing.salt !== undefined || known.salt === undefined)) return existing
    const entry = entryOf(jws, claims, known)
    if (existing) entries.splice(entries.indexOf(existing), 1, entry)
    else entries.push(entry)
    const file = this.file(claims.taskId)
    if (file) {
      mkdirSync(this.options.dir!, { recursive: true })
      appendFileSync(file, JSON.stringify({ record: jws, ...(known.salt !== undefined ? { payload: known.payload, salt: known.salt } : {}) }) + '\n')
    }
    return entry
  }

  /** Every record of a task, in the order recorded. */
  entries(taskId: string): LogEntry[] {
    return [...this.load(taskId)]
  }

  get(taskId: string, hash: MerkleHash): LogEntry | undefined {
    return this.load(taskId).find((e) => e.hash === hash)
  }

  /** The requests, responses and receipts between `a` and `b` in a task. */
  conversation(taskId: string, a: string, b: string): LogEntry[] {
    const parties = [a, b]
    return this.load(taskId).filter(
      (e) => CONVERSATION_KINDS.includes(e.claims.kind) && parties.includes(e.claims.iss) && parties.includes(e.claims.aud ?? '') && e.claims.iss !== e.claims.aud,
    )
  }

  /** The next sequence number of a conversation, or of `signer`'s entries. */
  nextSeq(taskId: string, a: string, b?: string): number {
    const entries = b === undefined ? this.load(taskId).filter((e) => e.claims.kind === 'entry' && e.claims.iss === a) : this.conversation(taskId, a, b)
    return entries.reduce((max, e) => Math.max(max, e.claims.seq ?? 0), 0) + 1
  }

  /** The last subtree root `server` signed for `client` in a task. */
  subtreeRoot(taskId: string, server: string, client: string): LogEntry | undefined {
    return this.load(taskId)
      .filter((e) => e.claims.kind === 'subtree-root' && e.claims.iss === server && e.claims.aud === client)
      .at(-1)
  }
}

function entryOf(record: string, claims: LogClaims, known: { payload?: unknown; salt?: string }): LogEntry {
  return {
    record,
    hash: leafHash(record),
    claims,
    ...(known.salt !== undefined ? { payload: known.payload, salt: known.salt } : {}),
  }
}

/** Signs an entry of the signer's own (a decision, a delegation...) with a salted payload hash, and records it. */
export async function recordEntry(
  actor: Actor,
  identifier: IIdentifier,
  log: TaskLog,
  input: { taskId: string; step: string; payload: unknown; seq?: number },
): Promise<LogEntry> {
  const salt = newSalt()
  const record = await signRecord(actor, identifier, {
    kind: 'entry',
    taskId: input.taskId,
    seq: input.seq ?? log.nextSeq(input.taskId, identifier.did),
    step: input.step,
    payloadHash: saltedHash(input.payload, salt),
  })
  return log.record(record, { payload: input.payload, salt })
}

// ---------------------------------------------------------------------------
// Trees
// ---------------------------------------------------------------------------

/** A tree of the log: its leaves in order, their hashes, its root and size. */
export interface LogTree {
  entries: LogEntry[]
  leaves: MerkleHash[]
  root: MerkleHash
  size: number
}

/** The leaves in tree order: by `seq`, then by leaf hash. */
export function orderLeaves(entries: readonly LogEntry[]): LogEntry[] {
  return [...entries].sort((a, b) => (a.claims.seq ?? 0) - (b.claims.seq ?? 0) || (a.hash < b.hash ? -1 : a.hash > b.hash ? 1 : 0))
}

export function treeOf(entries: readonly LogEntry[]): LogTree {
  const ordered = orderLeaves(entries)
  const leaves = ordered.map((e) => e.hash)
  return { entries: ordered, leaves, root: merkleRoot(leaves), size: leaves.length }
}

/** The tree of the conversation between a client and a server in a task. */
export function conversationTree(log: TaskLog, taskId: string, client: string, server: string): LogTree {
  return treeOf(log.conversation(taskId, client, server))
}

/**
 * The task tree of `owner`: its own entries, and the last subtree root each
 * server signed for it.
 */
export function taskTree(log: TaskLog, taskId: string, owner: string): LogTree {
  const entries = log.entries(taskId)
  const own = entries.filter((e) => e.claims.kind === 'entry' && e.claims.iss === owner)
  const servers = [...new Set(entries.filter((e) => e.claims.kind === 'subtree-root' && e.claims.aud === owner).map((e) => e.claims.iss))]
  const roots = servers.map((server) => log.subtreeRoot(taskId, server, owner)!)
  return treeOf([...own, ...roots])
}

/** The inclusion proof of a leaf of a tree. */
export function proveIn(tree: LogTree, hash: MerkleHash): InclusionProof {
  const index = tree.leaves.indexOf(hash)
  if (index < 0) throw new Error(`leaf ${hash} is not in the tree`)
  return inclusionProof(tree.leaves, index)
}

/** That a message of a conversation is in a task tree, through the server's subtree root. */
export interface NestedInclusionProof {
  /** From the leaf to the root of its conversation. */
  inner: InclusionProof
  /** The server's signed `subtree-root` leaf, which states that root and size. */
  subtreeRoot: string
  /** From the subtree-root leaf to the root of the task tree. */
  outer: InclusionProof
}

/**
 * The nested proof of a message of the conversation between `client` and
 * `server`, up to `client`'s task tree. The client's copy of the
 * conversation must be the one the server signed.
 */
export function proveNested(log: TaskLog, taskId: string, client: string, server: string, hash: MerkleHash): NestedInclusionProof {
  const subtreeRoot = log.subtreeRoot(taskId, server, client)
  if (!subtreeRoot) throw new Error(`no subtree root of ${server} in task ${taskId}`)
  const conversation = conversationTree(log, taskId, client, server)
  if (conversation.root !== subtreeRoot.claims.root || conversation.size !== subtreeRoot.claims.size) {
    throw new Error('this copy of the conversation is not the one the server signed')
  }
  return { inner: proveIn(conversation, hash), subtreeRoot: subtreeRoot.record, outer: proveIn(taskTree(log, taskId, client), subtreeRoot.hash) }
}

/**
 * The task root a nested proof leads to from a message (the signed record
 * itself), or why it leads nowhere. The subtree-root leaf is only read here:
 * who signed it, and with which key, is for the caller to check.
 */
export function nestedRootOf(record: string, proof: NestedInclusionProof): { ok: true; root: MerkleHash; subtree: LogClaims } | { ok: false; reason: string } {
  const subtree = readRecord(proof.subtreeRoot)
  if (subtree?.kind !== 'subtree-root') return { ok: false, reason: 'not a subtree root' }
  if (!verifyInclusion(record, proof.inner, subtree.root!) || proof.inner.size !== subtree.size) {
    return { ok: false, reason: 'the leaf is not in the conversation of the subtree root' }
  }
  const root = rootFromInclusionProof(proof.subtreeRoot, proof.outer)
  if (root === undefined) return { ok: false, reason: 'invalid proof from the subtree root' }
  return { ok: true, root, subtree }
}

/** Whether a nested proof leads from a message (the signed record itself) to `root`. */
export function verifyNestedInclusion(record: string, proof: NestedInclusionProof, root: MerkleHash): boolean {
  const result = nestedRootOf(record, proof)
  return result.ok && result.root === root
}

// ---------------------------------------------------------------------------
// Receipts and subtree roots
// ---------------------------------------------------------------------------

/** Signs the receipt of a message received (a leaf of a task): a `receipt` leaf naming it, addressed to its sender. */
export async function signReceipt(actor: Actor, identifier: IIdentifier, message: string): Promise<string> {
  const claims = readRecord(message)
  if (!claims || !(['request', 'response'] as RecordKind[]).includes(claims.kind)) throw new Error('only requests and responses get receipts')
  return signRecord(actor, identifier, {
    kind: 'receipt',
    aud: claims.iss,
    taskId: claims.taskId,
    seq: claims.seq!,
    step: claims.step!,
    of: leafHash(message),
  })
}

export interface VerifyReceiptOptions {
  /** Who must have signed it: the receiver of the message. */
  signer: string
  /** Who it must be addressed to: the sender of the message. */
  audience: string
  taskId: string
  /** The leaf hash of the message it must be a receipt of, or a test of it. */
  of: MerkleHash | ((hash: MerkleHash) => boolean)
}

/** Verifies a receipt: signed by `signer`, addressed to `audience`, in `taskId`, of the right message. */
export async function verifyReceipt(verifier: Actor, jws: string, options: VerifyReceiptOptions): Promise<RecordVerification> {
  const verified = await verifyRecord(verifier, jws, { kind: 'receipt', signer: options.signer })
  if (!verified.ok) return verified
  const { aud, taskId, of } = verified.claims
  const matches = typeof options.of === 'function' ? options.of(of!) : of === options.of
  if (aud !== options.audience || taskId !== options.taskId || !matches) {
    return { ok: false, reason: REASON.receiptInvalid, message: 'the receipt is not of a message of this conversation' }
  }
  return verified
}

/**
 * Signs the root of the conversation with `client` in a task (a
 * `subtree-root` leaf, addressed to the client) and records it.
 */
export async function signSubtreeRoot(actor: Actor, identifier: IIdentifier, log: TaskLog, taskId: string, client: string): Promise<LogEntry> {
  const tree = conversationTree(log, taskId, client, identifier.did)
  const seq = tree.entries.reduce((max, e) => Math.max(max, e.claims.seq ?? 0), 0) + 1
  const record = await signRecord(actor, identifier, { kind: 'subtree-root', aud: client, taskId, seq, step: 'subtree-root', root: tree.root, size: tree.size })
  return log.record(record)
}

export interface SubtreeRootCheck {
  ok: boolean
  /** `logs match`, or why not. */
  reason: string
  claims?: LogClaims
  /** The root and size of the client's own copy of the conversation. */
  ours: { root: MerkleHash; size: number }
}

/**
 * Checks, on the client side, the root a server signed for their
 * conversation: signed by the server, addressed to the client, in the task,
 * and equal to the root of the client's own copy of the conversation.
 * Reasons: `logs match`, `logs differ`, or why the record is invalid.
 */
export async function verifySubtreeRoot(
  verifier: Actor,
  jws: string,
  options: { server: string; client: string; taskId: string; log: TaskLog },
): Promise<SubtreeRootCheck> {
  const own = conversationTree(options.log, options.taskId, options.client, options.server)
  const ours = { root: own.root, size: own.size }
  const verified = await verifyRecord(verifier, jws, { kind: 'subtree-root', signer: options.server })
  if (!verified.ok) return { ok: false, reason: verified.reason, ours }
  const { claims } = verified
  if (claims.aud !== options.client || claims.taskId !== options.taskId) return { ok: false, reason: REASON.recordInvalid, claims, ours }
  if (claims.root !== own.root || claims.size !== own.size) return { ok: false, reason: REASON.logMismatch, claims, ours }
  return { ok: true, reason: REASON.logMatches, claims, ours }
}
