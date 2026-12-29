/**
 * The whole trip, on a chain started by the test: with the trust layer (the
 * agents and the wallet in this process), then the baseline without it (the
 * agents as processes of their own, through the launcher); then Alice's
 * request before the update, whose caps the assistant asks her for, with a
 * level she lowers; an optional part with no offer within its cap; a plan
 * Alice declines; and a booking the trip needs that fails, after another
 * was made.
 */
import assert from 'node:assert/strict'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { LogLevel, setLogLevel } from '@google/adk'
import {
  agentCardUrl,
  jwtHash,
  leafHash,
  type LocalChain,
  parseDelegation,
  proveNested,
  readTaskAnchor,
  saltedHash,
  SpendingLedger,
  startLocalChain,
  TaskLog,
  verifyAgentCard,
  verifyNestedInclusion,
  verifyRecord,
} from 'trust-aware-agentic-ai'
import { BookingStore } from '../agents/bookings.js'
import { agentFiles } from '../agents/server.js'
import { type World, setupWorld } from '../issuers/setup.js'
import { lastHotelTask } from '../scenarios/audit.js'
import { collectingNarrator } from '../scenarios/narrative.js'
import { runTrip, type TripOutcome } from '../scenarios/trip.js'
import { openWorldActor } from '../world/actors.js'
import { UnansweredQuestionError } from '../assistant/extract.js'
import { storedMandates } from '../wallet/mandate.js'
import { agentBaseUrl, AGENTS, ALICE_REQUEST, EXPECTED_DECISIONS } from '../world/cast.js'
import { TEST_AGENT_PORTS, TEST_CHAIN_PORTS, TEST_ISSUERS_WEB_PORTS, tempDir } from './helpers.js'

const eur = (amount: number) => ({ amount, currency: 'EUR' })

/** Alice's request before the update: one budget for the whole trip, no cap per booking. */
const ONE_BUDGET_REQUEST = 'London, 12–14 December 2026: flight, hotel and a walking tour, €1,000 in all.'

/** The index of the first line of the narrative that matches. */
const lineOf = (lines: string[], pattern: RegExp | string) => lines.findIndex((line) => (typeof pattern === 'string' ? line === pattern : pattern.test(line)))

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
    it('accepts the four agents, and keeps the three rivals from booking, each for the expected reason', () => {
      assert.deepEqual(trip.decisions, EXPECTED_DECISIONS)
    })

    it('lets the model only call the tools, in order, and choose among the bookable offers', () => {
      assert.deepEqual(
        trip.calls.map((c) => [c.name, c.args.service ?? '']),
        [
          ['get_mandate', ''],
          ['find_offers', 'flight'],
          ['find_offers', 'hotel'],
          ['find_offers', 'tour'],
          ['propose_plan', ''],
          ['execute_plan', ''],
          ['convert_total', ''],
          ['finish_task', ''],
        ],
      )
      assert.deepEqual(trip.refusals, [])
    })

    it('asks Hotel Agent C for a quote, at the quote bar, but never lets it be booked below the bar of the hotel', () => {
      assert.deepEqual(
        trip.offers.map((o) => [o.agent, o.price, o.bookable]),
        [
          ['flight', eur(320), true],
          ['hotel', eur(390), true],
          ['hotel-c', eur(340), false],
          ['tours', eur(60), true],
        ],
      )
      const decisions = new TaskLog({ dir: path.join(world.deployment.dataDir, 'logs', 'assistant') })
        .entries(trip.taskId)
        .filter((e) => e.claims.step === 'trust-decision')
        .map((e) => e.payload as { agent: string; outcome: string; threshold: number; quoteBar: number })
      const { dids } = world.deployment
      assert.deepEqual(
        decisions
          .filter((d) => [dids.hotel, dids['hotel-b'], dids['hotel-c']].includes(d.agent))
          .map((d) => [d.agent, d.outcome, d.threshold, d.quoteBar]),
        [
          [dids.hotel, 'accepted', 0.8, 0.5],
          [dids['hotel-b'], 'rejected', 0.8, 0.5],
          [dids['hotel-c'], 'quote only', 0.8, 0.5],
        ],
      )
      assert.ok(narrative.includes('    not bookable: its score, 0.63, is below 0.8, the bar of the hotel: it may quote, not be booked'))
    })

    it("asks Alice to approve the plan, since the hotel is high risk, and books each booking under her approval of it", async () => {
      assert.deepEqual(trip.plan, {
        status: 'booked',
        bookings: [
          { service: 'flight', agent: 'flight', offerId: 'FBA-FCO-LHR-1212', price: eur(320), level: 'medium' },
          { service: 'hotel', agent: 'hotel', offerId: 'HRA-STRAND-2N', price: eur(390), level: 'high' },
          { service: 'tour', agent: 'tours', offerId: 'LTA-WESTMINSTER-1313', price: eur(60), level: 'low' },
        ],
        dropped: [],
        reasons: ['the hotel is high risk'],
      })
      for (const line of [
        'Alice must approve the plan: the hotel is high risk',
        'Plan of AI Assistant, to be approved by Alice',
        '               2. The hotel: offer HRA-STRAND-2N from Hotel Reservation Agent, €390, non-refundable, 12 December 2026 to 14 December 2026. Risk: high.',
        '  Why:         The hotel is high risk.',
        'Approved.',
      ]) {
        assert.ok(narrative.includes(line), line)
      }
      // One approval per booking: Alice's, addressed to the assistant, narrowing the root of its part to the offer, the agent and the price.
      const { dataDir, dids } = world.deployment
      const roots = Object.fromEntries(trip.mandate!.roots.map((r) => [r.component, r.hash]))
      assert.deepEqual(trip.approvals.map((a) => [a.component, a.narrows]), [['flight', roots.flight], ['hotel', roots.hotel], ['tour', roots.tour]])
      const entries = new TaskLog({ dir: path.join(dataDir, 'logs', 'assistant') }).entries(trip.taskId)
      const logged = entries.flatMap((e) => {
        const payload = e.payload as { approval?: string; component?: string; narrows?: string } | undefined
        return payload?.approval ? [payload] : []
      })
      assert.deepEqual(logged.map((p) => [p.component, jwtHash(p.approval!), p.narrows]), trip.approvals.map((a) => [a.component, a.hash, a.narrows]))
      const hotel = parseDelegation(logged[1]!.approval!)
      assert.ok(hotel.ok)
      assert.equal(hotel.delegation.issuer, dids.alice)
      assert.equal(hotel.delegation.subject, dids.assistant)
      assert.deepEqual(hotel.delegation.constraints, {
        traveller: 'Alice',
        city: 'London',
        dates: { from: '2026-12-12', to: '2026-12-14' },
        maxAmount: eur(390),
        offerId: 'HRA-STRAND-2N',
        agent: dids.hotel,
      })
      assert.equal((hotel.delegation.terms as { narrows: string }).narrows, roots.hotel)
      // Each D1 narrows the approval of its booking, and nothing else.
      for (const d1 of trip.delegations) {
        const jwt = entries.map((e) => (e.payload as { delegation?: string } | undefined)?.delegation).find((j) => j !== undefined && jwtHash(j) === d1.hash)!
        const parsed = parseDelegation(jwt)
        assert.ok(parsed.ok)
        const service = { flight: 'flight', hotel: 'hotel', tours: 'tour' }[d1.agent as 'flight' | 'hotel' | 'tours']
        assert.equal(parsed.delegation.parent, trip.approvals.find((a) => a.component === service)!.hash, `${d1.agent}: the approval of the ${service}`)
      }
      // Alice's wallet keeps her approvals with her mandate.
      const alice = await openWorldActor(world.deployment, 'alice')
      try {
        const stored = (await storedMandates(alice)).find((m) => m.mandateId === trip.mandate!.mandateId)!
        assert.deepEqual(stored.roots.map((r) => r.component), ['flight', 'hotel', 'tour', 'currency'])
        assert.deepEqual(stored.approvals.map((a) => [a.component, a.offerId, a.agent]), [
          ['flight', 'FBA-FCO-LHR-1212', dids.flight],
          ['hotel', 'HRA-STRAND-2N', dids.hotel],
          ['tour', 'LTA-WESTMINSTER-1313', dids.tours],
        ])
      } finally {
        await alice.actor.close()
      }
    })

    it('reads the facts from Alice\'s words before any external content, and asks her nothing when they are complete', () => {
      assert.deepEqual(trip.asked, [])
      const extraction = lineOf(narrative, /^== Alice's words → the facts of her mandate/)
      assert.ok(extraction >= 0)
      assert.ok(extraction < lineOf(narrative, '== Discovery =='), 'before discovery')
      assert.ok(extraction < lineOf(narrative, /offers .*: .*€/), 'before any offer')
    })

    it('gives each booking the cap Alice set and the bar of its level of risk; one D1 per agent, for the price she approved', () => {
      assert.deepEqual(trip.levels, {
        flight: { level: 'medium', bar: 0.7 },
        hotel: { level: 'high', bar: 0.8 },
        tour: { level: 'low', bar: 0.6 },
        currency: { level: 'quote', bar: 0.5 },
      })
      for (const line of ['  flight: 1 point → medium: bar 0.7', '  hotel: 2 points → high: bar 0.8', '  tour: 0 points → low: bar 0.6', '  currency: a quote: bar 0.5']) {
        assert.ok(narrative.includes(line), line)
      }
      assert.ok(narrative.includes('Quotes from the agents that score at least 0.5; booking at 0.8 (high risk: non-refundable allowed, cap €450), from the facts Alice confirmed'))
      assert.ok(narrative.includes('Quotes from the agents that score at least 0.5; booking at 0.7 (medium risk: refundable, cap €350), from the facts Alice confirmed'))
      assert.deepEqual(trip.budgets, { flight: eur(350), hotel: eur(450), tour: eur(80) })
      // Refundable bookings first: the hotel, which cannot be refunded, last.
      assert.deepEqual(
        trip.delegations.map((d) => [d.agent, d.action, d.budget]),
        [
          ['flight', 'flight.book', eur(320)],
          ['tours', 'tour.book', eur(60)],
          ['hotel', 'hotel.reserve', eur(390)],
        ],
      )
      assert.ok(narrative.includes('In this order, refundable first: flight, tour, hotel'))
    })

    it('logs the roots of the mandate as the first leaves of the task, one each', () => {
      const entries = new TaskLog({ dir: path.join(world.deployment.dataDir, 'logs', 'assistant') }).entries(trip.taskId)
      const first = entries.slice(0, 4).map((e) => e.payload as { mandate: string; component: string })
      assert.deepEqual(
        first.map((p) => [p.component, jwtHash(p.mandate)]),
        trip.mandate!.roots.map((r) => [r.component, r.hash]),
      )
      assert.equal(entries.filter((e) => (e.payload as { mandate?: unknown } | undefined)?.mandate !== undefined).length, 4)
    })

    it('books the flight, the tour and the hotel for €770, at the prices of the signed offers', () => {
      assert.deepEqual(
        trip.bookings.map((b) => [b.service, b.agent, b.offerId, b.price]),
        [
          ['flight', 'flight', 'FBA-FCO-LHR-1212', eur(320)],
          ['tour', 'tours', 'LTA-WESTMINSTER-1313', eur(60)],
          ['hotel', 'hotel', 'HRA-STRAND-2N', eur(390)],
        ],
      )
      assert.deepEqual(trip.cancellations, [])
      assert.deepEqual(trip.total, eur(770))
      assert.deepEqual(trip.conversion, { amount: eur(770), converted: { amount: 662.2, currency: 'GBP' } })
      assert.match(trip.answer, /Total €770 \(£662\.20\), within your caps \(€880 in all\)\./)
      assert.ok(narrative.includes('Total €770, within the caps (€880 in all) (£662.20)'))
    })

    it('leaves each agent with what it spent under its D1', () => {
      for (const [agent, spent] of [['flight', 320], ['hotel', 390], ['tours', 60]] as const) {
        const ledger = new SpendingLedger({ stateFile: agentFiles(world.deployment.dataDir, agent).ledger })
        const d1 = trip.delegations.find((d) => d.agent === agent)!
        assert.deepEqual(ledger.status({ delegation: d1.hash, limit: d1.budget }).spent, eur(spent), agent)
      }
    })

    it('anchors the task root, co-signed by the five agents it talked to, Hotel Agent C included', async () => {
      const finish = trip.finish!
      const { dids } = world.deployment
      assert.deepEqual(finish.cosigned, [dids.flight, dids.hotel, dids['hotel-c'], dids.tours, dids.currency])
      assert.deepEqual([finish.refused, finish.missing], [[], []])
      const assistant = await openWorldActor(world.deployment, 'assistant')
      try {
        const location = { chainId: world.deployment.network.chainId, address: world.deployment.contracts.taskAnchor }
        const anchor = await readTaskAnchor(assistant.actor.provider, location, { identity: world.deployment.dids.assistant, taskId: trip.taskId })
        assert.equal(anchor?.root, finish.root)
        assert.equal(anchor?.blockNumber, finish.anchor?.blockNumber)
        const record = await verifyRecord(assistant.actor, finish.record!, { kind: 'anchor-record', signer: dids.assistant })
        assert.ok(record.ok)
        assert.equal((record.claims.cosignatures as string[]).length, 5)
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
      assert.equal(verifyNestedInclusion(confirmation.record, proof, trip.finish!.root!), true)
      assert.equal(leafHash(confirmation.record), confirmation.hash)
    })

    it("logs each D1 with its agent's signed card, whose rules it narrows its root under", async () => {
      const { dataDir, dids, agentPorts } = world.deployment
      const entries = new TaskLog({ dir: path.join(dataDir, 'logs', 'assistant') }).entries(trip.taskId).filter((e) => e.claims.step === 'delegation')
      const logged = entries.map((e) => e.payload as { delegation: string; card: unknown })
      assert.deepEqual(logged.map((p) => jwtHash(p.delegation)), trip.delegations.map((d) => d.hash))
      const assistant = await openWorldActor(world.deployment, 'assistant')
      try {
        for (const [i, d] of trip.delegations.entries()) {
          const agent = d.agent as 'flight' | 'hotel' | 'tours'
          const card = await verifyAgentCard(assistant.actor, logged[i]!.card, {
            did: dids[agent],
            cardUrl: agentCardUrl(agentBaseUrl(agentPorts[agent])),
            skill: AGENTS[agent].skill,
          })
          assert.equal(card.ok, true, `${agent}: ${card.reason}`)
        }
      } finally {
        await assistant.actor.close()
      }
    })

    it('tells the story: decisions with scores and paths, delegations, bookings, the root and the anchor', () => {
      const has = (pattern: RegExp) => assert.ok(narrative.some((line) => pattern.test(line)), String(pattern))
      has(/Flight Agent B: card ✓, presentation: revoked credential .* → REJECTED/)
      has(/Hotel Reservation Agent: .* score 0\.9 \[National Tourism Agency → Hotel Registry \(0\.9\)\] ≥ 0\.8 → accepted/)
      has(/Hotel Agent B: .* score 0 \[no path from an anchor\] < 0\.5 → REJECTED \(no trust path\)/)
      has(/Hotel Agent C: .* score 0\.63 \[National Tourism Agency → Hotel Registry → City Hotels Guild \(0\.9 × 0\.7 = 0\.63\)\] ≥ 0\.5 → may quote; < 0\.8 → may not be booked \(trust score below threshold\)/)
      has(/Local Tours Agent: .* score 0\.888 \[.* = 0\.72\); National Tourism Agency → Tourism Board \(0\.6\)\] ≥ 0\.6 → accepted/)
      has(/Currency Conversion Agent: .* score 0\.95 \[.*\] ≥ 0\.5 → accepted/)
      has(/^D1 → Hotel Reservation Agent: hotel\.reserve, budget €390, narrows Alice's approval of the hotel \(D0′\)/)
      has(/^D1 → Flight Booking Agent: flight\.book, budget €320, refundable, narrows Alice's approval of the flight \(D0′\)/)
      has(/^The AI Assistant verifies the 3 approvals \(D0′\): signed by Alice/)
      has(/Hotel Reservation Agent verified the chain Alice → AI Assistant → Hotel Reservation Agent/)
      has(/^Task root 0x[0-9a-f]{64}$/)
      has(/^Anchored on-chain: TaskAnchor\.anchor\(task, root\), transaction 0x[0-9a-f]{64}/)
      assert.equal(narrative.filter((line) => line.endsWith('co-signed the root ✓')).length, 5)
      for (const root of trip.mandate!.roots) assert.equal(root.hash, jwtHash(root.jwt))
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

  describe("Alice's request before the update: one budget, no caps", () => {
    let asked: TripOutcome
    let lines: string[]

    before(async () => {
      const narrator = collectingNarrator(world.deployment)
      lines = narrator.lines
      asked = await runTrip({
        deployment: world.deployment,
        trust: true,
        narrator,
        request: ONE_BUDGET_REQUEST,
        answers: { 'flight.cap': '350', 'hotel.cap': '€450', 'tour.cap': '80 euros' },
        levels: [{ component: 'hotel', level: 'low' }],
        wallet: 'in-process',
        yes: true,
        agents: 'in-process',
      })
    })

    it('asks Alice for the cap of each booking, before any external content is read; nothing is guessed', () => {
      assert.deepEqual(
        asked.asked.map((a) => [a.question.field, a.problem, a.answer]),
        [
          ['flight.cap', 'missing', '350'],
          ['hotel.cap', 'missing', '€450'],
          ['tour.cap', 'missing', '80 euros'],
        ],
      )
      const question = lineOf(lines, '  AI Assistant: What is the most you want to spend on the hotel, in euros?')
      assert.ok(question > 0)
      assert.equal(lines[question - 1], 'The code cannot accept hotel.cap (missing): it asks Alice')
      assert.equal(lines[question + 1], '  Alice: €450')
      assert.ok(lineOf(lines, '  Alice: 80 euros') < lineOf(lines, '== Discovery =='))
      // Every booking must be refundable, as Alice did not say otherwise; she did not ask for the total in pounds.
      assert.deepEqual(asked.mandate!.roots.map((r) => r.component), ['flight', 'hotel', 'tour'])
      assert.equal(asked.conversion, undefined)
      assert.ok(!asked.calls.some((c) => c.name === 'convert_total'))
    })

    it('lowers the hotel only after the warning Alice confirms, and records it in the root', () => {
      assert.ok(lines.includes('Alice changes the level of the hotel to low'))
      assert.ok(lines.includes('Lowering the hotel to low lets the assistant pick hotels with weaker backing.'))
      assert.ok(lines.includes('Alice confirms.'))
      assert.ok(lines.includes('               2. A refundable hotel, for at most €450. Risk: low, lowered by you from medium.'))
      assert.ok(lines.includes("  hotel: 1 point → medium, low after Alice's change: bar 0.6"))
      assert.deepEqual(asked.levels, { flight: { level: 'medium', bar: 0.7 }, hotel: { level: 'low', bar: 0.6 }, tour: { level: 'low', bar: 0.6 } })
      const hotel = parseDelegation(asked.mandate!.roots[1]!.jwt)
      assert.ok(hotel.ok)
      assert.deepEqual((hotel.delegation.terms as { risk: { override: unknown } }).risk.override, {
        from: 'medium',
        to: 'low',
        warning: 'Lowering the hotel to low lets the assistant pick hotels with weaker backing.',
      })
      assert.deepEqual(hotel.delegation.constraints.refundable, true)
    })

    it('then accepts a hotel with weaker backing, and never books a rate that cannot be refunded', () => {
      assert.deepEqual(asked.decisions['hotel-c'], { accepted: true, reason: 'accepted', score: 0.63 })
      assert.ok(lines.some((line) => /Hotel Agent C: .* score 0\.63 .* ≥ 0\.6 → accepted/.test(line)))
      assert.ok(lines.includes('    not bookable: it cannot be refunded, and Alice wants a refundable hotel'))
      // Hotel Agent C qualifies only because Alice lowered the hotel: the plan needs her approval, and says why.
      assert.deepEqual(asked.plan?.reasons, ['Hotel Agent C qualifies for the hotel only because Alice lowered it to low: its score, 0.63, is below 0.7, the bar of medium'])
      assert.ok(lines.includes('  Why:         Hotel Agent C qualifies for the hotel only because you lowered it to low.'))
      assert.deepEqual(asked.approvals.map((a) => a.component), ['flight', 'hotel', 'tour'])
      assert.deepEqual(
        asked.bookings.map((b) => [b.service, b.agent, b.offerId, b.price]),
        [
          ['flight', 'flight', 'FBA-FCO-LHR-1212', eur(320)],
          ['hotel', 'hotel-c', 'HAC-SOHO-2N', eur(340)],
          ['tour', 'tours', 'LTA-WESTMINSTER-1313', eur(60)],
        ],
      )
      assert.deepEqual(asked.total, eur(720))
    })

    it('stops before the mandate when Alice gives no answer', async () => {
      await assert.rejects(
        runTrip({ deployment: world.deployment, trust: true, narrator: collectingNarrator(world.deployment), request: ONE_BUDGET_REQUEST, wallet: 'in-process', yes: true, agents: 'in-process' }),
        (e: unknown) => e instanceof UnansweredQuestionError && e.question.field === 'flight.cap',
      )
    })
  })

  describe('an optional part with no offer within its cap', () => {
    let narrow: TripOutcome
    let lines: string[]

    before(async () => {
      const narrator = collectingNarrator(world.deployment)
      lines = narrator.lines
      // The tour, if possible, for less than the only tour on offer costs.
      const request = ALICE_REQUEST.replace('walking tour up to €80', 'walking tour up to €50 if possible')
      assert.notEqual(request, ALICE_REQUEST)
      narrow = await runTrip({ deployment: world.deployment, trust: true, narrator, request, wallet: 'in-process', yes: true, agents: 'in-process' })
    })

    it('asks the agent for a quote, says why its offer cannot be booked, and books the rest without the tour', () => {
      assert.deepEqual(narrow.decisions.tours, EXPECTED_DECISIONS.tours, 'trusted as before')
      assert.deepEqual(
        narrow.offers.filter((o) => o.service === 'tour').map((o) => [o.agent, o.price, o.bookable]),
        [['tours', eur(60), false]],
      )
      assert.ok(lines.some((line) => /^ {2}Local Tours Agent offers LTA-WESTMINSTER-1313: .*€60/.test(line)), 'it quoted')
      assert.ok(lines.includes('    not bookable: its price, €60, is above the cap of €50'))
      assert.ok(lines.includes('               3. A refundable tour, for at most €50. Optional: the trip goes ahead without it. Risk: low.'))
      assert.deepEqual(narrow.plan?.bookings.map((b) => b.service), ['flight', 'hotel'])
      assert.deepEqual(narrow.plan?.dropped, [{ service: 'tour', reason: 'no bookable offer; optional' }])
      assert.ok(lines.includes('  tour: left out (no bookable offer; optional)'))
      assert.deepEqual(narrow.delegations.map((d) => d.agent), ['flight', 'hotel'], 'no D1 for the tour agent')
      assert.match(narrow.answer, /Left out: the tour \(optional\)\./)
      assert.deepEqual(narrow.bookings.map((b) => [b.agent, b.price]), [['flight', eur(320)], ['hotel', eur(390)]])
      assert.deepEqual(narrow.total, eur(710))
    })
  })

  describe('a plan Alice declines', () => {
    let declined: TripOutcome
    let lines: string[]

    before(async () => {
      const narrator = collectingNarrator(world.deployment)
      lines = narrator.lines
      declined = await runTrip({ deployment: world.deployment, trust: true, narrator, wallet: 'in-process', yes: true, agents: 'in-process', declinePlan: true })
    })

    it('signs no approval, issues no D1 and books nothing', () => {
      assert.equal(declined.plan?.status, 'declined')
      assert.equal(declined.plan?.reason, 'Alice declined the plan')
      assert.ok(lines.includes('  Why:         The hotel is high risk.'))
      assert.ok(lines.includes('Declined.'))
      assert.ok(lines.includes('Not approved: Alice declined the plan. Nothing is booked.'))
      assert.deepEqual(declined.approvals, [])
      assert.deepEqual(declined.delegations, [])
      assert.deepEqual(declined.bookings, [])
      assert.deepEqual(declined.total, eur(0))
      assert.deepEqual(
        declined.calls.map((c) => c.name),
        ['get_mandate', 'find_offers', 'find_offers', 'find_offers', 'propose_plan', 'finish_task'],
      )
      assert.match(declined.answer, /^You did not approve the plan: nothing was booked\. The log of the task is anchored on-chain/)
    })
  })

  describe('a booking the trip needs that fails, after others were made', () => {
    let failed: TripOutcome
    let lines: string[]

    before(async () => {
      const narrator = collectingNarrator(world.deployment)
      lines = narrator.lines
      failed = await runTrip({
        deployment: world.deployment,
        trust: true,
        narrator,
        wallet: 'in-process',
        yes: true,
        agents: 'in-process',
        failBookings: { hotel: 'no room left for these dates' },
      })
    })

    it('cancels the refundable bookings already made, the last first, and keeps none', () => {
      assert.equal(failed.plan?.status, 'failed')
      assert.equal(failed.plan?.reason, 'Hotel Reservation Agent did not confirm the hotel: no room left for these dates')
      assert.ok(lines.includes('Hotel Reservation Agent did not confirm: no room left for these dates'))
      assert.ok(lines.includes('The trip needs the hotel: the plan fails, and the refundable bookings already made are cancelled'))
      const [flight, tour] = failed.cancellations.map((c) => c.bookingRef)
      const tourLine = lineOf(lines, new RegExp(`^ {2}Cancelled: ${tour} \\(tour\\), €60 refunded`))
      const flightLine = lineOf(lines, new RegExp(`^ {2}Cancelled: ${flight} \\(flight\\), €320 refunded`))
      assert.ok(tourLine > 0 && flightLine > tourLine, 'the tour first, then the flight')
      assert.deepEqual(
        failed.cancellations.map((c) => [c.service, c.agent, c.refunded]),
        [
          ['flight', 'flight', eur(320)],
          ['tour', 'tours', eur(60)],
        ],
      )
      assert.deepEqual(failed.bookings, [])
      assert.deepEqual(failed.total, eur(0))
      assert.ok(!failed.calls.some((c) => c.name === 'convert_total'), 'nothing to convert')
      assert.match(failed.answer, /^Nothing was booked: Hotel Reservation Agent did not confirm the hotel: no room left for these dates\. Cancelled and refunded: /)
    })

    it('leaves each agent with the booking cancelled in its own records, and the hotel with nothing reserved', () => {
      const { dataDir } = world.deployment
      for (const c of failed.cancellations) {
        assert.equal(new BookingStore(agentFiles(dataDir, c.agent).bookings).byRef(c.bookingRef)?.status, 'cancelled', c.agent)
      }
      const d1 = failed.delegations.find((d) => d.agent === 'hotel')!
      const ledger = new SpendingLedger({ stateFile: agentFiles(dataDir, 'hotel').ledger })
      assert.deepEqual(ledger.status({ delegation: d1.hash, limit: d1.budget }), { delegation: d1.hash, limit: eur(390), spent: eur(0), reserved: eur(0) })
      // The task is anchored, and the hotel's refusal is a signed response; but it confirms nothing, so the audit never picks this trip.
      assert.ok(failed.finish?.root)
      assert.notEqual(lastHotelTask(world.deployment), failed.taskId)
    })
  })
})
