/**
 * `npm run trip:dispute`: at check-in, the hotel claims €520 for the two
 * nights it confirmed at €390.
 *
 *   npm run trip:dispute [-- --task <id>] [-- --data <folder>]
 *
 * From its log of the last trip (or of `--task`), Alice's AI Assistant builds
 * the evidence for the arbiter: the hotel's signed confirmation with its
 * payload and salt, the hotel's DID document at the block of the anchor, the
 * inclusion proof from the confirmation to the anchored root, and the
 * hotel's co-signature of that root. The arbiter, a process of its own,
 * verifies everything against the chain and rules. The assistant keeps the
 * ruling: from the next run on, the hotel's score is halved.
 */
import { LogLevel, setLogLevel } from '@google/adk'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'
import {
  buildEvidence,
  createStatusChecker,
  credentialFromJwt,
  DISPUTE_RULING_CREDENTIAL_TYPE,
  type EvidenceBundle,
  formatMoney,
  type Money,
  TaskLog,
  verifyCredential,
} from 'trust-aware-agentic-ai'
import { type Dispute, ruleOnDispute } from '../arbiter/rule.js'
import { assistantBehaviour } from '../assistant/policy.js'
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
  /** The hotel's behaviour factor for the assistant, after the ruling. */
  factor: number
}

/** The assistant's log of its tasks. */
export function assistantLog(deployment: Deployment): TaskLog {
  return new TaskLog({ dir: path.join(deployment.dataDir, 'logs', 'assistant') })
}

/** The last task the assistant anchored with a booking confirmed by the hotel, newest first. */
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
    const booked = entries.some((e) => e.claims.kind === 'response' && e.claims.step === 'booking' && e.claims.iss === deployment.dids.hotel)
    if (anchored && booked) return taskId
  }
  return undefined
}

async function arbiterProcess(deployment: Deployment, disputeFile: string, outFile: string): Promise<{ outcome: string; summary: string; ruling: string | null }> {
  const code = await new Promise<number | null>((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', 'arbiter/cli.ts', '--dispute', disputeFile, '--out', outFile, '--data', deployment.dataDir], {
      cwd: EXAMPLE_ROOT,
      stdio: 'inherit',
    })
    child.on('error', reject)
    child.on('exit', resolve)
  })
  if (code !== 0) throw new Error(`the arbiter failed (exit code ${code})`)
  return JSON.parse(readFileSync(outFile, 'utf8')) as { outcome: string; summary: string; ruling: string | null }
}

export async function runDispute(options: DisputeOptions): Promise<DisputeOutcome> {
  const { deployment, narrator } = options
  const { heading, step } = narrator
  const { dids } = deployment
  const taskId = options.taskId ?? lastHotelTask(deployment)
  if (!taskId) throw new Error('no anchored trip with a hotel booking: run "npm run trip:run -- --yes" first')
  const charged = options.charged ?? CHARGED_AT_CHECK_IN
  const log = assistantLog(deployment)
  const confirmation = log
    .entries(taskId)
    .find((e) => e.claims.kind === 'response' && e.claims.step === 'booking' && e.claims.iss === dids.hotel && e.salt !== undefined)
  if (!confirmation) throw new Error(`no confirmation of the hotel in task ${taskId}`)
  const [part] = confirmation.payload as Array<{ text?: string }>
  const confirmed = JSON.parse(part?.text ?? '{}') as { price?: Money; bookingRef?: string }

  heading('The dispute')
  step(`At check-in, ${dids.hotel} claims ${formatMoney(charged)} for the two nights it confirmed at ${formatMoney(confirmed.price!)} (booking ${confirmed.bookingRef}).`)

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
    const dispute: Dispute = {
      claim: {
        claimant: dids.alice,
        respondent: dids.hotel,
        taskId,
        statement: `charged ${formatMoney(charged)} at check-in for the stay it confirmed at ${formatMoney(confirmed.price!)}`,
        charged,
      },
      evidence,
    }
    const folder = path.join(deployment.dataDir, 'disputes')
    mkdirSync(folder, { recursive: true })
    const disputeFile = path.join(folder, `${taskId.slice(2, 14)}.json`)
    writeFileSync(disputeFile, JSON.stringify(dispute, null, 2) + '\n')
    step(`Evidence written to ${disputeFile}`)

    heading('The arbiter')
    let decided: { outcome: string; summary: string; ruling: string | null }
    if (options.arbiter === 'in-process') {
      const arbiter = await openWorldActor(deployment, 'arbiter')
      try {
        const ruling = await ruleOnDispute(arbiter, deployment, dispute)
        for (const line of ruling.lines) step(line)
        decided = { outcome: ruling.outcome, summary: ruling.summary, ruling: ruling.ruling ?? null }
      } finally {
        await arbiter.actor.close()
      }
    } else {
      decided = await arbiterProcess(deployment, disputeFile, path.join(folder, `${taskId.slice(2, 14)}.ruling.json`))
    }

    heading('After the ruling')
    if (decided.ruling) {
      const statusChecker = createStatusChecker({ provider: assistant.actor.provider, chainId: deployment.network.chainId })
      const check = await verifyCredential(assistant.actor, decided.ruling, { statusChecker })
      if (!check.ok || check.details?.issuer !== dids.arbiter) throw new Error(`the ruling does not verify: ${check.reason}`)
      const credential = credentialFromJwt(decided.ruling)
      if (![credential.type].flat().includes(DISPUTE_RULING_CREDENTIAL_TYPE)) throw new Error('not a ruling')
      await assistant.actor.agent.dataStoreSaveVerifiableCredential({ verifiableCredential: credential })
      step(`The AI Assistant verifies the ruling, signed by ${dids.arbiter}, and keeps it.`)
    }
    const { factor } = await assistantBehaviour(assistant.actor, deployment)(dids.hotel)
    if (factor < 1) {
      step(`${dids.hotel}'s behaviour factor is now ${factor}: its score becomes 0.9 × ${factor} = ${Math.round(0.9 * factor * 1000) / 1000}, below the 0.7 of a booking.`)
      step('Run "npm run trip:run -- --yes" again: the AI Assistant rejects the hotel.')
    }
    return { taskId, dispute, outcome: decided.outcome, summary: decided.summary, ...(decided.ruling ? { ruling: decided.ruling } : {}), factor }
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
