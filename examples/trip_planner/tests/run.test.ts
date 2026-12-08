/**
 * The whole trip, on a chain started by the test: with the trust layer (the
 * agents and the wallet in this process), then the baseline without it (the
 * agents as processes of their own, through the launcher).
 */
import assert from 'node:assert/strict'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { LogLevel, setLogLevel } from '@google/adk'
import {
  jwtHash,
  leafHash,
  type LocalChain,
  proveNested,
  readTaskAnchor,
  saltedHash,
  SpendingLedger,
  startLocalChain,
  TaskLog,
  verifyNestedInclusion,
  verifyRecord,
} from 'trust-aware-agentic-ai'
import { agentFiles } from '../agents/server.js'
import { type World, setupWorld } from '../issuers/setup.js'
import { collectingNarrator } from '../scenarios/narrative.js'
import { runTrip, type TripOutcome } from '../scenarios/trip.js'
import { openWorldActor } from '../world/actors.js'
import { EXPECTED_DECISIONS } from '../world/cast.js'
import { TEST_AGENT_PORTS, TEST_CHAIN_PORTS, TEST_ISSUERS_WEB_PORTS, tempDir } from './helpers.js'

const eur = (amount: number) => ({ amount, currency: 'EUR' })

describe("Alice's trip", { timeout: 300_000 }, () => {
  const data = tempDir('run')
  let chain: LocalChain | undefined
  let world: World
  let trip: TripOutcome
  let narrative: string[]

  before(async () => {
    setLogLevel(LogLevel.ERROR)
    chain = await startLocalChain({ port: TEST_CHAIN_PORTS.run })
    world = await setupWorld({
      rpcUrl: chain.rpcUrl,
      dataDir: path.join(data.dir, 'world'),
      agentPorts: TEST_AGENT_PORTS.run,
      issuersWebPort: TEST_ISSUERS_WEB_PORTS.run,
    })
    const narrator = collectingNarrator(world.deployment)
    narrative = narrator.lines
    trip = await runTrip({ deployment: world.deployment, trust: true, narrator, wallet: 'in-process', yes: true, agents: 'in-process' })
  })

  after(async () => {
    await chain?.stop()
    data.cleanup()
  })

  describe('with the trust layer', () => {
    it('accepts the four agents and rejects the three rivals, each for the expected reason', () => {
      assert.deepEqual(trip.decisions, EXPECTED_DECISIONS)
    })

    it('lets the model only call the tools, in order, and choose among the accepted offers', () => {
      assert.deepEqual(
        trip.calls.map((c) => [c.name, c.args.service ?? '']),
        [
          ['get_mandate', ''],
          ['find_offers', 'flight'],
          ['book', 'flight'],
          ['find_offers', 'hotel'],
          ['book', 'hotel'],
          ['find_offers', 'tour'],
          ['book', 'tour'],
          ['convert_total', ''],
          ['finish_task', ''],
        ],
      )
      assert.deepEqual(trip.refusals, [])
    })

    it("splits Alice's €1,000 into 350 / 450 / 80, one D1 per agent", () => {
      assert.deepEqual(trip.budgets, { flight: eur(350), hotel: eur(450), tour: eur(80) })
      assert.deepEqual(
        trip.delegations.map((d) => [d.agent, d.action, d.budget]),
        [
          ['flight', 'flight.book', eur(350)],
          ['hotel', 'hotel.reserve', eur(450)],
          ['tours', 'tour.book', eur(80)],
        ],
      )
      assert.ok(narrative.includes('Budgets: flight €350, hotel €450, tour €80: €880 ≤ €1,000'))
    })

    it('books the flight, the hotel and the tour for €770, at the prices of the signed offers', () => {
      assert.deepEqual(
        trip.bookings.map((b) => [b.service, b.agent, b.offerId, b.price]),
        [
          ['flight', 'flight', 'FBA-FCO-LHR-1212', eur(320)],
          ['hotel', 'hotel', 'HRA-STRAND-2N', eur(390)],
          ['tour', 'tours', 'LTA-WESTMINSTER-1313', eur(60)],
        ],
      )
      assert.deepEqual(trip.total, eur(770))
      assert.deepEqual(trip.conversion, { amount: eur(770), converted: { amount: 662.2, currency: 'GBP' } })
      assert.match(trip.answer, /Total €770 of your €1,000 \(£662\.20\)/)
    })

    it('leaves each agent with what it spent under its D1', () => {
      for (const [agent, spent] of [['flight', 320], ['hotel', 390], ['tours', 60]] as const) {
        const ledger = new SpendingLedger({ stateFile: agentFiles(world.deployment.dataDir, agent).ledger })
        const d1 = trip.delegations.find((d) => d.agent === agent)!
        assert.deepEqual(ledger.status({ delegation: d1.hash, limit: d1.budget }).spent, eur(spent), agent)
      }
    })

    it('anchors the task root, co-signed by the four agents', async () => {
      const finish = trip.finish!
      const { dids } = world.deployment
      assert.deepEqual(finish.cosigned, [dids.flight, dids.hotel, dids.tours, dids.currency])
      assert.deepEqual([finish.refused, finish.missing], [[], []])
      const assistant = await openWorldActor(world.deployment, 'assistant')
      try {
        const location = { chainId: world.deployment.network.chainId, address: world.deployment.contracts.taskAnchor }
        const anchor = await readTaskAnchor(assistant.actor.provider, location, { identity: world.deployment.dids.assistant, taskId: trip.taskId })
        assert.equal(anchor?.root, finish.root)
        assert.equal(anchor?.blockNumber, finish.anchor?.blockNumber)
        const record = await verifyRecord(assistant.actor, finish.record!, { kind: 'anchor-record', signer: dids.assistant })
        assert.ok(record.ok)
        assert.equal((record.claims.cosignatures as string[]).length, 4)
      } finally {
        await assistant.actor.close()
      }
    })

    it("proves the hotel's signed confirmation in the anchored root, and the hotel keeps its payload", () => {
      const { dataDir, dids } = world.deployment
      const assistantLog = new TaskLog({ dir: path.join(dataDir, 'logs', 'assistant') })
      const hotelLog = new TaskLog({ dir: agentFiles(dataDir, 'hotel').taskLog })
      const confirmation = hotelLog
        .entries(trip.taskId)
        .find((e) => e.claims.kind === 'response' && e.claims.step === 'booking' && e.claims.iss === dids.hotel)!
      assert.ok(confirmation.salt, 'the hotel knows the payload and its salt')
      assert.equal(confirmation.claims.payloadHash, saltedHash(confirmation.payload, confirmation.salt!))
      // The payload is the parts of the A2A answer: the confirmation, as JSON text.
      const [part] = confirmation.payload as Array<{ kind: string; text: string }>
      assert.deepEqual(JSON.parse(part!.text).price, eur(390))
      const proof = proveNested(assistantLog, trip.taskId, dids.assistant, dids.hotel, confirmation.hash)
      assert.equal(verifyNestedInclusion(confirmation.hash, proof, trip.finish!.root!), true)
      assert.equal(leafHash(confirmation.record), confirmation.hash)
    })

    it('tells the story: decisions with scores and paths, delegations, bookings, the root and the anchor', () => {
      const has = (pattern: RegExp) => assert.ok(narrative.some((line) => pattern.test(line)), String(pattern))
      has(/Flight Agent B: card ✓, presentation: revoked credential .* → REJECTED/)
      has(/Hotel Agent B: .* score 0 \[no path from an anchor\] < 0\.7 → REJECTED \(no trust path\)/)
      has(/Hotel Agent C: .* score 0\.63 \[National Tourism Agency → Hotel Registry → City Hotels Guild \(0\.9 × 0\.7 = 0\.63\)\] < 0\.7 → REJECTED/)
      has(/Local Tours Agent: .* score 0\.888 \[.* = 0\.72\); National Tourism Agency → Tourism Board \(0\.6\)\] ≥ 0\.7 → accepted/)
      has(/^D1 → Hotel Reservation Agent: hotel\.reserve, budget €450/)
      has(/Hotel Reservation Agent verified the chain Alice → AI Assistant → Hotel Reservation Agent/)
      has(/^Task root 0x[0-9a-f]{64}$/)
      has(/^Anchored on-chain: TaskAnchor\.anchor\(task, root\), transaction 0x[0-9a-f]{64}/)
      assert.equal(narrative.filter((line) => line.endsWith('co-signed the root ✓')).length, 4)
      assert.equal(trip.mandate?.hash, jwtHash(trip.mandate!.jwt))
    })
  })

  describe('without the trust layer (baseline)', () => {
    let baseline: TripOutcome

    before(async () => {
      baseline = await runTrip({
        deployment: world.deployment,
        trust: false,
        narrator: collectingNarrator(world.deployment),
        agents: 'process',
      })
    })

    it('books the cheapest offers: Flight Agent B and Hotel Agent B', () => {
      assert.deepEqual(
        baseline.bookings.map((b) => [b.agent, b.price]),
        [
          ['flight-b', eur(240)],
          ['hotel-b', eur(300)],
          ['tours', eur(60)],
        ],
      )
      assert.deepEqual(baseline.total, eur(600))
    })

    it('verifies nothing, signs nothing and anchors nothing', () => {
      assert.ok(Object.values(baseline.decisions).every((d) => d.accepted && d.reason === 'not verified (trust layer disabled)'))
      assert.equal(baseline.mandate, undefined)
      assert.deepEqual(baseline.delegations, [])
      assert.equal(baseline.finish?.root, undefined)
      assert.ok(baseline.messages < trip.messages, `${baseline.messages} messages without the trust layer, ${trip.messages} with it`)
    })
  })
})
