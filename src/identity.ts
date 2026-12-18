/**
 * DID creation, DID document updates and resolution.
 */
import type { DIDDocument, IIdentifier, IKey, IService } from '@veramo/core-types'
import { KmsEthereumSigner } from '@veramo/did-provider-ethr'
import { computeAddress, getAddress, HDNodeWallet, isHexString, type Signer } from 'ethers'
import { type Actor, ethrProviderName } from './actor.js'
import { HARDHAT_CHAIN_ID } from './chain.js'

/**
 * Hardhat's default development mnemonic. It is public: the keys derived
 * from it belong to everybody and must never be used outside a local chain.
 */
export const HARDHAT_MNEMONIC = 'test test test test test test test test test test test junk'
/** BIP-44 path of Hardhat's development accounts, without the account index. */
export const HARDHAT_DERIVATION_PATH = "m/44'/60'/0'/0"

/** A Hardhat development account: a well-known key pair, for local chains only. */
export interface DevelopmentAccount {
  index: number
  address: string
  /** `0x` + 32-byte private key. */
  privateKey: string
  /** `0x` + compressed public key (33 bytes). */
  publicKey: string
}

let hardhatRoot: HDNodeWallet | undefined

/**
 * Hardhat development account `index` (#0 is the deployer), derived from
 * {@link HARDHAT_MNEMONIC}. The local Hardhat node funds the first 20 accounts.
 */
export function hardhatAccount(index: number): DevelopmentAccount {
  if (!Number.isInteger(index) || index < 0 || index >= 2 ** 31) throw new Error(`invalid account index: ${index}`)
  // Deriving the seed from the mnemonic is slow (PBKDF2): derive the path once.
  hardhatRoot ??= HDNodeWallet.fromPhrase(HARDHAT_MNEMONIC, undefined, HARDHAT_DERIVATION_PATH)
  const wallet = hardhatRoot.deriveChild(index)
  return { index, address: wallet.address, privateKey: wallet.privateKey, publicKey: wallet.signingKey.compressedPublicKey }
}

/** How many development accounts {@link isHardhatDevelopmentKey} recognizes: #0 to #99. */
export const RECOGNIZED_DEVELOPMENT_ACCOUNTS = 100

let developmentAccounts: { keys: Set<string>; addresses: Set<string> } | undefined

function recognizedDevelopmentAccounts(): { keys: Set<string>; addresses: Set<string> } {
  if (!developmentAccounts) {
    const accounts = Array.from({ length: RECOGNIZED_DEVELOPMENT_ACCOUNTS }, (_, i) => hardhatAccount(i))
    developmentAccounts = {
      keys: new Set(accounts.map((account) => account.privateKey.toLowerCase())),
      addresses: new Set(accounts.map((account) => account.address)),
    }
  }
  return developmentAccounts
}

/** `true` for the private key of one of the first {@link RECOGNIZED_DEVELOPMENT_ACCOUNTS} Hardhat development accounts. */
export function isHardhatDevelopmentKey(privateKey: string): boolean {
  return recognizedDevelopmentAccounts().keys.has(privateKey.toLowerCase())
}

/**
 * Refuses a chain other than the local Hardhat chain (31337) for keys derived
 * from Hardhat's public mnemonic: anybody can derive them.
 */
export function assertDevelopmentChain(chainId: number): void {
  if (chainId !== HARDHAT_CHAIN_ID) {
    throw new Error(
      `keys derived from Hardhat's public mnemonic are refused on chain ${chainId}: they are for the local chain (${HARDHAT_CHAIN_ID}) only`,
    )
  }
}

export interface CreateIdentityOptions {
  alias?: string
  /**
   * Imports this `0x`-prefixed secp256k1 private key instead of generating
   * one, e.g. a Hardhat development account: the DID is then the same at
   * every run.
   */
  privateKey?: string
}

/**
 * Creates a `did:ethr:<network>:0x<compressed public key>` controlled by the
 * actor. The secp256k1 key pair is generated inside the actor's own key
 * management system and never leaves it, unless a private key is given to
 * import. Creation is free: an ERC-1056 identity exists implicitly, the
 * registry is only written to when the document changes (keys, services,
 * owner). A key of a Hardhat development account is refused unless the
 * actor's network is the local chain (chain id 31337).
 */
export async function createIdentity(actor: Actor, options: CreateIdentityOptions = {}): Promise<IIdentifier> {
  const { privateKey } = options
  if (privateKey !== undefined && !isHexString(privateKey, 32)) throw new Error('the private key must be 0x followed by 64 hex digits')
  if (privateKey !== undefined && isHardhatDevelopmentKey(privateKey)) assertDevelopmentChain(actor.ethr.chainId)
  return actor.agent.didManagerCreate({
    provider: ethrProviderName(actor.ethr.name),
    alias: options.alias,
    options: { network: actor.ethr.name, ...(privateKey ? { key: { privateKeyHex: privateKey.slice(2) } } : {}) },
  })
}

/** The key that controls the identifier (signs credentials, presentations and registry transactions). */
export function controllerKey(identifier: IIdentifier): IKey {
  const key = identifier.keys.find((k) => k.kid === identifier.controllerKeyId) ?? identifier.keys[0]
  if (!key) throw new Error(`identifier ${identifier.did} has no keys`)
  return key
}

/** Ethereum address of a did:ethr identifier, derived from its controller key. */
export function ethereumAddressOf(identifier: IIdentifier): string {
  const key = controllerKey(identifier)
  if (key.type !== 'Secp256k1') {
    throw new Error(`identifier ${identifier.did} is not controlled by a secp256k1 key`)
  }
  return computeAddress('0x' + key.publicKeyHex)
}

/**
 * An ethers `Signer` for the identifier's controller key: transactions are
 * signed inside the actor's key management system, and sent through the
 * actor's own chain connection. The controller address pays for them.
 * Refuses a key derived from Hardhat's public mnemonic unless the actor's
 * chain is the local one (31337), whoever imported it.
 */
export function ethereumSigner(actor: Actor, identifier: IIdentifier): Signer {
  if (recognizedDevelopmentAccounts().addresses.has(ethereumAddressOf(identifier))) assertDevelopmentChain(actor.ethr.chainId)
  return new KmsEthereumSigner(controllerKey(identifier), { agent: actor.agent }, actor.provider)
}

/**
 * The Ethereum address a did:ethr string stands for, i.e. the ERC-1056
 * identity: the address itself (`did:ethr:<net>:0x<40 hex>`) or the address
 * of the public key (`did:ethr:<net>:0x<66 hex>`). `undefined` for any other DID.
 */
export function didEthrAddress(did: string): string | undefined {
  const match = /^did:ethr:(?:[^:]+:)?(0x[0-9a-fA-F]{40}|0x0[23][0-9a-fA-F]{64})$/.exec(did)
  if (!match) return undefined
  const id = match[1]!
  return id.length === 42 ? getAddress(id) : computeAddress(id)
}

export interface AddServiceOptions {
  /** Validity of the registry attribute, in seconds (default: one year). */
  ttl?: number
}

/**
 * Adds a service endpoint to a did:ethr document. This sends a `setAttribute`
 * transaction to the ERC-1056 registry, signed by the actor's controller key
 * through its key management system, so the controller address needs some ETH.
 * Returns the transaction hash once the transaction is mined.
 */
export async function addServiceEndpoint(
  actor: Actor,
  did: string,
  service: IService,
  options: AddServiceOptions = {},
): Promise<string> {
  const result: unknown = await actor.agent.didManagerAddService({
    did,
    service,
    options: { ttl: options.ttl ?? 365 * 24 * 3600 },
  })
  if (typeof result === 'string') return result
  if (result && typeof result === 'object' && 'hash' in result) return String((result as { hash: unknown }).hash)
  return String(result)
}

/**
 * Resolves a did:ethr as it was at block `blockNumber`, from the history of
 * the ERC-1056 registry (`versionId`): which keys and services it listed
 * then. A signature made before an anchor at that block is checked against
 * this document, so a later key rotation does not invalidate it.
 */
export async function resolveDidDocumentAt(actor: Actor, did: string, blockNumber: number): Promise<DIDDocument> {
  if (!Number.isInteger(blockNumber) || blockNumber < 0) throw new Error(`invalid block number: ${blockNumber}`)
  if (did.includes('?') || did.includes('#')) throw new Error(`expected a DID without query or fragment: ${did}`)
  return resolveDidDocument(actor, `${did}?versionId=${blockNumber}`)
}

/** Resolves a DID through the actor's own resolver and returns the document, or throws. */
export async function resolveDidDocument(actor: Actor, did: string): Promise<DIDDocument> {
  const result = await actor.agent.resolveDid({ didUrl: did })
  const { error, message } = result.didResolutionMetadata ?? {}
  if (error || !result.didDocument) {
    throw new Error(`cannot resolve ${did}: ${error ?? 'no document'}${message ? ` (${message})` : ''}`)
  }
  return result.didDocument
}
