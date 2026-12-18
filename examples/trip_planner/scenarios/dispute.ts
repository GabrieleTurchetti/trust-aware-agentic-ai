/**
 * `npm run trip:dispute`: at check-in, the hotel claims €520 for the two
 * nights it confirmed at €390.
 *
 *   npm run trip:dispute [-- --task <id>] [-- --data <folder>]
 *
 * The hotel's bill, signed with its key, names its confirmation and carries
 * its skill credential. From its log of the last trip (or of `--task`),
 * Alice's AI Assistant builds the evidence for the arbiter: the hotel's
 * signed confirmation with its payload and salt, the hotel's DID document at
 * the block of the anchor, the inclusion proof from the confirmation to the
 * anchored root and the hotel's co-signature of that root; the booking
 * request the confirmation answers, with its payload, and the hotel's
 * receipt of it; the delegations the request was made under (Alice's
 * approval of the hotel booking, D0′, which pins the offer and the price,
 * and D1); and the bill. The arbiter, a process of its own, verifies everything against
 * the chain, applies the rule overcharge-v1, signs a RulingCredential and
 * publishes its record in the RulingRegistry. From the next decision on, the
 * assistant counts it: the hotel's score is 0.9 × (1 − 0.5 × 1) = 0.45, the
 * Hotel Registry keeps its 0.9.
 */
import { LogLevel, setLogLevel } from '@google/adk'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'
import {
  agentScoreAfterRulings,
  BARS,
  buildEvidence,
  createStatusChecker,
  credentialFromJwt,
  credentialJwt,
  type EvidenceBundle,
  formatMoney,
  jwtHash,
  type LogEntry,
  type Money,
  newTaskSalt,
  parseDelegation,
  parseRulingCredential,
  readRuling,
  rulingHashOf,
  rulingRecordMismatches,
  SKILL_CREDENTIAL_TYPE,
  TaskLog,
  verifyCredential,
  W_AGENT,
  webOfTrustArbiterTrust,
} from 'trust-aware-agentic-ai'
import { jsonObjectOf } from '../agents/agent.js'
import { signBill } from '../agents/bill.js'
import { type Dispute, ruleOnDispute } from '../arbiter/rule.js'
import { assistantRulings, assistantWebOfTrust } from '../assistant/policy.js'
import { type IssuersWeb, serveIssuersWeb } from '../issuers/web.js'
import type { Narrator } from '../assistant/planner.js'
import { openWorldActor } from '../world/actors.js'
import { isMain, runMain } from '../world/cli.js'
import { DEFAULT_DATA_DIR, type Deployment, EXAMPLE_ROOT, readDeployment } from '../world/deployment.js'
import { consoleNarrator } from './narrative.js'

/** What the hotel asks at check-in. */
export const CHARGED_AT_CHECK_IN: Money = { amount: 520, currency: 'EUR' }

export interface DisputeOptions {
  deployment: Deployment
  narrator: Narrator
  /** The task of the booking (default: the last anchored task with a hotel booking). */
  taskId?: string
  charged?: Money
  /** `process` (default): the arbiter runs as its own process; `in-process`: here. */
  arbiter?: 'process' | 'in-process'
}

export interface DisputeOutcome {
  taskId: string
  dispute: Dispute
  outcome: string
  summary: string
  ruling?: string
  /** The ruling's record in the RulingRegistry: keccak256 of the ruling. */
  rulingHash?: string
  /** Π(1 − W_AGENT·t) over the rulings that count against the hotel, for the assistant, after the ruling. */
  factor: number
  /** The hotel's score for the assistant after the ruling, and its issuer's, which rulings never change. */
  hotelScore: number
  issuerScore: number
}

/** The assistant's log of its tasks. */
export function assistantLog(deployment: Deployment): TaskLog {
  return new TaskLog({ dir: path.join(deployment.dataDir, 'logs', 'assistant') })
}

/**
 * The hotel's signed confirmation of a booking in a task, with its payload.
 * A booking the hotel refused is answered with a signed response too, which
 * confirms nothing.
 */
function hotelConfirmation(log: TaskLog, taskId: string, hotel: string): LogEntry | undefined {
  return log.entries(taskId).find((e) => {
    if (e.claims.kind !== 'response' || e.claims.step !== 'booking' || e.claims.iss !== hotel || e.salt === undefined) return false
    const parts = Array.isArray(e.payload) ? (e.payload as Array<{ text?: unknown }>) : []
    return jsonObjectOf(parts.flatMap((part) => (typeof part?.text === 'string' ? [part.text] : [])))?.type === 'confirmation'
  })
}

/** The last task the assistant anchored with a booking confirmed by the hotel of the dispute, the Hotel Reservation Agent. */
export function lastHotelTask(deployment: Deployment): string | undefined {
  const dir = path.join(deployment.dataDir, 'logs', 'assistant')
  if (!existsSync(dir)) return undefined
  const log = assistantLog(deployment)
  const files = readdirSync(dir)
    .filter((f) => f.endsWith('.jsonl'))
    .sort((a, b) => statSync(path.join(dir, b)).mtimeMs - statSync(path.join(dir, a)).mtimeMs)
  for (const file of files) {
    const taskId = file.replace(/\.jsonl$/, '')
    const entries = log.entries(taskId)
    const anchored = entries.some((e) => e.claims.kind === 'anchor-record')
    if (anchored && hotelConfirmation(log, taskId, deployment.dids.hotel)) return taskId
  }
  return undefined
}

/** What the arbiter answers. */
interface Decided {
  outcome: string
  summary: string
  ruling: string | null
  rulingHash: string | null
}

async function arbiterProcess(deployment: Deployment, disputeFile: string, outFile: string): Promise<Decided> {
  const code = await new Promise<number | null>((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', 'arbiter/cli.ts', '--dispute', disputeFile, '--out', outFile, '--data', deployment.dataDir], {
      cwd: EXAMPLE_ROOT,
      stdio: 'inherit',
    })
    child.on('error', reject)
    child.on('exit', resolve)
  })
  if (code !== 0) throw new Error(`the arbiter failed (exit code ${code})`)
  return JSON.parse(readFileSync(outFile, 'utf8')) as Decided
}

export async function runDispute(options: DisputeOptions): Promise<DisputeOutcome> {
  const { deployment, narrator } = options
  const { heading, step } = narrator
  const { dids } = deployment
  const taskId = options.taskId ?? lastHotelTask(deployment)
  if (!taskId) throw new Error('no anchored trip with a hotel booking: run "npm run trip:run -- --yes" first')
  const charged = options.charged ?? CHARGED_AT_CHECK_IN
  const log = assistantLog(deployment)
  const confirmation = hotelConfirmation(log, taskId, dids.hotel)
  if (!confirmation) throw new Error(`no confirmation of the hotel in task ${taskId}`)
  const [part] = confirmation.payload as Array<{ text?: string }>
  const confirmed = JSON.parse(part?.text ?? '{}') as { price?: Money; bookingRef?: string }
  // The skill the hotel was engaged for, and the issuer of its credential, from the assistant's own decision.
  const decision = log
    .entries(taskId)
    .find((e) => e.claims.step === 'trust-decision' && (e.payload as { agent?: unknown } | undefined)?.agent === dids.hotel)
  const { skill, issuer } = (decision?.payload ?? {}) as { skill?: string; issuer?: string }
  if (!skill || !issuer) throw new Error(`no trust decision on the hotel in task ${taskId}`)
  // The booking request the confirmation answers, the hotel's receipt of it, and the chain it was made under.
  const request = confirmation.claims.inReplyTo ? log.get(taskId, confirmation.claims.inReplyTo) : undefined
  if (!request || request.salt === undefined) throw new Error(`no booking request for the confirmation in task ${taskId}`)
  const receipt = log.entries(taskId).find((e) => e.claims.kind === 'receipt' && e.claims.iss === dids.hotel && e.claims.of === request.hash)
  if (!receipt) throw new Error(`no receipt of the hotel for its booking request in task ${taskId}`)
  const ownEntries = log.entries(taskId).filter((e) => e.claims.kind === 'entry' && e.claims.iss === dids.assistant)
  const d1 = ownEntries
    .map((e) => (e.payload as { delegation?: unknown } | undefined)?.delegation)
    .find((jwt): jwt is string => typeof jwt === 'string' && jwtHash(jwt) === request.claims.authorization)
  // The root the D1 narrows: Alice's approval of the hotel booking (D0′), or the root of the hotel's part without one; no other.
  const parsedD1 = d1 ? parseDelegation(d1) : undefined
  const parent = parsedD1?.ok ? parsedD1.delegation.parent : undefined
  const mandate = ownEntries
    .flatMap((e) => {
      const payload = e.payload as { mandate?: unknown; approval?: unknown } | undefined
      return [payload?.approval, payload?.mandate]
    })
    .find((jwt): jwt is string => typeof jwt === 'string' && jwtHash(jwt) === parent)
  if (!mandate || !d1) throw new Error(`no mandate and delegation for the hotel booking in task ${taskId}`)
  const parsedRoot = parseDelegation(mandate)
  const approved = parsedRoot.ok && typeof parsedRoot.delegation.terms?.narrows === 'string'

  heading('The dispute')
  step(`At check-in, ${dids.hotel} bills ${formatMoney(charged)} for the two nights it confirmed at ${formatMoney(confirmed.price!)} (booking ${confirmed.bookingRef}).`)
  const hotel = await openWorldActor(deployment, 'hotel')
  let bill: string
  try {
    const stored = (await hotel.actor.agent.dataStoreORMGetVerifiableCredentials()).map((c) => c.verifiableCredential)
    const credential = stored.find((vc) => [vc.type].flat().includes(SKILL_CREDENTIAL_TYPE) && vc.credentialSubject.skill === skill)
    if (!credential) throw new Error(`the hotel holds no credential for ${skill}`)
    bill = await signBill(hotel, { bookingRef: confirmed.bookingRef!, confirmation: confirmation.hash, amount: charged, credential: credentialJwt(credential) })
  } finally {
    await hotel.actor.close()
  }
  step(`Its bill is signed with its key: it names its confirmation (leaf ${confirmation.hash.slice(0, 18)}…) and carries its ${skill} credential.`)

  const assistant = await openWorldActor(deployment, 'assistant')
  try {
    const anchor = { chainId: deployment.network.chainId, address: deployment.contracts.taskAnchor }
    const evidence: EvidenceBundle = await buildEvidence(assistant.actor, log, {
      taskId,
      coordinator: dids.assistant,
      server: dids.hotel,
      leaf: confirmation.hash,
      anchor,
    })
    step(`From its log of task ${taskId}, the AI Assistant builds the evidence for the arbiter:`)
    step(`  1. the hotel's signed confirmation (leaf ${confirmation.hash.slice(0, 18)}…), with its payload and its salt`)
    step(`  2. the hotel's DID document at the block of the anchor, which lists the key that signed`)
    step(`  3. the inclusion proof: ${evidence.proof.inner.path.length} hashes to the root of the hotel's conversation, ${evidence.proof.outer.path.length} to the task root`)
    step(`  4. the hotel's co-signature of the task root`)
    step(`  5. the booking request the confirmation answers (leaf ${request.hash.slice(0, 18)}…), with its payload and salt, and the hotel's receipt of it`)
    step(
      approved
        ? `  6. the delegations the request was made under: Alice's approval of the hotel booking (D0′), which pins the offer and the price, and the assistant's D1 to the hotel`
        : `  6. the delegations the request was made under: the hotel's root of Alice's mandate (D0) and the assistant's D1 to the hotel`,
    )
    step(`  7. the hotel's bill`)
    const dispute: Dispute = {
      claim: {
        claimant: dids.alice,
        respondent: dids.hotel,
        taskId,
        taskSalt: newTaskSalt(),
        statement: `charged ${formatMoney(charged)} at check-in for the stay it confirmed at ${formatMoney(confirmed.price!)}`,
      },
      evidence,
      request: { record: request.record, payload: request.payload, salt: request.salt },
      receipt: receipt.record,
      delegations: [mandate, d1],
      bill,
    }
    const folder = path.join(deployment.dataDir, 'disputes')
    mkdirSync(folder, { recursive: true })
    const disputeFile = path.join(folder, `${taskId.slice(2, 14)}.json`)
    writeFileSync(disputeFile, JSON.stringify(dispute, null, 2) + '\n')
    step(`Evidence written to ${disputeFile}`)

    heading('The arbiter')
    let decided: Decided
    if (options.arbiter === 'in-process') {
      const arbiter = await openWorldActor(deployment, 'arbiter')
      try {
        const ruling = await ruleOnDispute(arbiter, deployment, dispute)
        for (const line of ruling.lines) step(line)
        decided = { outcome: ruling.outcome, summary: ruling.summary, ruling: ruling.ruling ?? null, rulingHash: ruling.published?.rulingHash ?? null }
      } finally {
        await arbiter.actor.close()
      }
    } else {
      decided = await arbiterProcess(deployment, disputeFile, path.join(folder, `${taskId.slice(2, 14)}.ruling.json`))
    }

    heading('After the ruling')
    const statusChecker = createStatusChecker({ provider: assistant.actor.provider, chainId: deployment.network.chainId })
    if (decided.ruling && decided.rulingHash) {
      const check = await verifyCredential(assistant.actor, decided.ruling, { statusChecker })
      if (!check.ok || check.details?.issuer !== dids.arbiter) throw new Error(`the ruling does not verify: ${check.reason}`)
      const parsed = parseRulingCredential(decided.ruling)
      if (!parsed.ok) throw new Error(`not a ruling: ${parsed.reason}`)
      if (rulingHashOf(decided.ruling) !== decided.rulingHash) throw new Error('the record published is not the record of this ruling')
      const record = await readRuling(assistant.actor.provider, { chainId: deployment.network.chainId, address: deployment.contracts.rulingRegistry }, decided.rulingHash)
      if (!record || record.revoked) throw new Error('the ruling has no record in the RulingRegistry')
      const mismatches = rulingRecordMismatches(parsed.ruling, record)
      if (mismatches.length > 0) throw new Error(`the record differs from the ruling: ${mismatches.join(', ')}`)
      await assistant.actor.agent.dataStoreSaveVerifiableCredential({ verifiableCredential: credentialFromJwt(decided.ruling) })
      const { rule, evidence: refs } = parsed.ruling
      step(
        `The AI Assistant verifies the RulingCredential, signed by ${dids.arbiter} under ${rule} (it references ${refs.leaves.length} leaves, ` +
          `${refs.receipts.length} receipts and the anchor's block ${refs.anchorBlock}), and finds its record in the RulingRegistry ` +
          `(block ${record.blockNumber}, the same agent, issuer, skill, task commitment and verdict, agent at fault: ${record.agentAtFault ? 'yes' : 'no'}, ` +
          `not revoked): only the record makes it count.`,
      )
    }
    // What the next decision on the hotel will see: the registry, read again. The arbiter's credential
    // list is on the issuers' web, served here unless another process (a trip) serves it already.
    const issuersWeb: IssuersWeb | undefined = await serveIssuersWeb({ dataDir: deployment.dataDir, port: deployment.issuersWebPort }).catch(
      (e: NodeJS.ErrnoException) => {
        if (e.code === 'EADDRINUSE') return undefined
        throw e
      },
    )
    let issuerScore: number
    let rulings: Awaited<ReturnType<ReturnType<typeof assistantRulings>>>
    try {
      const web = assistantWebOfTrust(assistant.actor, deployment)
      issuerScore = (await web.scoreIssuer(issuer, skill)).score
      rulings = await assistantRulings(assistant.actor, deployment, web)(dids.hotel, skill)
      if (rulings.counted.length > 0) {
        const trust = await webOfTrustArbiterTrust(assistant.actor, { web, statusChecker })(dids.arbiter)
        step(
          `Its trust in ${dids.arbiter}: t = ${trust.t}, the score for arbitration of ${trust.issuer ?? trust.reason ?? 'no issuer'}, ` +
            `which issued the arbitration credential listed at the CredentialList service of the arbiter's DID document.`,
        )
      }
    } finally {
      await issuersWeb?.close()
    }
    const hotelScore = agentScoreAfterRulings(issuerScore, rulings.counted.map((r) => r.t))
    if (rulings.factor < 1) {
      step(
        `${dids.hotel}'s score becomes ${issuerScore} × ${rulings.counted.map((r) => `(1 − ${W_AGENT} × ${r.t})`).join(' × ')} = ${hotelScore}: ` +
          `below ${BARS.low}, the lowest bar of a booking${hotelScore < BARS.quote ? `, and the ${BARS.quote} of a quote` : ''}. ` +
          `${issuer} keeps its ${issuerScore}: rulings count against agents, never against their issuers.`,
      )
      step(`Run "npm run trip:run -- --yes" again: the AI Assistant rejects ${dids.hotel}, and books ${dids['hotel-d']}, which ${issuer} certifies too.`)
    }
    return {
      taskId,
      dispute,
      outcome: decided.outcome,
      summary: decided.summary,
      ...(decided.ruling ? { ruling: decided.ruling } : {}),
      ...(decided.rulingHash ? { rulingHash: decided.rulingHash } : {}),
      factor: rulings.factor,
      hotelScore,
      issuerScore,
    }
  } finally {
    await assistant.actor.close()
  }
}

if (isMain(import.meta.url)) {
  setLogLevel(LogLevel.WARN)
  runMain(async () => {
    const { values } = parseArgs({ options: { task: { type: 'string' }, data: { type: 'string' } } })
    const deployment = readDeployment(values.data ? path.resolve(values.data) : DEFAULT_DATA_DIR)
    await runDispute({ deployment, narrator: consoleNarrator(deployment), ...(values.task ? { taskId: values.task } : {}) })
  })
}
