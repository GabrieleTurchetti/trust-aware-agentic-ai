/**
 * `npm run trip:audit`: after the trip, a third party verifies the evidence
 * of the hotel booking; then the same evidence with one leaf tampered with.
 *
 *   npm run trip:audit [-- --task <id>] [-- --data <folder>]
 *
 * From its log of the last trip (or of `--task`), Alice's AI Assistant
 * builds the evidence of the hotel's confirmation and writes it to a file.
 * The auditor is the library's command `verify-evidence`: a process of its
 * own, with no key, which gets the file, the endpoint of the chain and the
 * address of the TaskAnchor contract. It checks every signature against the
 * DID documents at the block of the anchor, the inclusion proof against the
 * anchored root, the delegations of the booking (Alice's approval, D0′, and
 * the assistant's D1) and that the approval narrows the root of the mandate
 * it names (D0). It reports what it verified and what failed: it judges
 * nobody, and publishes nothing.
 *
 * Then someone raises the price in the file: in the text of the confirmation
 * and in the leaf that commits to it. Without the hotel's key they cannot
 * sign that leaf again, and no proof leads from it to the anchored root.
 */
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { base64url, buildEvidence, type EvidenceBundle, formatMoney, type LogEntry, type Money, readRecord, saltedHash, TaskLog } from 'trust-aware-agentic-ai'
import { type ConfirmationAnswer, jsonObjectOf } from '../agents/agent.js'
import type { Narrator } from '../assistant/planner.js'
import { openWorldActor } from '../world/actors.js'
import { isMain, runMain } from '../world/cli.js'
import { DEFAULT_DATA_DIR, type Deployment, EXAMPLE_ROOT, readDeployment } from '../world/deployment.js'
import { consoleNarrator } from './narrative.js'

/** Root of the library, whose command the auditor runs. */
const LIBRARY_ROOT = path.resolve(EXAMPLE_ROOT, '../..')

/** The price written into the tampered copy. */
export const TAMPERED_PRICE: Money = { amount: 520, currency: 'EUR' }

export interface AuditOptions {
  deployment: Deployment
  narrator: Narrator
  /** The task of the booking (default: the last anchored task with a hotel booking). */
  taskId?: string
}

/** What the auditor reports on a file of evidence. */
export interface AuditReport {
  file: string
  /** Every check passed. */
  verified: boolean
  /** Its report: one line per check, then the result. */
  lines: string[]
}

export interface AuditOutcome {
  taskId: string
  evidence: EvidenceBundle
  report: AuditReport
  /** The report on the copy with a tampered leaf. */
  tampered: AuditReport
}

/** The assistant's log of its tasks. */
export function assistantLog(deployment: Deployment): TaskLog {
  return new TaskLog({ dir: path.join(deployment.dataDir, 'logs', 'assistant') })
}

/** The texts of the parts of a message. */
const textsOf = (payload: unknown): string[] =>
  (Array.isArray(payload) ? (payload as Array<{ text?: unknown }>) : []).flatMap((part) => (typeof part?.text === 'string' ? [part.text] : []))

/** What an agent confirmed in an answer; `undefined` for any other answer: a refused booking is answered, and signed, too. */
function confirmationIn(payload: unknown): ConfirmationAnswer | undefined {
  const answer = jsonObjectOf(textsOf(payload)) as ConfirmationAnswer | undefined
  return answer?.type === 'confirmation' ? answer : undefined
}

/** The hotel's signed confirmation of a booking in a task. */
function hotelConfirmation(log: TaskLog, taskId: string, hotel: string): LogEntry | undefined {
  return log.entries(taskId).find((e) => e.claims.kind === 'response' && e.claims.step === 'booking' && e.claims.iss === hotel && confirmationIn(e.payload))
}

/** The last task the assistant anchored with a booking confirmed by the Hotel Reservation Agent. */
export function lastHotelTask(deployment: Deployment): string | undefined {
  const dir = path.join(deployment.dataDir, 'logs', 'assistant')
  if (!existsSync(dir)) return undefined
  const log = assistantLog(deployment)
  const files = readdirSync(dir)
    .filter((f) => f.endsWith('.jsonl'))
    .sort((a, b) => statSync(path.join(dir, b)).mtimeMs - statSync(path.join(dir, a)).mtimeMs)
  return files
    .map((file) => file.replace(/\.jsonl$/, ''))
    .find((taskId) => log.entries(taskId).some((e) => e.claims.kind === 'anchor-record') && hotelConfirmation(log, taskId, deployment.dids.hotel))
}

/**
 * The evidence with another price in the confirmation, and in the hash of
 * the leaf that commits to it. The signature stays the old one: only the
 * hotel could make another.
 */
export function withPrice(evidence: EvidenceBundle, price: Money): EvidenceBundle {
  const payload = [{ kind: 'text', text: JSON.stringify({ ...confirmationIn(evidence.payload), price }) }]
  const [header, , signature] = evidence.leaf.split('.')
  const claims = { ...readRecord(evidence.leaf), payloadHash: saltedHash(payload, evidence.salt) }
  return { ...evidence, payload, leaf: `${header}.${base64url(JSON.stringify(claims))}.${signature}` }
}

/** The auditor: `verify-evidence` in a process of its own. It gets a file and two public addresses, and nothing else. */
function auditorProcess(deployment: Deployment, file: string): Promise<AuditReport> {
  const args = ['--import', 'tsx', 'scripts/verify-evidence.ts', file, '--rpc', deployment.network.rpcUrl, '--anchor', deployment.contracts.taskAnchor]
  return new Promise((resolve, reject) => {
    execFile(process.execPath, args, { cwd: LIBRARY_ROOT }, (error, stdout, stderr) => {
      // 0: verified; 1: a check failed; anything else: nothing was verified.
      if (error && error.code !== 1) return reject(new Error(`the auditor could not verify ${file}: ${stderr.trim() || error.message}`))
      resolve({ file, verified: !error, lines: stdout.trimEnd().split('\n') })
    })
  })
}

export async function runAudit(options: AuditOptions): Promise<AuditOutcome> {
  const { deployment, narrator } = options
  const { heading, step } = narrator
  const { dids, network, contracts } = deployment
  const taskId = options.taskId ?? lastHotelTask(deployment)
  if (!taskId) throw new Error('no anchored trip with a hotel booking: run "npm run trip:run -- --yes" first')
  const log = assistantLog(deployment)
  const leaf = hotelConfirmation(log, taskId, dids.hotel)
  if (!leaf) throw new Error(`no confirmation of the hotel in task ${taskId}`)
  const { bookingRef, price } = confirmationIn(leaf.payload)!

  heading('The evidence of the hotel booking')
  const assistant = await openWorldActor(deployment, 'assistant')
  let evidence: EvidenceBundle
  try {
    const anchor = { chainId: network.chainId, address: contracts.taskAnchor }
    evidence = await buildEvidence(assistant.actor, log, { taskId, coordinator: dids.assistant, server: dids.hotel, leaf: leaf.hash, anchor })
  } finally {
    await assistant.actor.close()
  }
  const { inner, outer } = evidence.proof
  step(`From its log of task ${taskId}, the AI Assistant builds the evidence of ${bookingRef}, ${formatMoney(price)}:`)
  step(`  1. the hotel's signed confirmation (leaf ${leaf.hash.slice(0, 18)}…), with its payload and its salt`)
  step(`  2. the hotel's DID document at the block of the anchor, which lists the key that signed`)
  step(`  3. the inclusion proof: ${inner.path.length} hashes to the root of the hotel's conversation, ${outer.path.length} to the task root`)
  step(`  4. the hotel's co-signature of the task root`)
  step(`  5. the booking request that the confirmation answers, with its payload and its salt`)
  step(
    evidence.mandate
      ? `  6. the delegations of the request: Alice's approval of the booking (D0′), which pins the offer and the price, and the assistant's D1 to the hotel; and the root of her mandate that the approval narrows (D0)`
      : `  6. the delegations of the request: the hotel's root of Alice's mandate (D0) and the assistant's D1 to the hotel`,
  )
  step(`  7. the hotel's signed Agent Card, with the rule that narrows each constraint`)
  step(`It shows two messages. The rest of the trip, the flight and the tour included, appears only as ${inner.path.length + outer.path.length} hashes.`)
  const folder = path.join(deployment.dataDir, 'audits')
  mkdirSync(folder, { recursive: true })
  const write = (name: string, bundle: EvidenceBundle): string => {
    const file = path.join(folder, `${name}.json`)
    writeFileSync(file, JSON.stringify(bundle, null, 2) + '\n')
    return file
  }
  const name = taskId.slice(2, 14)
  const file = write(name, evidence)
  step(`Written to ${file}`)

  heading('The auditor')
  step('A third party, in a process of its own: it holds no key, and gets the file, the endpoint of the chain and the address of the TaskAnchor contract.')
  step(`At the root of the repository: npm run -s verify-evidence -- ${file} --rpc ${network.rpcUrl} --anchor ${contracts.taskAnchor}`)
  const report = await auditorProcess(deployment, file)
  for (const line of report.lines) step(line)
  if (!report.verified) throw new Error(`the evidence of ${bookingRef} does not verify`)

  heading('The same evidence, with one leaf tampered with')
  step(`Someone changes the price from ${formatMoney(price)} to ${formatMoney(TAMPERED_PRICE)}, in the confirmation and in the leaf that commits to it. They cannot sign the leaf again: they lack the hotel's key.`)
  const tampered = await auditorProcess(deployment, write(`${name}.tampered`, withPrice(evidence, TAMPERED_PRICE)))
  for (const line of tampered.lines) step(line)
  if (tampered.verified) throw new Error('the tampered evidence verifies')
  return { taskId, evidence, report, tampered }
}

if (isMain(import.meta.url)) {
  runMain(async () => {
    const { values } = parseArgs({ options: { task: { type: 'string' }, data: { type: 'string' } } })
    const deployment = readDeployment(values.data ? path.resolve(values.data) : DEFAULT_DATA_DIR)
    await runAudit({ deployment, narrator: consoleNarrator(deployment), ...(values.task ? { taskId: values.task } : {}) })
  })
}
