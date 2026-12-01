/**
 * On-chain credential status (revocation).
 *
 * The `StatusList` contract keeps one bitstring per issuer, keyed by the
 * issuer's ERC-1056 *identity*: the Ethereum address its did:ethr names. Only
 * the current owner of the identity in the registry can change its bits, so
 * the list survives an owner change (a key rotation): the new owner keeps
 * revoking in the same list, and verifiers keep reading it. The same list
 * serves every kind of credential an issuer signs: skill credentials,
 * delegations, endorsements.
 *
 * A credential points to its bit with a `credentialStatus` entry:
 *
 * ```json
 * {
 *   "id": "eip155:31337:0x<contract>/0x<issuer identity>/3",
 *   "type": "EthereumStatusListEntry",
 *   "statusPurpose": "revocation",
 *   "statusListIndex": "3",
 *   "statusListContract": "eip155:31337:0x<contract>"
 * }
 * ```
 *
 * A verifier never trusts the address written in the entry: it derives the
 * identity from the issuer's DID, so only the owner of that DID can flip the
 * bit of a credential it issued.
 */
import type { CredentialStatusReference, DIDDocument, IIdentifier, VerifiableCredential } from '@veramo/core-types'
import { getEthereumAddress } from '@veramo/utils'
import { Contract, getAddress, type Provider, type Signer } from 'ethers'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { Actor } from './actor.js'
import { didEthrAddress, ethereumAddressOf, ethereumSigner } from './identity.js'
import type { StatusChecker } from './verification.js'

export const STATUS_ENTRY_TYPE = 'EthereumStatusListEntry'
export const STATUS_PURPOSE_REVOCATION = 'revocation'

/** Human-readable ABI of `contracts/StatusList.sol`. */
export const STATUS_LIST_ABI = [
  'function registry() view returns (address)',
  'function setStatus(address identity, uint256 index, bool value)',
  'function getStatus(address identity, uint256 index) view returns (bool)',
  'function getWord(address identity, uint256 word) view returns (uint256)',
  'event StatusChanged(address indexed identity, uint256 indexed index, bool value, address owner)',
  'error NotIdentityOwner(address identity, address caller)',
]

export interface StatusListLocation {
  chainId: number
  /** Address of the deployed `StatusList` contract. */
  address: string
}

/** CAIP-10 style identifier of the contract: `eip155:<chainId>:<address>`. */
export function statusListId(location: StatusListLocation): string {
  return `eip155:${location.chainId}:${getAddress(location.address)}`
}

export function parseStatusListId(id: unknown): StatusListLocation {
  const match = typeof id === 'string' ? /^eip155:(\d+):(0x[0-9a-fA-F]{40})$/.exec(id) : null
  if (!match) throw new Error(`invalid statusListContract reference: ${String(id)}`)
  return { chainId: Number(match[1]), address: getAddress(match[2]!) }
}

/** Builds the `credentialStatus` entry for bit `index` of `identity`'s list. */
export function statusEntry(
  location: StatusListLocation,
  identity: string,
  index: number,
  statusPurpose = STATUS_PURPOSE_REVOCATION,
): CredentialStatusReference {
  if (!Number.isInteger(index) || index < 0) throw new Error(`invalid status list index: ${index}`)
  const contract = statusListId(location)
  return {
    id: `${contract}/${getAddress(identity)}/${index}`,
    type: STATUS_ENTRY_TYPE,
    statusPurpose,
    statusListIndex: String(index),
    statusListContract: contract,
  }
}

/** Reads one bit of an identity's list. */
export async function readStatusBit(
  provider: Provider,
  location: StatusListLocation,
  identity: string,
  index: number,
): Promise<boolean> {
  const contract = new Contract(location.address, STATUS_LIST_ABI, provider)
  return Boolean(await contract.getStatus!(identity, index))
}

/**
 * The Ethereum address that currently controls a did:ethr, taken from its
 * resolved document (`blockchainAccountId` of the `#controller` verification
 * method). After an owner change this is the new owner, not the identity:
 * status lists are keyed by the identity, see {@link statusIdentityOf}.
 */
export function controllerAddressOf(document: DIDDocument): string | undefined {
  const methods = document.verificationMethod ?? []
  const controller = methods.find((vm) => vm.id.endsWith('#controller')) ?? methods[0]
  if (!controller) return undefined
  const address = getEthereumAddress(controller)
  return address ? getAddress(address) : undefined
}

/**
 * The ERC-1056 identity whose status list holds the credentials an issuer
 * signs: the address its did:ethr names. `undefined` for any other DID.
 */
export function statusIdentityOf(did: string): string | undefined {
  return didEthrAddress(did)
}

/** The outcome of a status transaction. */
export interface StatusTransaction {
  txHash: string
  blockNumber: number
  gasUsed: bigint
}

export interface StatusListIssuerOptions {
  /** First index handed out when nothing was allocated before (default 1). */
  firstIndex?: number
  /**
   * JSON file where the next free index is kept, so that indexes are never
   * reused across processes and runs. Without it, indexes live in memory.
   */
  stateFile?: string
  /**
   * Signs the status transactions instead of the identifier's controller key,
   * e.g. the new owner after an owner change of the issuer's identity.
   */
  signer?: Signer
}

/**
 * The issuer side of the status list: allocates indexes for new credentials
 * and flips bits of its identity's list with transactions signed by the
 * identity's owner, by default the controller key in the issuer's key
 * management system.
 */
export class StatusListIssuer {
  /** The issuer's ERC-1056 identity, which keys its list. */
  readonly issuerAddress: string
  private nextIndex: number
  private readonly stateFile: string | undefined
  private readonly signer: Signer | undefined

  constructor(
    private readonly actor: Actor,
    readonly identifier: IIdentifier,
    readonly location: StatusListLocation,
    options: StatusListIssuerOptions = {},
  ) {
    this.issuerAddress = statusIdentityOf(identifier.did) ?? ethereumAddressOf(identifier)
    this.stateFile = options.stateFile
    this.signer = options.signer
    this.nextIndex = options.firstIndex ?? 1
    if (this.stateFile && existsSync(this.stateFile)) {
      const state = JSON.parse(readFileSync(this.stateFile, 'utf8')) as { nextIndex?: unknown }
      if (typeof state.nextIndex === 'number' && Number.isInteger(state.nextIndex) && state.nextIndex >= 0) {
        this.nextIndex = state.nextIndex
      }
    }
  }

  /** Reserves the next free index of this issuer's list. */
  allocateIndex(): number {
    const index = this.nextIndex++
    if (this.stateFile) {
      mkdirSync(dirname(this.stateFile), { recursive: true })
      writeFileSync(this.stateFile, JSON.stringify({ nextIndex: this.nextIndex }) + '\n')
    }
    return index
  }

  /** The `credentialStatus` entry to put in a credential with the given index. */
  entry(index: number): CredentialStatusReference {
    return statusEntry(this.location, this.issuerAddress, index)
  }

  /** Sets bit `index` (true = revoked). Resolves once the transaction is mined. */
  async setStatus(index: number, revoked: boolean): Promise<StatusTransaction> {
    const signer = this.signer ?? ethereumSigner(this.actor, this.identifier)
    const contract = new Contract(this.location.address, STATUS_LIST_ABI, signer)
    const tx = await contract.setStatus!(this.issuerAddress, index, revoked)
    const receipt = await tx.wait()
    return { txHash: receipt.hash, blockNumber: receipt.blockNumber, gasUsed: receipt.gasUsed }
  }

  revoke(index: number): Promise<StatusTransaction> {
    return this.setStatus(index, true)
  }

  isRevoked(index: number): Promise<boolean> {
    return readStatusBit(this.actor.provider, this.location, this.issuerAddress, index)
  }
}

/**
 * The verifier side: a {@link StatusChecker} that reads the bit referenced by
 * `credentialStatus` from the chain the verifier is connected to, in the list
 * of the identity named by the issuer's DID.
 */
export function createStatusChecker(options: { provider: Provider; chainId: number }): StatusChecker {
  return async (credential: VerifiableCredential, issuerDocument: DIDDocument) => {
    const status = credential.credentialStatus
    if (!status) return { revoked: false }
    if (status.type !== STATUS_ENTRY_TYPE) {
      throw new Error(`unsupported credentialStatus type: ${status.type}`)
    }
    const location = parseStatusListId(status.statusListContract)
    if (location.chainId !== options.chainId) {
      throw new Error(`status list is on chain ${location.chainId}, verifier is connected to chain ${options.chainId}`)
    }
    const index = Number(status.statusListIndex)
    if (!Number.isInteger(index) || index < 0) {
      throw new Error(`invalid statusListIndex: ${status.statusListIndex}`)
    }
    const identity = statusIdentityOf(issuerDocument.id)
    if (!identity) throw new Error(`issuer document ${issuerDocument.id} has no Ethereum address`)
    const revoked = await readStatusBit(options.provider, location, identity, index)
    return {
      revoked,
      details: { statusListContract: status.statusListContract, statusListIndex: index, issuerAddress: identity },
    }
  }
}
