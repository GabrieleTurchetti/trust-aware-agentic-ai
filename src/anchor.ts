/**
 * Anchoring task roots on-chain with the `TaskAnchor` contract.
 *
 * At the end of a task the coordinator writes the Merkle root of the task's
 * signed log, once per task, on behalf of its did:ethr identity: the
 * transaction must come from the identity's current owner in the ERC-1056
 * registry. The anchor gives the root a trusted block number and time; the
 * log, its leaves and the co-signatures stay off-chain.
 *
 * Task ids and roots are 32-byte values written as `0x` + 64 hex digits.
 */
import type { IIdentifier } from '@veramo/core-types'
import { Contract, getAddress, hexlify, Interface, isAddress, isHexString, type Provider, type Signer, ZeroHash } from 'ethers'
import { randomBytes } from 'node:crypto'
import type { Actor } from './actor.js'
import { didEthrAddress, ethereumAddressOf, ethereumSigner } from './identity.js'
import { RULING_REGISTRY_ABI } from './rulings.js'
import { STATUS_LIST_ABI } from './status.js'

/** Human-readable ABI of `contracts/TaskAnchor.sol`. */
export const TASK_ANCHOR_ABI = [
  'function registry() view returns (address)',
  'function anchor(bytes32 taskId, bytes32 root, address identity)',
  'function getAnchor(address identity, bytes32 taskId) view returns (bytes32 root, uint64 blockNumber, uint64 timestamp)',
  'event TaskAnchored(bytes32 indexed taskId, bytes32 root, address indexed identity, address owner)',
  'error NotIdentityOwner(address identity, address caller)',
  'error AlreadyAnchored(address identity, bytes32 taskId)',
  'error EmptyRoot()',
]

export interface TaskAnchorLocation {
  chainId: number
  /** Address of the deployed `TaskAnchor` contract. */
  address: string
}

/** `true` for a `0x`-prefixed 32-byte hex string. */
export function isBytes32(value: unknown): value is string {
  return typeof value === 'string' && isHexString(value, 32)
}

/** A fresh, unpredictable task id. */
export function randomTaskId(): string {
  return hexlify(randomBytes(32))
}

function requireBytes32(name: string, value: string): string {
  if (!isBytes32(value)) throw new Error(`${name} must be 0x followed by 64 hex digits, got ${value}`)
  return value.toLowerCase()
}

/** The custom errors of the library's contracts, to decode the data of a revert. */
const CONTRACT_ERRORS = new Interface([
  ...new Set([...TASK_ANCHOR_ABI, ...STATUS_LIST_ABI, ...RULING_REGISTRY_ABI].filter((f) => f.startsWith('error '))),
])

/**
 * The name of the custom error a reverted contract call reports, e.g.
 * `AlreadyAnchored`, if any. ethers decodes it only for some calls; for a
 * revert during gas estimation it leaves the raw data, decoded here against
 * the errors of `StatusList`, `TaskAnchor` and `RulingRegistry`.
 */
export function revertReason(error: unknown): string | undefined {
  const e = error as { revert?: { name?: unknown }; reason?: unknown; data?: unknown } | undefined
  if (typeof e?.revert?.name === 'string') return e.revert.name
  if (typeof e?.data === 'string' && isHexString(e.data) && e.data.length >= 10) {
    try {
      const decoded = CONTRACT_ERRORS.parseError(e.data)
      if (decoded) return decoded.name
    } catch {
      // Not one of the library's errors.
    }
  }
  return typeof e?.reason === 'string' ? e.reason : undefined
}

export interface AnchorInput {
  /** 32-byte task id. */
  taskId: string
  /** 32-byte Merkle root of the task's log. */
  root: string
}

export interface AnchorTransaction extends AnchorInput {
  /** The ERC-1056 identity the root was anchored for. */
  identity: string
  txHash: string
  blockNumber: number
  gasUsed: bigint
}

/**
 * Anchors `root` for `taskId` on behalf of the identifier's identity. The
 * transaction is signed by the identifier's controller key, through the
 * actor's key management system, unless another `signer` is given (e.g. the
 * new owner after an owner change). It reverts if the signer does not own the
 * identity, if the root is zero or if the task already has an anchor.
 */
export async function anchorTaskRoot(
  actor: Actor,
  identifier: IIdentifier,
  location: TaskAnchorLocation,
  input: AnchorInput,
  options: { signer?: Signer } = {},
): Promise<AnchorTransaction> {
  const taskId = requireBytes32('taskId', input.taskId)
  const root = requireBytes32('root', input.root)
  const identity = didEthrAddress(identifier.did) ?? ethereumAddressOf(identifier)
  const contract = new Contract(location.address, TASK_ANCHOR_ABI, options.signer ?? ethereumSigner(actor, identifier))
  const tx = await contract.anchor!(taskId, root, identity)
  const receipt = await tx.wait()
  return { taskId, root, identity, txHash: receipt.hash, blockNumber: receipt.blockNumber, gasUsed: receipt.gasUsed }
}

export interface TaskAnchorRecord {
  taskId: string
  root: string
  /** The identity the root was anchored for. */
  identity: string
  blockNumber: number
  /** Block time, in seconds since the epoch. */
  timestamp: number
}

/**
 * The anchor an identity wrote for a task, read from the chain; `undefined`
 * when it wrote none. `identity` is an Ethereum address or a did:ethr: a
 * verifier reads the anchor of the identity it expects (the coordinator of
 * the task), so nobody else's anchor can pass for it.
 */
export async function readTaskAnchor(
  provider: Provider,
  location: TaskAnchorLocation,
  input: { identity: string; taskId: string },
): Promise<TaskAnchorRecord | undefined> {
  const id = requireBytes32('taskId', input.taskId)
  const identity = input.identity.startsWith('did:') ? didEthrAddress(input.identity) : isAddress(input.identity) ? getAddress(input.identity) : undefined
  if (!identity) throw new Error(`not an Ethereum address or a did:ethr: ${input.identity}`)
  const contract = new Contract(location.address, TASK_ANCHOR_ABI, provider)
  const [root, blockNumber, timestamp] = (await contract.getAnchor!(identity, id)) as [string, bigint, bigint]
  if (root === ZeroHash) return undefined
  return { taskId: id, root, identity, blockNumber: Number(blockNumber), timestamp: Number(timestamp) }
}
