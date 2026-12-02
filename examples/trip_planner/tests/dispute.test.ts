/**
 * The dispute, on a chain started by the test: the trip, the hotel's claim at
 * check-in, the evidence, the arbiter's ruling, and the next trip, in which
 * the hotel's halved score keeps it out.
 */
import assert from 'node:assert/strict'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { LogLevel, setLogLevel } from '@google/adk'
import { credentialFromJwt, type LocalChain, startLocalChain } from 'trust-aware-agentic-ai'
import { type World, setupWorld } from '../issuers/setup.js'
import { type DisputeOutcome, lastHotelTask, runDispute } from '../scenarios/dispute.js'
import { collectingNarrator } from '../scenarios/narrative.js'
import { runTrip, type TripOutcome } from '../scenarios/trip.js'
import { TEST_AGENT_PORTS, TEST_CHAIN_PORTS, TEST_ISSUERS_WEB_PORTS, tempDir } from './helpers.js'

const eur = (amount: number) => ({ amount, currency: 'EUR' })

describe('the dispute over the hotel', { timeout: 300_000 }, () => {
  const data = tempDir('dispute')
  let chain: LocalChain | undefined
  let world: World
  let first: TripOutcome
  let dispute: DisputeOutcome
  let disputeLines: string[]
  let second: TripOutcome
  let secondLines: string[]

  const trip = (narrator: ReturnType<typeof collectingNarrator>) =>
    runTrip({ deployment: world.deployment, trust: true, narrator, wallet: 'in-process', yes: true, agents: 'in-process' })

  before(async () => {
    setLogLevel(LogLevel.ERROR)
    chain = await startLocalChain({ port: TEST_CHAIN_PORTS.dispute })
    world = await setupWorld({
      rpcUrl: chain.rpcUrl,
      dataDir: path.join(data.dir, 'world'),
      agentPorts: TEST_AGENT_PORTS.dispute,
      issuersWebPort: TEST_ISSUERS_WEB_PORTS.dispute,
    })
    first = await trip(collectingNarrator(world.deployment))
    const narrator = collectingNarrator(world.deployment)
    disputeLines = narrator.lines
    dispute = await runDispute({ deployment: world.deployment, narrator, arbiter: 'in-process' })
    const again = collectingNarrator(world.deployment)
    secondLines = again.lines
    second = await trip(again)
  })

  after(async () => {
    await chain?.stop()
    data.cleanup()
  })

  it('finds the last trip with a hotel booking', () => {
    assert.equal(dispute.taskId, first.taskId)
    assert.equal(lastHotelTask(world.deployment), second.bookings.some((b) => b.service === 'hotel') ? second.taskId : first.taskId)
  })

  it('verifies every part of the evidence against the chain, and rules for Alice', () => {
    assert.equal(dispute.outcome, 'upheld')
    assert.match(dispute.summary, /confirmed €390 .* charging €520 breaks it/)
    for (const check of ['anchor', 'signer document', 'signed message', 'payload', 'subtree root', 'inclusion proof', 'co-signature']) {
      assert.ok(disputeLines.some((line) => line.startsWith(`  ✓ ${check}:`)), check)
    }
    const ruling = credentialFromJwt(dispute.ruling!)
    assert.deepEqual([ruling.issuer, ruling.credentialSubject.id, ruling.credentialSubject.outcome], [
      { id: world.deployment.dids.arbiter },
      world.deployment.dids.hotel,
      'upheld',
    ])
  })

  it('reveals the confirmation and nothing else about the trip', () => {
    const bundle = JSON.stringify(dispute.dispute.evidence)
    assert.ok(bundle.includes('HRA-STRAND-2N'))
    for (const other of ['FBA-FCO-LHR-1212', 'LTA-WESTMINSTER-1313', 'HAB-KINGSX-2N', 'Westminster', '662.2', 'trust-decision', '"score"']) {
      assert.equal(bundle.includes(other), false, other)
    }
    assert.ok(disputeLines.some((line) => /^ {2}Revealed: one payload, the disputed message\. The other 7 leaves of its conversation and the other 14 leaves of the task appear only through \d+ hashes\.$/.test(line)))
  })

  it("halves the hotel's score: 0.9 × 0.5 = 0.45, below 0.7, and the next trip does without it", () => {
    assert.equal(dispute.factor, 0.5)
    assert.deepEqual(second.decisions.hotel, { accepted: false, reason: 'trust score below threshold', score: 0.45 })
    assert.ok(secondLines.some((line) => /Hotel Reservation Agent: .* score 0\.45 \[.*; issuer score 0\.9 × behaviour 0\.5 \(1 ruling upheld against it\)\] < 0\.7 → REJECTED/.test(line)))
    assert.deepEqual(second.bookings.map((b) => [b.agent, b.price]), [['flight', eur(320)], ['tours', eur(60)]])
    assert.deepEqual(second.total, eur(380))
    // The other agents are judged as before.
    assert.deepEqual(second.decisions.flight, first.decisions.flight)
    assert.deepEqual(second.decisions.tours, first.decisions.tours)
  })
})
