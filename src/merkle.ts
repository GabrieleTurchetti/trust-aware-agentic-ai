/**
 * Merkle trees as in RFC 9162 (Certificate Transparency 2.0, which keeps the
 * tree of RFC 6962), with SHA-256:
 *
 * - leaf hash: `SHA-256(0x00 ‖ leaf)`, here a leaf is the bytes of a compact JWS;
 * - internal node: `SHA-256(0x01 ‖ left ‖ right)`;
 * - the tree of n leaves splits at k, the largest power of two smaller than
 *   n: MTH(D[n]) = node(MTH(D[0:k]), MTH(D[k:n])); the empty tree hashes to
 *   SHA-256 of nothing.
 *
 * The two prefixes keep a leaf from passing for an internal node. For the
 * same reason the functions that check a proof take the leaf itself and hash
 * it: they never take a hash from the caller, which could be the hash of an
 * internal node.
 *
 * An inclusion proof (audit path) holds one hash per level, at most
 * ⌈log2 n⌉ hashes. Hashes are written `0x` + 64 hex digits, the form of a
 * Solidity `bytes32`, so a root can be anchored as it is (TaskAnchor.sol).
 *
 * This module is pure: it knows nothing of the chain, DIDs or the network.
 */
import { createHash } from 'node:crypto'

/** A SHA-256 hash in the tree: `0x` and 64 lower-case hex digits. */
export type MerkleHash = string

const HASH_PATTERN = /^0x[0-9a-f]{64}$/

export function isMerkleHash(value: unknown): value is MerkleHash {
  return typeof value === 'string' && HASH_PATTERN.test(value)
}

const LEAF_PREFIX = Buffer.from([0x00])
const NODE_PREFIX = Buffer.from([0x01])

const sha256 = (...parts: Uint8Array[]) => {
  const hash = createHash('sha256')
  for (const part of parts) hash.update(part)
  return hash.digest()
}

const toHex = (hash: Buffer): MerkleHash => `0x${hash.toString('hex')}`

function toBuffer(hash: MerkleHash): Buffer {
  if (!isMerkleHash(hash)) throw new Error(`not a Merkle hash: ${String(hash)}`)
  return Buffer.from(hash.slice(2), 'hex')
}

/** The hash of the empty tree. */
export const EMPTY_TREE_HASH: MerkleHash = toHex(sha256())

/** The leaf hash of some data, e.g. a compact JWS (its ASCII bytes). */
export function leafHash(data: string | Uint8Array): MerkleHash {
  return toHex(sha256(LEAF_PREFIX, typeof data === 'string' ? Buffer.from(data, 'utf8') : data))
}

/** The hash of an internal node. */
export function nodeHash(left: MerkleHash, right: MerkleHash): MerkleHash {
  return toHex(sha256(NODE_PREFIX, toBuffer(left), toBuffer(right)))
}

/** The largest power of two smaller than n (n ≥ 2). */
function split(n: number): number {
  let k = 1
  while (k * 2 < n) k *= 2
  return k
}

function mth(leaves: Buffer[], start: number, end: number): Buffer {
  const n = end - start
  if (n === 0) return sha256()
  if (n === 1) return leaves[start]!
  const k = split(n)
  return sha256(NODE_PREFIX, mth(leaves, start, start + k), mth(leaves, start + k, end))
}

function auditPath(index: number, leaves: Buffer[], start: number, end: number): Buffer[] {
  const n = end - start
  if (n <= 1) return []
  const k = split(n)
  return index < k
    ? [...auditPath(index, leaves, start, start + k), mth(leaves, start + k, end)]
    : [...auditPath(index - k, leaves, start + k, end), mth(leaves, start, start + k)]
}

/** The root of the tree whose leaves have these hashes, in this order. */
export function merkleRoot(leaves: readonly MerkleHash[]): MerkleHash {
  return toHex(mth(leaves.map(toBuffer), 0, leaves.length))
}

/** That a leaf is in a tree: its index, the size of the tree, and the audit path. */
export interface InclusionProof {
  /** Index of the leaf, from 0. */
  index: number
  /** Number of leaves of the tree. */
  size: number
  /** The sibling hashes, from the leaf up. */
  path: MerkleHash[]
}

/** The inclusion proof of the leaf at `index` (RFC 9162, 2.1.3.1). */
export function inclusionProof(leaves: readonly MerkleHash[], index: number): InclusionProof {
  if (!Number.isInteger(index) || index < 0 || index >= leaves.length) {
    throw new Error(`no leaf ${index} in a tree of ${leaves.length}`)
  }
  return { index, size: leaves.length, path: auditPath(index, leaves.map(toBuffer), 0, leaves.length).map(toHex) }
}

/**
 * The root a proof leads to from a leaf (RFC 9162, 2.1.3.2), or `undefined`
 * when the proof cannot be right for a tree of its size: an index out of
 * range, or a path of the wrong length. `leaf` is the leaf itself, e.g. a
 * compact JWS, not its hash.
 */
export function rootFromInclusionProof(leaf: string | Uint8Array, proof: InclusionProof): MerkleHash | undefined {
  const { index, size, path } = proof
  if (!Number.isSafeInteger(index) || !Number.isSafeInteger(size) || index < 0 || index >= size) return undefined
  if (!Array.isArray(path) || !path.every(isMerkleHash)) return undefined
  let fn = index
  let sn = size - 1
  let r = toBuffer(leafHash(leaf))
  for (const p of path) {
    if (sn === 0) return undefined
    if (fn % 2 === 1 || fn === sn) {
      r = sha256(NODE_PREFIX, toBuffer(p), r)
      if (fn % 2 === 0) {
        while (fn % 2 === 0 && fn !== 0) {
          fn = Math.floor(fn / 2)
          sn = Math.floor(sn / 2)
        }
      }
    } else {
      r = sha256(NODE_PREFIX, r, toBuffer(p))
    }
    fn = Math.floor(fn / 2)
    sn = Math.floor(sn / 2)
  }
  return sn === 0 ? toHex(r) : undefined
}

/** Whether `proof` shows that `leaf` (the leaf itself, not its hash) is in the tree whose root is `root`. */
export function verifyInclusion(leaf: string | Uint8Array, proof: InclusionProof, root: MerkleHash): boolean {
  return rootFromInclusionProof(leaf, proof) === root
}
