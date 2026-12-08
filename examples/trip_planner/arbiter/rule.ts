/**
 * The arbiter's decision on a dispute.
 *
 * A dispute is a claim and the evidence of one signed message (evidence.ts in
 * the library). The arbiter verifies the evidence on its own: the root from
 * the chain, the signer's DID document at the anchor's block, every
 * signature, the payload, the proof and the co-signature. Then it reads the
 * one payload the evidence reveals, the respondent's signed confirmation, and
 * compares it with the claim: a respondent that charges more than it
 * confirmed breaks its own signed word, and the claim is upheld. The ruling is
 * a `DisputeRulingCredential`, revocable through the arbiter's status list.
 */
import path from 'node:path'
import {
  credentialJwt,
  type EvidenceBundle,
  type EvidenceVerification,
  formatMoney,
  issueDisputeRuling,
  type Money,
  type RulingOutcome,
  StatusListIssuer,
  constraintValueError,
  leafHash,
  verifyEvidence,
} from 'trust-aware-agentic-ai'
import { jsonObjectOf } from '../agents/agent.js'
import type { WorldActor } from '../world/actors.js'
import type { Deployment } from '../world/deployment.js'

/** What the claimant says. */
export interface DisputeClaim {
  /** DID of the claimant. */
  claimant: string
  /** DID of the party the claim is against. */
  respondent: string
  taskId: string
  statement: string
  /** What the respondent charged. */
  charged: Money
}

export interface Dispute {
  claim: DisputeClaim
  evidence: EvidenceBundle
}

export interface Ruling {
  /** `upheld` or `dismissed`; `unproven` when the evidence does not verify (no ruling is issued). */
  outcome: RulingOutcome | 'unproven'
  summary: string
  verification: EvidenceVerification
  /** The signed `DisputeRulingCredential`. */
  ruling?: string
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

/** Verifies the evidence, decides on the claim and signs the ruling. */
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
  const { claims, revealed } = verification
  lines.push(
    `  Revealed: one payload, the disputed message. The other ${revealed!.conversationLeaves - 1} leaves of its conversation ` +
      `and the other ${revealed!.taskLeaves - 1} leaves of the task appear only through ${revealed!.hashes} hashes.`,
  )
  if (claims!.iss !== claim.respondent) return unproven('the message was not signed by the respondent')
  if (claims!.taskId !== claim.taskId) return unproven('the message belongs to another task')

  const confirmation = jsonObjectOf(
    (Array.isArray(verification.payload) ? verification.payload : []).flatMap((part: { kind?: string; text?: unknown }) =>
      part?.kind === 'text' && typeof part.text === 'string' ? [part.text] : [],
    ),
  )
  if (claims!.kind !== 'response' || confirmation?.type !== 'confirmation' || constraintValueError('money', confirmation.price)) {
    return unproven('the message is not a signed confirmation with a price')
  }
  const price = confirmation.price as Money
  lines.push(`  The respondent confirmed ${String(confirmation.description)} for ${formatMoney(price)}, booking ${String(confirmation.bookingRef)}`)
  const upheld = claim.charged.currency === price.currency && claim.charged.amount > price.amount
  const summary = upheld
    ? `${claim.respondent} confirmed ${formatMoney(price)} in a message it signed and whose task root it co-signed: charging ${formatMoney(claim.charged)} breaks it`
    : `${claim.respondent} charged ${formatMoney(claim.charged)}, not more than the ${formatMoney(price)} it confirmed`
  const statusList = arbiterStatusList(arbiter, deployment)
  const credential = await issueDisputeRuling(arbiter.actor, {
    issuer: arbiter.identifier.did,
    subject: claim.respondent,
    claimant: claim.claimant,
    taskId: claim.taskId,
    outcome: upheld ? 'upheld' : 'dismissed',
    evidence: leafHash(evidence.leaf),
    summary,
    credentialStatus: statusList.entry(statusList.allocateIndex()),
  })
  await arbiter.actor.agent.dataStoreSaveVerifiableCredential({ verifiableCredential: credential })
  lines.push(`Ruling: ${upheld ? 'UPHELD, for the claimant' : 'dismissed'}. ${summary}.`)
  return { outcome: upheld ? 'upheld' : 'dismissed', summary, verification, ruling: credentialJwt(credential), lines }
}
