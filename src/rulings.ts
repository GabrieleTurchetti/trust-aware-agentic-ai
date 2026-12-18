/**
 * Rulings: the credential an arbiter signs, the rule it applies, and the
 * on-chain record of rulings, the `RulingRegistry` contract.
 *
 * After a dispute, the arbiter verifies the evidence (evidence.ts), applies a
 * deterministic rule ({@link overchargeV1}) and issues a `RulingCredential` to
 * the parties, off-chain: the agent, the issuer of its skill credential, the
 * skill, a commitment to the task, whether the agent was at fault, the rule
 * and references to the evidence. It then publishes here a record of it, on
 * behalf of its did:ethr identity: the same agent, issuer, skill, task
 * commitment and verdict, and the hash of the credential. The transaction
 * must come from the arbiter identity's current owner in the ERC-1056
 * registry; a record is written once per credential, and only that owner can
 * revoke it.
 *
 * What goes on chain, and in which form:
 *
 * - `skill` = keccak256 of the skill name, e.g. `keccak256("hotel-booking")`;
 * - `task` = keccak256(taskId ‖ salt), with a random 32-byte salt that stays
 *   in the off-chain evidence: the task id itself is never written, so the
 *   record cannot be linked to the task's anchor or log by anyone who does
 *   not hold the evidence;
 * - `rulingHash` = keccak256 of the ruling credential (its JWT string);
 * - the identities of the arbiter, the agent and the agent's issuer: public
 *   identities, which want to be found. Nothing about the user or the user's
 *   assistant, and no evidence.
 *
 * The contract does not judge arbiters: any identity can publish rulings as
 * itself. Each verifier decides how much a ruling counts, by its trust in the
 * ruling's arbiter (arbiters.ts): a ruling at fault multiplies the agent's
 * score by 1 − W_AGENT·t (trust.ts), for {@link RULING_WINDOW_MS}. A ruling
 * counts only through its record: the credential alone is not enough, and a
 * revoked record counts for nothing. Records are read from contract state,
 * never from event logs, which nodes may drop (EIP-4444).
 */
import type { CredentialStatusReference, IIdentifier, VerifiableCredential } from '@veramo/core-types'
import { decodeCredentialToObject, extractIssuer } from '@veramo/utils'
import { Contract, getAddress, hexlify, isAddress, isHexString, keccak256, type Provider, type Signer, solidityPackedKeccak256, toUtf8Bytes, ZeroAddress } from 'ethers'
import { randomBytes } from 'node:crypto'
import type { Actor } from './actor.js'
import { constraintValueError, formatMoney, type Money } from './constraints.js'
import { CREDENTIALS_CONTEXT, SKILL_CREDENTIAL_VALIDITY_MS } from './credentials.js'
import { didEthrAddress, ethereumAddressOf, ethereumSigner } from './identity.js'
import { roundScore, rulingFactor } from './trust.js'

/** Human-readable ABI of `contracts/RulingRegistry.sol`. */
export const RULING_REGISTRY_ABI = [
  'function registry() view returns (address)',
  'function publish(address arbiter, address agent, address issuer, bytes32 skill, bytes32 task, bytes32 rulingHash, bool agentAtFault)',
  'function revoke(bytes32 rulingHash)',
  'function getRuling(bytes32 rulingHash) view returns (tuple(address arbiter, address agent, address issuer, bytes32 skill, bytes32 task, bool agentAtFault, bool revoked, uint64 timestamp, uint64 blockNumber))',
  'function rulingsByAgent(address agent, bytes32 skill) view returns (bytes32[])',
  'function rulingsByIssuer(address issuer, bytes32 skill) view returns (bytes32[])',
  'event RulingPublished(bytes32 indexed rulingHash, address indexed arbiter, address indexed agent, address issuer, bytes32 skill, bytes32 task, bool agentAtFault)',
  'event RulingRevoked(bytes32 indexed rulingHash, address indexed arbiter, address owner)',
  'error NotIdentityOwner(address identity, address caller)',
  'error AlreadyPublished(bytes32 rulingHash)',
  'error UnknownRuling(bytes32 rulingHash)',
  'error AlreadyRevoked(bytes32 rulingHash)',
  'error EmptyRulingHash()',
]

export interface RulingRegistryLocation {
  chainId: number
  /** Address of the deployed `RulingRegistry` contract. */
  address: string
}

function requireBytes32(name: string, value: string): string {
  if (!isHexString(value, 32)) throw new Error(`${name} must be 0x followed by 64 hex digits, got ${value}`)
  return value.toLowerCase()
}

/** The ERC-1056 identity of a did:ethr, or an Ethereum address, checksummed. */
export function identityAddress(value: string): string {
  const address = value.startsWith('did:') ? didEthrAddress(value) : isAddress(value) ? getAddress(value) : undefined
  if (!address) throw new Error(`not an Ethereum address or a did:ethr: ${value}`)
  return address
}

/** How a skill is written on chain: keccak256 of its name. */
export function skillHash(skill: string): string {
  if (typeof skill !== 'string' || skill.length === 0) throw new Error('a skill name is a non-empty string')
  return keccak256(toUtf8Bytes(skill))
}

/** A fresh random 32-byte salt for a task commitment. It stays in the off-chain evidence. */
export function newTaskSalt(): string {
  return hexlify(randomBytes(32))
}

/** How a task is written on chain: keccak256(abi.encodePacked(taskId, salt)), never the task id itself. */
export function taskCommitment(taskId: string, salt: string): string {
  return solidityPackedKeccak256(['bytes32', 'bytes32'], [requireBytes32('taskId', taskId), requireBytes32('salt', salt)])
}

/** How a ruling credential is named on chain: keccak256 of its JWT string. */
export function rulingHashOf(jwt: string): string {
  if (typeof jwt !== 'string' || jwt.split('.').length !== 3) throw new Error('a ruling credential is a compact JWT')
  return keccak256(toUtf8Bytes(jwt))
}

export interface PublishRulingInput {
  /** The agent ruled about: its did:ethr or address. */
  agent: string
  /** The issuer of the agent's skill credential: its did:ethr or address. */
  issuer: string
  /** The skill name, e.g. `hotel-booking`. */
  skill: string
  /** {@link taskCommitment} of the task. */
  task: string
  /** {@link rulingHashOf} the ruling credential. */
  rulingHash: string
  agentAtFault: boolean
}

/** The outcome of a transaction on the registry. */
export interface RulingTransaction {
  rulingHash: string
  /** The arbiter identity the transaction was made for. */
  arbiter: string
  txHash: string
  blockNumber: number
  gasUsed: bigint
}

/**
 * Publishes the record of a ruling on behalf of the identifier's identity
 * (the arbiter). The transaction is signed by the identifier's controller
 * key, unless another `signer` is given (e.g. the new owner after an owner
 * change). It reverts if the signer does not own the identity, if the hash is
 * zero or if a record with this hash exists.
 */
export async function publishRuling(
  actor: Actor,
  identifier: IIdentifier,
  location: RulingRegistryLocation,
  input: PublishRulingInput,
  options: { signer?: Signer } = {},
): Promise<RulingTransaction> {
  const rulingHash = requireBytes32('rulingHash', input.rulingHash)
  const task = requireBytes32('task', input.task)
  const arbiter = didEthrAddress(identifier.did) ?? ethereumAddressOf(identifier)
  const contract = new Contract(location.address, RULING_REGISTRY_ABI, options.signer ?? ethereumSigner(actor, identifier))
  const tx = await contract.publish!(arbiter, identityAddress(input.agent), identityAddress(input.issuer), skillHash(input.skill), task, rulingHash, input.agentAtFault)
  const receipt = await tx.wait()
  return { rulingHash, arbiter, txHash: receipt.hash, blockNumber: receipt.blockNumber, gasUsed: receipt.gasUsed }
}

/** Revokes a ruling of the identifier's identity (the arbiter). Same signer rules as {@link publishRuling}. */
export async function revokeRuling(
  actor: Actor,
  identifier: IIdentifier,
  location: RulingRegistryLocation,
  rulingHash: string,
  options: { signer?: Signer } = {},
): Promise<RulingTransaction> {
  const hash = requireBytes32('rulingHash', rulingHash)
  const arbiter = didEthrAddress(identifier.did) ?? ethereumAddressOf(identifier)
  const contract = new Contract(location.address, RULING_REGISTRY_ABI, options.signer ?? ethereumSigner(actor, identifier))
  const tx = await contract.revoke!(hash)
  const receipt = await tx.wait()
  return { rulingHash: hash, arbiter, txHash: receipt.hash, blockNumber: receipt.blockNumber, gasUsed: receipt.gasUsed }
}

/** A ruling's record, as read from the contract's state. */
export interface RulingRecord {
  rulingHash: string
  /** Identities (checksummed addresses). */
  arbiter: string
  agent: string
  issuer: string
  /** keccak256 of the skill name. */
  skill: string
  /** The task commitment. */
  task: string
  agentAtFault: boolean
  revoked: boolean
  /** Block time of the publication, in seconds since the epoch. */
  timestamp: number
  blockNumber: number
}

type RawRuling = { arbiter: string; agent: string; issuer: string; skill: string; task: string; agentAtFault: boolean; revoked: boolean; timestamp: bigint; blockNumber: bigint }

function registryAt(provider: Provider, location: RulingRegistryLocation): Contract {
  return new Contract(location.address, RULING_REGISTRY_ABI, provider)
}

async function recordOf(contract: Contract, rulingHash: string): Promise<RulingRecord | undefined> {
  const raw = (await contract.getRuling!(rulingHash)) as RawRuling
  if (raw.arbiter === ZeroAddress) return undefined
  return {
    rulingHash,
    arbiter: getAddress(raw.arbiter),
    agent: getAddress(raw.agent),
    issuer: getAddress(raw.issuer),
    skill: raw.skill,
    task: raw.task,
    agentAtFault: raw.agentAtFault,
    revoked: raw.revoked,
    timestamp: Number(raw.timestamp),
    blockNumber: Number(raw.blockNumber),
  }
}

/** The record of a ruling; `undefined` when none has this hash. */
export async function readRuling(provider: Provider, location: RulingRegistryLocation, rulingHash: string): Promise<RulingRecord | undefined> {
  return recordOf(registryAt(provider, location), requireBytes32('rulingHash', rulingHash))
}

async function recordsOf(contract: Contract, hashes: readonly string[]): Promise<RulingRecord[]> {
  const records = await Promise.all(hashes.map((hash) => recordOf(contract, hash)))
  return records.filter((record): record is RulingRecord => record !== undefined)
}

/**
 * Every ruling about an agent for a skill, revoked ones included, in
 * publication order: what a verifier reads to score the agent (trust.ts).
 */
export async function rulingsByAgent(
  provider: Provider,
  location: RulingRegistryLocation,
  input: { agent: string; skill: string },
): Promise<RulingRecord[]> {
  const contract = registryAt(provider, location)
  const hashes = (await contract.rulingsByAgent!(identityAddress(input.agent), skillHash(input.skill))) as string[]
  return recordsOf(contract, [...hashes])
}

/**
 * Every ruling about the agents an issuer certified for a skill, in
 * publication order. For reporting only: rulings never change an issuer's
 * score, nor the scores of its other agents. An issuer answers for its agents
 * through its endorsers, who can read this record and withdraw their
 * endorsements.
 */
export async function rulingsForIssuer(
  provider: Provider,
  location: RulingRegistryLocation,
  input: { issuer: string; skill: string },
): Promise<RulingRecord[]> {
  const contract = registryAt(provider, location)
  const hashes = (await contract.rulingsByIssuer!(identityAddress(input.issuer), skillHash(input.skill))) as string[]
  return recordsOf(contract, [...hashes])
}

// ---------------------------------------------------------------------------
// The rulings against an agent, as a verifier counts them
// ---------------------------------------------------------------------------

/**
 * How long a ruling counts against an agent from its publication: 365 days,
 * the validity of a `SkillCredential`. One constant for both, so an agent
 * cannot outlast a ruling on the credential it was ruled under.
 */
export const RULING_WINDOW_MS = SKILL_CREDENTIAL_VALIDITY_MS

/**
 * How much the verifier trusts an arbiter, t ∈ [0, 1]: its Web of Trust
 * score, for the skill `arbitration`, of the issuer of the arbiter's
 * `SkillCredential` (arbiters.ts). 0 without a valid credential or without a
 * path.
 */
export interface ArbiterTrustResult {
  /** The arbiter identity (checksummed address). */
  arbiter: string
  t: number
  /** DID of the issuer of the arbitration credential that gives `t`. */
  issuer?: string
  /** Hash of that credential (`jwtHash`). */
  credential?: string
  /** Why `t` is 0, when it is. */
  reason?: string
}

export type ArbiterTrust = (arbiter: string) => Promise<ArbiterTrustResult>

/** A ruling that counts against the agent, as the decision record logs it. */
export interface CountedRuling {
  rulingHash: string
  /** The arbiter identity (checksummed address). */
  arbiter: string
  /** The verifier's trust in the arbiter. */
  t: number
  /** 1 − W_AGENT·t: what the ruling multiplies the agent's score by. */
  factor: number
  /** Block time of the publication, in ms since the epoch. */
  publishedAt: number
  /** Why `t` is 0, when it is: the ruling then changes nothing. */
  reason?: string
}

/** A ruling of the registry that does not count, and why. */
export interface IgnoredRuling {
  rulingHash: string
  arbiter: string
  reason: string
}

/** The rulings against an agent for a skill, as the verifier counts them now. */
export interface AgentRulings {
  /** Π(1 − W_AGENT·t) over `counted`: 1 when nothing counts. */
  factor: number
  counted: CountedRuling[]
  ignored: IgnoredRuling[]
}

/** Looks up the rulings against `agent` (DID or address) for `skill`. */
export type RulingSource = (agent: string, skill: string) => Promise<AgentRulings>

export interface RegistryRulingSourceOptions {
  /** The verifier's own connection to the chain. */
  provider: Provider
  location: RulingRegistryLocation
  /** The verifier's trust in each arbiter. */
  arbiterTrust: ArbiterTrust
  /** How long a ruling counts (default {@link RULING_WINDOW_MS}). */
  windowMs?: number
  /** Clock, for tests. */
  now?: () => number
}

/**
 * The rulings of the `RulingRegistry` against an agent for a skill. A ruling
 * counts when its record says the agent was at fault, is not revoked and is
 * at most `windowMs` old; it multiplies the agent's score by 1 − W_AGENT·t,
 * where t is the verifier's trust in its arbiter. Everything is read again at
 * each call, from contract state: nothing is cached between decisions, so a
 * ruling published or revoked counts, or stops counting, from the next one.
 */
export function registryRulingSource(options: RegistryRulingSourceOptions): RulingSource {
  const windowMs = options.windowMs ?? RULING_WINDOW_MS
  return async (agent, skill) => {
    const now = (options.now ?? Date.now)()
    const counted: CountedRuling[] = []
    const ignored: IgnoredRuling[] = []
    // One look-up per arbiter within this call only.
    const trust = new Map<string, Promise<ArbiterTrustResult>>()
    for (const record of await rulingsByAgent(options.provider, options.location, { agent, skill })) {
      const ignore = (reason: string) => ignored.push({ rulingHash: record.rulingHash, arbiter: record.arbiter, reason })
      const publishedAt = record.timestamp * 1000
      if (!record.agentAtFault) {
        ignore('the agent was not at fault')
      } else if (record.revoked) {
        ignore('revoked by its arbiter')
      } else if (now - publishedAt > windowMs) {
        ignore(`published more than ${Math.round(windowMs / 86_400_000)} days ago`)
      } else {
        let lookup = trust.get(record.arbiter)
        if (!lookup) {
          lookup = options.arbiterTrust(record.arbiter)
          trust.set(record.arbiter, lookup)
        }
        const { t, reason } = await lookup
        counted.push({
          rulingHash: record.rulingHash,
          arbiter: record.arbiter,
          t,
          factor: rulingFactor(t),
          publishedAt,
          ...(t === 0 && reason ? { reason } : {}),
        })
      }
    }
    return { factor: roundScore(counted.reduce((product, r) => product * r.factor, 1)), counted, ignored }
  }
}

// ---------------------------------------------------------------------------
// The ruling credential
// ---------------------------------------------------------------------------

export const RULING_CREDENTIAL_TYPE = 'RulingCredential'

/** What a ruling rests on, by reference: the evidence itself stays with the parties. */
export interface RulingEvidence {
  /** Leaf hashes of the messages of the task log the ruling rests on. */
  leaves: string[]
  /** Hashes of the signed receipts it rests on: receipts of the log, and the agent's bill. */
  receipts: string[]
  /** The block of the task's anchor, at which the arbiter checked the signers' keys. */
  anchorBlock: number
}

export interface RulingCredentialInput {
  /** DID of the arbiter, the credential's issuer; it must be managed by the issuing actor. */
  arbiter: string
  /** DID of the agent ruled about, the credential's subject. */
  agent: string
  /** DID of the issuer of the agent's skill credential. */
  issuer: string
  /** The skill the agent was engaged for. */
  skill: string
  /** {@link taskCommitment} of the task, never the task id. */
  task: string
  agentAtFault: boolean
  /** The id of the rule applied, e.g. {@link OVERCHARGE_RULE}. */
  rule: string
  evidence: RulingEvidence
  issuanceDate?: Date
  credentialStatus?: CredentialStatusReference
}

/**
 * Issues a `RulingCredential` signed by the arbiter's controller key. The
 * subject holds what the registry record holds, plus the rule and the
 * references to the evidence; nothing about the claimant:
 *
 * ```json
 * "credentialSubject": {
 *   "id": "<agent DID>", "issuer": "<DID of its skill credential's issuer>",
 *   "skill": "hotel-booking", "task": "0x<task commitment>", "agentAtFault": true,
 *   "rule": "overcharge-v1",
 *   "evidence": { "leaves": ["<leaf hash>"], "receipts": ["<hash>"], "anchorBlock": 21 }
 * }
 * ```
 */
export async function issueRulingCredential(arbiter: Actor, input: RulingCredentialInput): Promise<VerifiableCredential> {
  const errors = rulingSubjectErrors({ ...input, id: input.agent })
  if (errors.length > 0) throw new Error(`invalid ruling: ${errors.join('; ')}`)
  return arbiter.agent.createVerifiableCredential({
    credential: {
      '@context': [CREDENTIALS_CONTEXT],
      type: ['VerifiableCredential', RULING_CREDENTIAL_TYPE],
      issuer: { id: input.arbiter },
      issuanceDate: (input.issuanceDate ?? new Date()).toISOString(),
      credentialSubject: {
        id: input.agent,
        issuer: input.issuer,
        skill: input.skill,
        task: input.task.toLowerCase(),
        agentAtFault: input.agentAtFault,
        rule: input.rule,
        evidence: { leaves: [...input.evidence.leaves], receipts: [...input.evidence.receipts], anchorBlock: input.evidence.anchorBlock },
      },
      ...(input.credentialStatus ? { credentialStatus: input.credentialStatus } : {}),
    },
    proofFormat: 'jwt',
  })
}

/** A ruling, read from its credential. */
export interface Ruling {
  jwt: string
  /** DID of the arbiter that signed it. */
  arbiter: string
  agent: string
  issuer: string
  skill: string
  task: string
  agentAtFault: boolean
  rule: string
  evidence: RulingEvidence
  /** `nbf`, ms since the epoch. */
  issuedAt: number
}

const isDid = (value: unknown): value is string => typeof value === 'string' && value.startsWith('did:')
const isHashes = (value: unknown): value is string[] => Array.isArray(value) && value.every((v) => typeof v === 'string' && v.length > 0)

function rulingSubjectErrors(subject: Record<string, unknown>): string[] {
  const errors: string[] = []
  if (!isDid(subject.id)) errors.push('the agent must be a DID')
  if (!isDid(subject.issuer)) errors.push('the issuer must be a DID')
  if (typeof subject.skill !== 'string' || subject.skill.length === 0) errors.push('no skill')
  if (typeof subject.task !== 'string' || !isHexString(subject.task, 32)) errors.push('the task must be a 32-byte commitment')
  if (typeof subject.agentAtFault !== 'boolean') errors.push('agentAtFault must be a boolean')
  if (typeof subject.rule !== 'string' || subject.rule.length === 0) errors.push('no rule')
  const evidence = subject.evidence as Partial<RulingEvidence> | undefined
  if (
    typeof evidence !== 'object' ||
    evidence === null ||
    !isHashes(evidence.leaves) ||
    evidence.leaves.length === 0 ||
    !isHashes(evidence.receipts) ||
    typeof evidence.anchorBlock !== 'number' ||
    !Number.isSafeInteger(evidence.anchorBlock) ||
    evidence.anchorBlock < 0
  ) {
    errors.push('the evidence must reference leaves, receipts and an anchor block')
  }
  return errors
}

/**
 * Reads a ruling from its JWT, or explains why it is not a well-formed one.
 * The signature is not checked here: verify the credential first
 * (verification.ts), then compare it with its record
 * ({@link rulingRecordMismatches}).
 */
export function parseRulingCredential(jwt: string): { ok: true; ruling: Ruling } | { ok: false; reason: string } {
  let credential: VerifiableCredential
  try {
    credential = decodeCredentialToObject(jwt)
  } catch {
    return { ok: false, reason: 'not a credential' }
  }
  if (![credential.type].flat().includes(RULING_CREDENTIAL_TYPE)) return { ok: false, reason: 'not a ruling' }
  const subject = credential.credentialSubject as Record<string, unknown>
  const errors = rulingSubjectErrors(subject)
  if (errors.length > 0) return { ok: false, reason: errors.join('; ') }
  const evidence = subject.evidence as RulingEvidence
  return {
    ok: true,
    ruling: {
      jwt,
      arbiter: extractIssuer(credential, { removeParameters: true }),
      agent: subject.id as string,
      issuer: subject.issuer as string,
      skill: subject.skill as string,
      task: (subject.task as string).toLowerCase(),
      agentAtFault: subject.agentAtFault as boolean,
      rule: subject.rule as string,
      evidence: { leaves: [...evidence.leaves], receipts: [...evidence.receipts], anchorBlock: evidence.anchorBlock },
      issuedAt: new Date(credential.issuanceDate).getTime(),
    },
  }
}

/**
 * Where a ruling and a registry record disagree; empty when the record is
 * the record of this ruling: same hash, arbiter, agent, issuer, skill, task
 * and verdict. A ruling counts only through such a record, not revoked.
 */
export function rulingRecordMismatches(ruling: Ruling, record: RulingRecord): string[] {
  const same = (a: string, b: string) => {
    try {
      return identityAddress(a) === identityAddress(b)
    } catch {
      return false
    }
  }
  const mismatches: string[] = []
  if (record.rulingHash.toLowerCase() !== rulingHashOf(ruling.jwt)) mismatches.push('rulingHash')
  if (!same(ruling.arbiter, record.arbiter)) mismatches.push('arbiter')
  if (!same(ruling.agent, record.agent)) mismatches.push('agent')
  if (!same(ruling.issuer, record.issuer)) mismatches.push('issuer')
  if (skillHash(ruling.skill) !== record.skill.toLowerCase()) mismatches.push('skill')
  if (ruling.task !== record.task.toLowerCase()) mismatches.push('task')
  if (ruling.agentAtFault !== record.agentAtFault) mismatches.push('agentAtFault')
  return mismatches
}

// ---------------------------------------------------------------------------
// The rules
// ---------------------------------------------------------------------------

/** The id of the overcharge rule, as a ruling names it. */
export const OVERCHARGE_RULE = 'overcharge-v1'

export interface OverchargeInput {
  /** What the agent charged, from its own signed bill. */
  charged: Money
  /** The price pinned in the mandate the principal approved, for this booking. */
  approved: Money
  /** The price in the agent's signed confirmation of the booking. */
  confirmed: Money
}

/** What a rule decides; `decided` is false when the facts do not let it decide. */
export type RuleDecision = { decided: true; agentAtFault: boolean; reason: string } | { decided: false; reason: string }

const cents = (money: Money) => Math.round(money.amount * 100)

/**
 * The rule `overcharge-v1`, deterministic: the agent is at fault if the
 * amount it charged is higher than the price pinned both in the approved
 * mandate and in its own signed confirmation, that is higher than the lower
 * of the two. Amounts are compared in cents; in different currencies they
 * are not compared, and the rule does not decide.
 */
export function overchargeV1(input: OverchargeInput): RuleDecision {
  for (const [name, money] of Object.entries(input)) {
    const error = constraintValueError('money', money)
    if (error) return { decided: false, reason: `${name}: ${error}` }
  }
  const { charged, approved, confirmed } = input
  if (charged.currency !== approved.currency || charged.currency !== confirmed.currency) {
    return { decided: false, reason: `the amounts are in different currencies (${charged.currency}, ${approved.currency}, ${confirmed.currency})` }
  }
  const limit = cents(approved) <= cents(confirmed) ? approved : confirmed
  const atFault = cents(charged) > cents(limit)
  return {
    decided: true,
    agentAtFault: atFault,
    reason: atFault
      ? `charged ${formatMoney(charged)}, more than the ${formatMoney(limit)} pinned in the approved mandate (${formatMoney(approved)}) and in its signed confirmation (${formatMoney(confirmed)})`
      : `charged ${formatMoney(charged)}, not more than the ${formatMoney(limit)} pinned in the approved mandate (${formatMoney(approved)}) and in its signed confirmation (${formatMoney(confirmed)})`,
  }
}
