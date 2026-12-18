/**
 * The dispute, on a chain started by the test: the trip, the hotel's claim at
 * check-in, the evidence, the arbiter's ruling and its record in the
 * RulingRegistry, and the next trip, in which the hotel's halved score keeps
 * it out while its issuer keeps its score.
 */
import assert from 'node:assert/strict'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { LogLevel, setLogLevel } from '@google/adk'
import {
  BARS,
  identityAddress,
  jwtHash,
  leafHash,
  type LocalChain,
  parseRulingCredential,
  readRuling,
  rulingHashOf,
  rulingsForIssuer,
  skillHash,
  startLocalChain,
  taskCommitment,
} from 'trust-aware-agentic-ai'
import { openWorldActor } from '../world/actors.js'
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

  it('finds the last trip with a booking of the Hotel Reservation Agent: the first, since the second booked Hotel Agent D', () => {
    assert.equal(dispute.taskId, first.taskId)
    assert.deepEqual(second.bookings.filter((b) => b.service === 'hotel').map((b) => b.agent), ['hotel-d'])
    assert.equal(lastHotelTask(world.deployment), first.taskId)
  })

  it('verifies every part of the evidence against the chain, and finds the hotel at fault under overcharge-v1', () => {
    assert.equal(dispute.outcome, 'at fault')
    assert.match(dispute.summary, /^overcharge-v1: .* charged €520, more than the €390 pinned in the approved mandate \(€390\) and in its signed confirmation \(€390\)$/)
    const checks = ['anchor', 'signer document', 'signed message', 'payload', 'subtree root', 'inclusion proof', 'co-signature', 'request', 'receipt', 'chain', 'bill']
    for (const check of checks) {
      assert.ok(disputeLines.some((line) => line.startsWith(`  ✓ ${check}:`)), check)
    }
  })

  it('issues a RulingCredential: the hotel, its issuer, the skill, the salted task, at fault, the rule and the evidence it rests on', () => {
    const { dids } = world.deployment
    const parsed = parseRulingCredential(dispute.ruling!)
    assert.ok(parsed.ok, parsed.ok ? '' : parsed.reason)
    const { ruling } = parsed
    assert.deepEqual(
      [ruling.arbiter, ruling.agent, ruling.issuer, ruling.skill, ruling.task, ruling.agentAtFault, ruling.rule],
      [dids.arbiter, dids.hotel, dids['hotel-registry'], 'hotel-booking', taskCommitment(dispute.taskId, dispute.dispute.claim.taskSalt), true, 'overcharge-v1'],
    )
    // The booking request and the confirmation, the hotel's receipt and its bill, and the anchor's block.
    assert.deepEqual(ruling.evidence, {
      leaves: [leafHash(dispute.dispute.request.record), leafHash(dispute.dispute.evidence.leaf)],
      receipts: [leafHash(dispute.dispute.receipt), jwtHash(dispute.dispute.bill)],
      anchorBlock: first.finish!.anchor!.blockNumber,
    })
  })

  it('reveals the confirmation and nothing else about the trip', () => {
    const bundle = JSON.stringify(dispute.dispute.evidence)
    assert.ok(bundle.includes('HRA-STRAND-2N'))
    // The booking request it answers names the hotel's offer only.
    const request = JSON.stringify(dispute.dispute.request.payload)
    assert.ok(request.includes('HRA-STRAND-2N'))
    const others = ['FBA-FCO-LHR-1212', 'LTA-WESTMINSTER-1313', 'HAB-KINGSX-2N', 'HAC-SOHO-2N', 'HAD-COVENT-2N']
    for (const other of others) assert.equal(request.includes(other), false, other)
    for (const other of [...others, 'Westminster', '662.2', 'trust-decision', '"score"']) {
      assert.equal(bundle.includes(other), false, other)
    }
    assert.ok(disputeLines.some((line) => /^ {2}Revealed: one payload, the disputed message\. The other 7 leaves of its conversation and the other 23 leaves of the task appear only through \d+ hashes\.$/.test(line)))
  })

  it('publishes the record of the ruling: the hotel, its issuer, the skill, a salted task commitment, at fault; nothing about Alice', async () => {
    const { deployment } = world
    const location = { chainId: deployment.network.chainId, address: deployment.contracts.rulingRegistry }
    assert.equal(dispute.rulingHash, rulingHashOf(dispute.ruling!))
    const assistant = await openWorldActor(deployment, 'assistant')
    try {
      const record = await readRuling(assistant.actor.provider, location, dispute.rulingHash!)
      assert.deepEqual(
        [record?.arbiter, record?.agent, record?.issuer, record?.skill, record?.agentAtFault, record?.revoked],
        [identityAddress(deployment.dids.arbiter), identityAddress(deployment.dids.hotel), identityAddress(deployment.dids['hotel-registry']), skillHash('hotel-booking'), true, false],
      )
      assert.equal(record?.task, taskCommitment(dispute.taskId, dispute.dispute.claim.taskSalt))
      assert.notEqual(record?.task, dispute.taskId)
      const reported = await rulingsForIssuer(assistant.actor.provider, location, { issuer: deployment.dids['hotel-registry'], skill: 'hotel-booking' })
      assert.deepEqual(reported.map((r) => r.rulingHash), [dispute.rulingHash])
    } finally {
      await assistant.actor.close()
    }
    assert.ok(disputeLines.some((line) => /^Published in the RulingRegistry: ruling 0x[0-9a-f]{16}…, agent at fault: yes, block \d+/.test(line)))
  })

  it("halves the hotel's score: 0.9 × (1 − 0.5 × 1) = 0.45, below its bar of 0.8 and the quote bar of 0.5; the Hotel Registry keeps 0.9, so the next trip books its other hotel", () => {
    assert.equal(dispute.factor, 0.5)
    assert.deepEqual([dispute.hotelScore, dispute.issuerScore], [0.45, 0.9])
    assert.ok(dispute.hotelScore < BARS.quote, 'not even a quote')
    assert.deepEqual(second.decisions.hotel, { accepted: false, reason: 'trust score below threshold', score: 0.45 })
    assert.ok(secondLines.some((line) => /Hotel Reservation Agent: .* score 0\.45 \[.*; issuer score 0\.9 × \(1 − 0\.5 × 1\), 1 ruling at fault\] < 0\.5 → REJECTED \(trust score below threshold\)/.test(line)))
    assert.ok(disputeLines.some((line) => /t = 1, the score for arbitration of Consumer Protection Authority/.test(line)), disputeLines.join('\n'))
    assert.ok(disputeLines.some((line) => /keeps its 0\.9: rulings count against agents, never against their issuers/.test(line)))
    assert.ok(disputeLines.some((line) => line === 'Run "npm run trip:run -- --yes" again: the AI Assistant rejects Hotel Reservation Agent, and books Hotel Agent D, which Hotel Registry certifies too.'))
    // Hotel Agent D, certified by the same Hotel Registry, keeps its 0.9: the next trip books it, under Alice's approval of the plan.
    assert.deepEqual(second.decisions['hotel-d'], { accepted: true, reason: 'accepted', score: 0.9 })
    assert.equal(second.plan?.status, 'booked')
    assert.deepEqual(second.plan?.reasons, ['the hotel is high risk'])
    assert.deepEqual(
      second.bookings.map((b) => [b.service, b.agent, b.offerId, b.price]),
      [
        ['flight', 'flight', 'FBA-FCO-LHR-1212', eur(320)],
        ['hotel', 'hotel-d', 'HAD-COVENT-2N', eur(420)],
        ['tour', 'tours', 'LTA-WESTMINSTER-1313', eur(60)],
      ],
    )
    assert.deepEqual(second.total, eur(800))
    // The other agents are judged as before.
    assert.deepEqual(second.decisions.flight, first.decisions.flight)
    assert.deepEqual(second.decisions.tours, first.decisions.tours)
  })
})
