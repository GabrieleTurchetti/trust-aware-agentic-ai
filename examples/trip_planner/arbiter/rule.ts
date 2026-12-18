/**
 * The arbiter's decision on a dispute, under the rule `overcharge-v1`.
 *
 * The claimant files a dispute: its claim and the evidence. The arbiter trusts
 * none of it blindly. It verifies, with the signers' DID documents at the
 * block of the task's anchor:
 *
 * 1. the agent's signed confirmation of the booking, proven in the anchored
 *    task root (evidence.ts in the library: the root read from the chain,
 *    every signature, the payload, the inclusion proof, the agent's
 *    co-signature);
 * 2. the booking request it answers (its `inReplyTo`), signed by the
 *    coordinator, with its payload: the action, the offer and the price
 *    pinned for this booking (`maxAmount`, what the chain authorized);
 * 3. the agent's receipt of that request: the agent received exactly it;
 * 4. the delegations the request was made under, bound to it by hash (the
 *    request names D1, D1 names its root): the root is signed by the
 *    claimant, and the chain names this arbiter, which the root lists.
 *    Without that, the arbiter has no jurisdiction. When the root is the
 *    claimant's approval of a plan (D0′, `terms.narrows`), the price she
 *    approved is its `maxAmount`, signed by her, and its offer the one
 *    confirmed;
 * 5. the agent's bill, signed with its key, for the booking of the
 *    confirmation, and the skill credential it carries: the skill the agent
 *    was engaged for and the issuer that certified it come from there, not
 *    from the claimant.
 *
 * Then the rule decides, deterministically ({@link overchargeV1}): the agent
 * is at fault if it charged more than the price approved (in the claimant's
 * approval of the plan, or else in the request under her mandate) and in its
 * own signed confirmation. The ruling is a
 * `RulingCredential`, revocable through the arbiter's status list, which
 * references the evidence by hash. The arbiter publishes its record in the
 * RulingRegistry: the agent, the issuer, the skill, a salted commitment to the
 * task, the hash of the credential and the verdict. Only the record makes the
 * ruling count in the agents' scores.
 */
import path from 'node:path'
import {
  chainArbiter,
  constraintValueError,
  createStatusChecker,
  credentialFromJwt,
  credentialJwt,
  type Delegation,
  type EvidenceBundle,
  type EvidenceVerification,
  formatMoney,
  issueRulingCredential,
  jwtHash,
  leafHash,
  type Money,
  OVERCHARGE_RULE,
  overchargeV1,
  parseDelegation,
  publishRuling,
  resolveDidDocumentAt,
  rulingHashOf,
  type RulingTransaction,
  saltedHash,
  SKILL_CREDENTIAL_TYPE,
  StatusListIssuer,
  taskCommitment,
  verifyCredential,
  verifyEvidence,
  verifyRecord,
} from 'trust-aware-agentic-ai'
import { jsonObjectOf } from '../agents/agent.js'
import { verifyBill } from '../agents/bill.js'
import type { WorldActor } from '../world/actors.js'
import { type Action, ACTIONS, SKILL_ACTION } from '../world/actions.js'
import type { Deployment } from '../world/deployment.js'

/** What the claimant says. */
export interface DisputeClaim {
  /** DID of the claimant: the principal of the mandate. */
  claimant: string
  /** DID of the agent the claim is against. */
  respondent: string
  taskId: string
  /** The random salt of the task commitment written on chain: keccak256(taskId ‖ salt). */
  taskSalt: string
  statement: string
}

/** A signed message of the task log, with the payload and salt its hash commits to. */
export interface RevealedMessage {
  record: string
  payload: unknown
  salt: string
}

export interface Dispute {
  claim: DisputeClaim
  /** The agent's signed confirmation, proven in the anchored task root. */
  evidence: EvidenceBundle
  /** The booking request the confirmation answers. */
  request: RevealedMessage
  /** The agent's receipt of that request. */
  receipt: string
  /** The delegation chain the request was made under, root first, as compact JWTs. */
  delegations: string[]
  /** The agent's signed bill. */
  bill: string
}

export interface Ruling {
  /** The verdict, or `unproven` when the evidence does not verify (no ruling is issued). */
  outcome: 'at fault' | 'not at fault' | 'unproven'
  summary: string
  verification: EvidenceVerification
  /** The signed `RulingCredential`. */
  ruling?: string
  /** Its record in the RulingRegistry. */
  published?: RulingTransaction
  /** The arbiter's report, line by line. */
  lines: string[]
}

/** The arbiter's status list, which keeps its next index in the data folder. */
function arbiterStatusList(arbiter: WorldActor, deployment: Pick<Deployment, 'network' | 'contracts' | 'dataDir'>) {
  return new StatusListIssuer(
    arbiter.actor,
    arbiter.identifier,
    { chainId: deployment.network.chainId, address: deployment.contracts.statusList },
    { stateFile: path.join(deployment.dataDir, 'arbiter.status-list.json') },
  )
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

/** The delegated action of a request's payload (its parts): the first data part with an action and constraints. */
function actionOf(payload: unknown): { action: string; constraints: Record<string, unknown>; offerId?: unknown } | undefined {
  for (const part of Array.isArray(payload) ? payload : []) {
    const data = isObject(part) && part.kind === 'data' && isObject(part.data) ? part.data : undefined
    if (data && typeof data.action === 'string' && isObject(data.constraints)) return { action: data.action, constraints: data.constraints, offerId: data.offerId }
  }
  return undefined
}

/** Verifies the evidence, decides on the claim with overcharge-v1, signs the ruling and publishes its record. */
export async function ruleOnDispute(arbiter: WorldActor, deployment: Deployment, dispute: Dispute): Promise<Ruling> {
  const { claim, evidence } = dispute
  const lines = [`Claim by ${claim.claimant} against ${claim.respondent}: ${claim.statement}`]
  const verification = await verifyEvidence(arbiter.actor, evidence, {
    anchor: { chainId: deployment.network.chainId, address: deployment.contracts.taskAnchor },
  })
  for (const check of verification.checks) lines.push(`  ${check.ok ? '✓' : '✗'} ${check.check}: ${check.detail}`)
  const unproven = (summary: string): Ruling => {
    lines.push(`No ruling: ${summary}`)
    return { outcome: 'unproven', summary, verification, lines }
  }
  if (!verification.ok) return unproven(`the evidence does not verify (${verification.reason})`)
  const { claims, revealed, anchor } = verification
  lines.push(
    `  Revealed: one payload, the disputed message. The other ${revealed!.conversationLeaves - 1} leaves of its conversation ` +
      `and the other ${revealed!.taskLeaves - 1} leaves of the task appear only through ${revealed!.hashes} hashes.`,
  )
  if (claims!.iss !== claim.respondent) return unproven('the message was not signed by the respondent')
  if (claims!.taskId !== claim.taskId) return unproven('the message belongs to another task')

  // 1. The confirmation.
  const confirmation = jsonObjectOf(
    (Array.isArray(verification.payload) ? verification.payload : []).flatMap((part: { kind?: string; text?: unknown }) =>
      part?.kind === 'text' && typeof part.text === 'string' ? [part.text] : [],
    ),
  )
  if (claims!.kind !== 'response' || confirmation?.type !== 'confirmation' || constraintValueError('money', confirmation.price)) {
    return unproven('the message is not a signed confirmation with a price')
  }
  const confirmed = confirmation.price as Money
  lines.push(`  The respondent confirmed ${String(confirmation.description)} for ${formatMoney(confirmed)}, booking ${String(confirmation.bookingRef)}`)

  // Every signer's document as it was at the block of the anchor.
  const documents = new Map<string, Awaited<ReturnType<typeof resolveDidDocumentAt>>>()
  const documentAt = async (did: string) => {
    if (!documents.has(did)) documents.set(did, await resolveDidDocumentAt(arbiter.actor, did, anchor!.blockNumber))
    return documents.get(did)!
  }

  // 2. The booking request the confirmation answers.
  const requestHash = leafHash(dispute.request.record)
  if (claims!.inReplyTo !== requestHash) return unproven('the request is not the one the confirmation answers')
  const coordinator = evidence.anchoredBy
  const request = await verifyRecord(arbiter.actor, dispute.request.record, { kind: 'request', signer: coordinator, document: await documentAt(coordinator) })
  if (!request.ok) return unproven(`the request does not verify (${request.reason})`)
  if (request.claims.payloadHash !== saltedHash(dispute.request.payload, dispute.request.salt)) return unproven('the payload of the request does not give its signed hash')
  if (request.claims.aud !== claim.respondent || request.claims.taskId !== claim.taskId) return unproven('the request was not made to the respondent in this task')
  const booked = actionOf(dispute.request.payload)
  if (!booked || !ACTIONS.includes(booked.action as Action) || constraintValueError('money', booked.constraints.maxAmount)) {
    return unproven('the request is not a booking with a price')
  }
  if (booked.offerId !== confirmation.offerId) return unproven('the request and the confirmation name different offers')
  let approved = booked.constraints.maxAmount as Money
  lines.push(`  ✓ request: the booking the confirmation answers, signed by ${coordinator} with a key of its document at the anchor's block; ${booked.action}, price pinned at ${formatMoney(approved)}`)

  // 3. The respondent's receipt of the request.
  const receipt = await verifyRecord(arbiter.actor, dispute.receipt, { kind: 'receipt', signer: claim.respondent, document: await documentAt(claim.respondent) })
  if (!receipt.ok || receipt.claims.of !== requestHash) return unproven('the receipt is not the respondent\'s receipt of the request')
  lines.push(`  ✓ receipt: the respondent received exactly this request (signed with a key of its document at the anchor's block)`)

  // 4. The chain the request was made under, bound by hash, and the jurisdiction.
  const links: Delegation[] = []
  for (const jwt of dispute.delegations) {
    const parsed = parseDelegation(jwt)
    if (!parsed.ok) return unproven(`a delegation of the chain is not well formed (${parsed.reason})`)
    links.push(parsed.delegation)
  }
  const [root, leaf] = [links[0], links.at(-1)]
  if (!root || !leaf || leaf.hash !== request.claims.authorization) return unproven('the delegations are not those the request was made under')
  if (links.some((link, i) => i > 0 && link.parent !== links[i - 1]!.hash)) return unproven('the delegations do not form a chain')
  if (root.issuer !== claim.claimant || root.onBehalfOf !== claim.claimant) return unproven('the chain is not rooted in the claimant\'s own mandate')
  if (leaf.subject !== claim.respondent) return unproven('the last delegation is not addressed to the respondent')
  const jurisdiction = chainArbiter(links, [arbiter.identifier.did])
  if (!jurisdiction.ok) return unproven(`no jurisdiction: ${jurisdiction.message}`)
  if (typeof root.terms?.narrows === 'string') {
    // The claimant's approval of the plan: the price and the offer she signed.
    if (constraintValueError('money', root.constraints.maxAmount)) return unproven('the claimant\'s approval pins no price')
    if (root.constraints.offerId !== confirmation.offerId) return unproven('the claimant approved another offer')
    approved = root.constraints.maxAmount as Money
    lines.push(
      `  ✓ chain: D1 is the delegation the request names, D0′ the claimant's approval of the booking that D1 narrows: ` +
        `${String(root.constraints.offerId)} at ${formatMoney(approved)}; D0′ lists this arbiter, and D1 names it`,
    )
  } else {
    lines.push(`  ✓ chain: D1 is the delegation the request names, D0 the claimant's mandate D1 narrows; D0 lists this arbiter, and D1 names it`)
  }

  // 5. The bill, and the credential it carries.
  const bill = await verifyBill(arbiter.actor, dispute.bill, { signer: claim.respondent })
  if (!bill.ok) return unproven(bill.reason)
  if (bill.claims.confirmation !== leafHash(evidence.leaf) || bill.claims.bookingRef !== confirmation.bookingRef) return unproven('the bill is not for the booking confirmed')
  const statusChecker = createStatusChecker({ provider: arbiter.actor.provider, chainId: deployment.network.chainId })
  const credential = await verifyCredential(arbiter.actor, bill.claims.credential, { statusChecker })
  const vc = credentialFromJwt(bill.claims.credential)
  const subject = vc.credentialSubject as { id?: unknown; skill?: unknown }
  if (!credential.ok || ![vc.type].flat().includes(SKILL_CREDENTIAL_TYPE) || subject.id !== claim.respondent || typeof subject.skill !== 'string') {
    return unproven(`the respondent's skill credential does not verify (${credential.ok ? 'not a skill credential of the respondent' : credential.reason})`)
  }
  const skill = subject.skill
  if (SKILL_ACTION[skill as keyof typeof SKILL_ACTION] !== booked.action) return unproven(`the credential is for ${skill}, not for ${booked.action}`)
  const issuer = String(credential.details?.issuer)
  const charged = bill.claims.amount
  lines.push(`  ✓ bill: signed by the respondent, ${formatMoney(charged)} for booking ${bill.claims.bookingRef}; its credential: ${skill}, issued by ${issuer}`)

  // The rule.
  const decision = overchargeV1({ charged, approved, confirmed })
  if (!decision.decided) return unproven(decision.reason)
  const atFault = decision.agentAtFault
  const summary = `${OVERCHARGE_RULE}: ${claim.respondent} ${decision.reason}`
  const statusList = arbiterStatusList(arbiter, deployment)
  const task = taskCommitment(claim.taskId, claim.taskSalt)
  const issued = await issueRulingCredential(arbiter.actor, {
    arbiter: arbiter.identifier.did,
    agent: claim.respondent,
    issuer,
    skill,
    task,
    agentAtFault: atFault,
    rule: OVERCHARGE_RULE,
    evidence: {
      leaves: [requestHash, leafHash(evidence.leaf)],
      receipts: [leafHash(dispute.receipt), jwtHash(dispute.bill)],
      anchorBlock: anchor!.blockNumber,
    },
    credentialStatus: statusList.entry(statusList.allocateIndex()),
  })
  await arbiter.actor.agent.dataStoreSaveVerifiableCredential({ verifiableCredential: issued })
  lines.push(`Ruling: the agent is ${atFault ? 'AT FAULT' : 'not at fault'}. ${summary}.`)
  const jwt = credentialJwt(issued)
  const published = await publishRuling(arbiter.actor, arbiter.identifier, { chainId: deployment.network.chainId, address: deployment.contracts.rulingRegistry }, {
    agent: claim.respondent,
    issuer,
    skill,
    task,
    rulingHash: rulingHashOf(jwt),
    agentAtFault: atFault,
  })
  lines.push(
    `Published in the RulingRegistry: ruling ${published.rulingHash.slice(0, 18)}…, agent at fault: ${atFault ? 'yes' : 'no'}, ` +
      `block ${published.blockNumber}, ${published.gasUsed.toLocaleString('en-US')} gas. On chain: the agent, its issuer, the skill, ` +
      `a salted commitment to the task and the hash of the ruling; nothing about Alice.`,
  )
  return { outcome: atFault ? 'at fault' : 'not at fault', summary, verification, ruling: jwt, published, lines }
}
