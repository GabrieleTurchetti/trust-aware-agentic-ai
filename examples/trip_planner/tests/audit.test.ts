/**
 * The audit, on a chain started by the test: after the trip, a third party
 * verifies the evidence of the hotel booking, in a process of its own that
 * holds no key; then the same evidence with one leaf tampered with fails.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { LogLevel, setLogLevel } from '@google/adk'
import { leafHash, type LocalChain, readRecord, REASON, startLocalChain } from 'trust-aware-agentic-ai'
import { type World, setupWorld } from '../issuers/setup.js'
import { type AuditOutcome, lastHotelTask, runAudit, TAMPERED_PRICE } from '../scenarios/audit.js'
import { collectingNarrator } from '../scenarios/narrative.js'
import { runTrip, type TripOutcome } from '../scenarios/trip.js'
import { nameOfDid } from '../world/cast.js'
import { TEST_AGENT_PORTS, TEST_CHAIN_PORTS, TEST_ISSUERS_WEB_PORTS, tempDir } from './helpers.js'

/** Every check of a booking that Alice approved, in the order of the report. */
const CHECKS = [
  'bundle',
  'anchor',
  'signer document',
  'signed message',
  'payload',
  'subtree root',
  'inclusion proof',
  'co-signature',
  'request',
  'agent card',
  'delegation chain',
  'approval',
]

/** The checks a report marks with `mark`, by name. */
const marked = (lines: string[], mark: '✓' | '✗') => lines.filter((line) => line.startsWith(mark)).map((line) => line.slice(2, line.indexOf(':')))

/** All that a reader of the evidence can read: its JSON, with the claims of every signed record and credential decoded. */
const readable = (evidence: unknown): string =>
  JSON.stringify(evidence, (_key, value: unknown) =>
    typeof value === 'string' && /^eyJ[\w-]+\.[\w-]+\.[\w-]+$/.test(value) ? (JSON.parse(Buffer.from(value.split('.')[1]!, 'base64url').toString('utf8')) as unknown) : value,
  )

/** The price in the text of a confirmation. */
const priceIn = (payload: unknown): unknown => (JSON.parse((payload as Array<{ text: string }>)[0]!.text) as { price: unknown }).price

describe('the audit of the hotel booking', { timeout: 300_000 }, () => {
  const data = tempDir('audit')
  let chain: LocalChain | undefined
  let world: World
  let trip: TripOutcome
  let audit: AuditOutcome
  let lines: string[]

  before(async () => {
    setLogLevel(LogLevel.ERROR)
    chain = await startLocalChain({ port: TEST_CHAIN_PORTS.audit })
    world = await setupWorld({
      rpcUrl: chain.rpcUrl,
      dataDir: path.join(data.dir, 'world'),
      agentPorts: TEST_AGENT_PORTS.audit,
      issuersWebPort: TEST_ISSUERS_WEB_PORTS.audit,
    })
    // Before any trip there is nothing to audit.
    assert.equal(lastHotelTask(world.deployment), undefined)
    await assert.rejects(runAudit({ deployment: world.deployment, narrator: collectingNarrator(world.deployment) }), /no anchored trip with a hotel booking: run "npm run trip:run/)
    trip = await runTrip({ deployment: world.deployment, trust: true, narrator: collectingNarrator(world.deployment), wallet: 'in-process', yes: true, agents: 'in-process' })
    const narrator = collectingNarrator(world.deployment)
    lines = narrator.lines
    audit = await runAudit({ deployment: world.deployment, narrator })
  })

  after(async () => {
    await chain?.stop()
    data.cleanup()
  })

  it("takes the hotel's confirmation from the last trip", async () => {
    assert.equal(audit.taskId, trip.taskId)
    const { evidence } = audit
    assert.equal(nameOfDid(world.deployment.dids, readRecord(evidence.leaf)!.iss), 'Hotel Reservation Agent')
    assert.match(JSON.stringify(evidence.payload), /HRA-STRAND-2N/)
    const nowhere = `0x${'00'.repeat(32)}`
    await assert.rejects(runAudit({ deployment: world.deployment, narrator: collectingNarrator(world.deployment), taskId: nowhere }), /no confirmation of the hotel in task/)
  })

  it('verifies it against the chain: the signatures, the proof, the delegations and the approval', () => {
    const { report } = audit
    assert.equal(report.verified, true)
    assert.deepEqual(marked(report.lines, '✓'), CHECKS)
    assert.equal(report.lines.at(-1), 'Verified: all 12 checks passed.')
    // The auditor reads the root and the block from the chain: those of the trip.
    const { root, anchor } = trip.finish!
    assert.ok(report.lines.some((line) => line.startsWith(`✓ anchor: root ${root}, `) && line.endsWith(`in block ${anchor!.blockNumber}`)))
    // Everything it reports is in the narrative, with names instead of DIDs.
    assert.ok(lines.includes('✓ delegation chain: 2 delegations on behalf of Alice, for hotel.reserve: each narrows the one before it, the request narrows the last'))
    assert.ok(lines.includes('✓ approval: the root of the chain narrows the mandate that it names, signed by Alice too'))
  })

  it('fails the same evidence with one tampered leaf, and says which checks fail', () => {
    const { evidence, report, tampered } = audit
    const changed = JSON.parse(readFileSync(tampered.file, 'utf8')) as typeof evidence
    // Only the confirmation changed: the price in its payload, and the hash that commits to it in the leaf.
    assert.deepEqual({ ...changed, leaf: evidence.leaf, payload: evidence.payload }, JSON.parse(readFileSync(report.file, 'utf8')))
    assert.notEqual(leafHash(changed.leaf), leafHash(evidence.leaf))
    assert.deepEqual([priceIn(evidence.payload), priceIn(changed.payload)], [{ amount: 390, currency: 'EUR' }, TAMPERED_PRICE])

    assert.equal(tampered.verified, false)
    assert.deepEqual(marked(tampered.lines, '✗'), ['signed message', 'inclusion proof'])
    assert.ok(tampered.lines.some((line) => line.startsWith(`✗ signed message: ${REASON.signatureInvalid}`)))
    assert.ok(tampered.lines.includes(`✗ inclusion proof: ${REASON.proofInvalid}: the message is not in the conversation root`))
    assert.equal(tampered.lines.at(-1), 'Not verified: 2 of 12 checks failed.')
    assert.ok(lines.includes('Not verified: 2 of 12 checks failed.'))
  })

  it("shows the booking of the hotel, with Alice's mandate for it, and nothing else about the trip", () => {
    const shown = readable(audit.evidence)
    for (const text of ['HRA-STRAND-2N', 'hotel.reserve', '"amount":390', '"amount":450']) assert.ok(shown.includes(text), text)
    for (const text of ['FBA-FCO-LHR-1212', 'LTA-WESTMINSTER-1313', 'HAB-KINGSX-2N', 'HAC-SOHO-2N', 'flight.book', 'tour.book', 'currency.quote', 'trust-decision', '662.2']) {
      assert.equal(shown.includes(text), false, text)
    }
  })
})
