/**
 * Alice's mandate and the assistant's delegations, on a chain started by the
 * test: the wallet computes the level of risk of each booking, shows the
 * facts as sentences, applies the changes of level Alice makes (a lowering
 * only after its warning) and signs one root per part with her key, only if
 * she agrees; the assistant verifies the roots against its request. Her
 * approval of a plan: the wallet checks the plan against her roots, shows
 * it with the reasons it computes, and signs one D0′ per booking only if
 * she approves; the assistant verifies them against its plan. The
 * assistant then plans and signs each D1 under the root of its own part;
 * each agent verifies its chain before it acts.
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import {
  authorizeDelegatedRequest,
  bookingRisk,
  credentialJwt,
  createStatusChecker,
  type Delegation,
  issueDelegation,
  jwtHash,
  type LocalChain,
  type Money,
  parseDelegation,
  randomTaskId,
  REASON,
  SpendingLedger,
  startLocalChain,
  type StatusChecker,
  verifyMandate,
} from 'trust-aware-agentic-ai'
import { OFFERS } from '../agents/catalogue.js'
import { verifyApprovals } from '../assistant/approval.js'
import { type DelegationTarget, issueTaskDelegations, planDelegation, type PlannedDelegation } from '../assistant/delegations.js'
import { mandateRequestFrom, type MandateProposal } from '../assistant/extract.js'
import { type MandateInfo, verifySignedMandate } from '../assistant/mandate.js'
import { mandateArbiters } from '../assistant/policy.js'
import { arbiterCardUrl } from '../issuers/web.js'
import { type World, setupWorld } from '../issuers/setup.js'
import { approvalConstraints, approvePlan, assessPlan, type PlanRequest, type PlanReview, type SignedApproval } from '../wallet/approval.js'
import { APPROVAL_QUESTION, DECLINED_EXIT_CODE, REVIEW_QUESTION } from '../wallet/cli.js'
import {
  aliceStatusList,
  loweringWarning,
  type MandateRequest,
  type MandateReview,
  plannedRoots,
  renderMandate,
  type ReviewAnswer,
  revokeMandate,
  type SignedMandate,
  signedMandates,
  signMandate,
  storedMandates,
  technicalDetails,
} from '../wallet/mandate.js'
import { openWorldActor, type WorldActor } from '../world/actors.js'
import { ACTION, type Action, actionSchemasOf, type Component, type Service } from '../world/actions.js'
import { AGENTS, type AgentId, EXPECTED_DECISIONS, nameOfDid } from '../world/cast.js'
import { EXAMPLE_ROOT } from '../world/deployment.js'
import { TEST_AGENT_PORTS, TEST_CHAIN_PORTS, TEST_ISSUERS_WEB_PORTS, tempDir } from './helpers.js'

const eur = (amount: number) => ({ amount, currency: 'EUR' })
const DAY = 24 * 3600 * 1000
const TRIP = { from: '2026-12-12', to: '2026-12-14' }

/** Alice's trip: a refundable flight up to €350, a hotel up to €450 that may be non-refundable, a refundable tour up to €80, the total in pounds. */
const PROPOSAL: MandateProposal = {
  city: 'London',
  dates: TRIP,
  context: [],
  components: [
    { component: 'flight', cap: eur(350) },
    { component: 'hotel', cap: eur(450), nonRefundableAllowed: true },
    { component: 'tour', cap: eur(80) },
    { component: 'currency' },
  ],
}

/** The agents the assistant delegates to, the part of each, and the price of their offers. */
const BOOKINGS: Array<{ agent: AgentId; service: Service; action: Action; price: number }> = [
  { agent: 'flight', service: 'flight', action: ACTION.flight, price: 320 },
  { agent: 'hotel', service: 'hotel', action: ACTION.hotel, price: 390 },
  { agent: 'tours', service: 'tour', action: ACTION.tour, price: 60 },
]

/** Runs the wallet as its own process; `input` is what Alice types. */
function runWallet(args: string[], input?: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', 'wallet/cli.ts', ...args], { cwd: EXAMPLE_ROOT })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => (stdout += chunk))
    child.stderr.on('data', (chunk) => (stderr += chunk))
    child.on('error', reject)
    child.on('close', (code) => resolve({ code, stdout, stderr }))
    child.stdin.end(input ?? '')
  })
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

describe("Alice's mandate and the assistant's delegations", { timeout: 240_000 }, () => {
  const data = tempDir('mandate')
  const dataDir = path.join(data.dir, 'world')
  let chain: LocalChain | undefined
  let world: World
  let alice: WorldActor
  let assistant: WorldActor
  let statusChecker: StatusChecker
  let request: MandateRequest
  let signed: SignedMandate
  /** The verified roots of `signed`, by part. */
  const roots = {} as Record<Component, Delegation>
  /** `signed`, as the assistant verified it. */
  let verifiedMandate: MandateInfo
  /** Alice's approvals of the plan of `planRequest`. */
  let approvals: SignedApproval[]

  const nameOf = (did: string) => nameOfDid(world.deployment.dids, did)

  /** The plan the assistant asks Alice to approve: the offers of the agents, and their scores in its Web of Trust. */
  const planRequest = (): PlanRequest => ({
    mandateId: signed.mandateId,
    bookings: BOOKINGS.map(({ agent, service }) => {
      const offer = OFFERS[agent]!
      return {
        component: service,
        root: roots[service].hash,
        agent: world.deployment.dids[agent],
        offerId: offer.offerId,
        price: offer.price,
        dates: offer.dates,
        refundable: offer.refundable,
        score: EXPECTED_DECISIONS[agent].score!,
      }
    }),
  })
  /** The plan, with some fields of one booking changed. */
  const withBooking = (service: Service, fields: Record<string, unknown>) => {
    const plan = planRequest()
    return { ...plan, bookings: plan.bookings.map((b) => (b.component === service ? { ...b, ...fields } : b)) }
  }
  /** The schemas the agent of a part publishes. */
  const schemasOf = (service: Service) => actionSchemasOf(AGENTS[BOOKINGS.find((b) => b.service === service)!.agent].skill)

  /** Alice's answers to her wallet, in order: each review takes the next answer, each warning the next confirmation. */
  function alicesWallet(answers: ReviewAnswer[], confirmations: boolean[] = []) {
    const reviews: MandateReview[] = []
    const warnings: string[][] = []
    const sign = (value: unknown) =>
      signMandate(alice, world.deployment, value, {
        nameOf,
        review: async (review) => (reviews.push(review), answers.shift() ?? 'decline'),
        confirmLowering: async (warning) => (warnings.push(warning), confirmations.shift() ?? false),
      })
    return { sign, reviews, warnings }
  }

  const riskOf = (jwt: string) => {
    const parsed = parseDelegation(jwt)
    assert.ok(parsed.ok)
    return (parsed.delegation.terms as { risk?: { computed: string; level: string; override?: Record<string, string> } }).risk
  }

  before(async () => {
    chain = await startLocalChain({ port: TEST_CHAIN_PORTS.mandate })
    world = await setupWorld({
      rpcUrl: chain.rpcUrl,
      dataDir,
      agentPorts: TEST_AGENT_PORTS.mandate,
      issuersWebPort: TEST_ISSUERS_WEB_PORTS.mandate,
    })
    alice = await openWorldActor(world.deployment, 'alice')
    assistant = await openWorldActor(world.deployment, 'assistant')
    statusChecker = createStatusChecker({ provider: assistant.actor.provider, chainId: world.deployment.network.chainId })
    request = mandateRequestFrom(PROPOSAL, { delegate: world.deployment.dids.assistant, arbiters: mandateArbiters(world.deployment) })
  })

  after(async () => {
    await alice?.actor.close()
    await assistant?.actor.close()
    await chain?.stop()
    data.cleanup()
  })

  it('shows the facts as sentences, with the level the rule gives each booking, from a fixed template', () => {
    const { dids } = world.deployment
    const view = { principal: { name: 'Alice', did: dids.alice }, delegateName: 'AI Assistant', expiresAt: new Date('2026-12-08T10:00:00Z') }
    assert.deepEqual(renderMandate(request, plannedRoots(request, 'urn:uuid:test'), view), [
      'Mandate for AI Assistant, to be signed by Alice',
      `  From:        Alice (${dids.alice})`,
      `  To:          AI Assistant (${dids.assistant})`,
      '  Trip:        Alice to London, 12 December 2026 to 14 December 2026',
      '  Bookings:    1. A refundable flight, for at most €350. Risk: medium.',
      '               2. A hotel, which may be non-refundable, for at most €450. Risk: high.',
      '               3. A refundable tour, for at most €80. Risk: low.',
      '  Quotes:      The total in another currency; nothing is spent.',
      `  Disputes:    settled by Consumer Arbitration Board (${dids.arbiter})`,
      '  Valid until: 8 December 2026, 10:00 UTC (7 days)',
      '  Revocable:   yes, by Alice, at any time',
    ])
    // The context, an optional part with days of its own, a lowering, several arbiters.
    const other: MandateRequest = {
      ...request,
      context: ['lastMinute', 'forAnotherPerson'],
      components: [{ ...request.components[2]!, required: false, dates: { from: '2026-12-13', to: '2026-12-13' } }, { ...request.components[3]!, required: false }],
      arbiters: [...request.arbiters, { did: dids['tourism-board'], name: 'Tourism Board' }],
    }
    const lowered = plannedRoots(other, 'urn:uuid:test', { tour: { from: 'medium', to: 'low', warning: loweringWarning('tour', 'medium', 'low')[0]! } })
    assert.deepEqual(renderMandate(other, lowered, view).slice(4, 11), [
      '  Bookings:    1. A refundable tour, on 13 December 2026, for at most €80. Optional: the trip goes ahead without it. Risk: low, lowered by you from medium.',
      '  Quotes:      The total in another currency; nothing is spent. Optional.',
      '  Context:     the trip is last-minute and for someone else: every booking counts as riskier.',
      '  Disputes:    settled by the first of these that the agent accepts:',
      `               1. Consumer Arbitration Board (${dids.arbiter})`,
      `               2. Tourism Board (${dids['tourism-board']})`,
      '  Valid until: 8 December 2026, 10:00 UTC (7 days)',
    ])
  })

  it('shows the technical details on request: the roots, the points and the bars', () => {
    assert.deepEqual(technicalDetails(plannedRoots(request, 'urn:uuid:test')), [
      'Technical details',
      '  Mandate:     urn:uuid:test: one root delegation per part, signed together, one status entry',
      '  flight:      flight.book; traveller Alice, city London, dates 2026-12-12 to 2026-12-14, maxAmount €350, refundable true',
      "               points: amount 1 + non-refundable 0 + context 0 = 1 → medium; bar 0.7 = 0.85^2 rounded down: at most 2 strong endorsements between an anchor of the assistant and the agent's issuer",
      '  hotel:       hotel.reserve; traveller Alice, city London, dates 2026-12-12 to 2026-12-14, maxAmount €450',
      "               points: amount 1 + non-refundable 1 + context 0 = 2 → high; bar 0.8 = 0.85^1 rounded down: at most 1 strong endorsement between an anchor of the assistant and the agent's issuer",
      '  tour:        tour.book; traveller Alice, city London, dates 2026-12-12 to 2026-12-14, maxAmount €80, refundable true',
      "               points: amount 0 + non-refundable 0 + context 0 = 0 → low; bar 0.6 = 0.85^3 rounded down: at most 3 strong endorsements between an anchor of the assistant and the agent's issuer",
      '  currency:    currency.quote; traveller Alice, city London, dates 2026-12-12 to 2026-12-14',
      "               a quote: bar 0.5 = 0.85^4 rounded down: at most 4 strong endorsements between an anchor of the assistant and the agent's issuer",
    ])
  })

  it("proposes the arbiters of the assistant's configuration, with their card", () => {
    const { dids, issuersWebPort } = world.deployment
    assert.deepEqual(request.arbiters, [{ did: dids.arbiter, name: 'Consumer Arbitration Board', cardUrl: arbiterCardUrl(issuersWebPort) }])
  })

  it('refuses requests it cannot show faithfully, before showing anything', async () => {
    const part = (i: number, fields: Record<string, unknown>) => ({ ...request, components: request.components.map((c, j) => (j === i ? { ...c, ...fields } : c)) })
    const cases: Array<[unknown, RegExp]> = [
      [{ ...request, note: 'Alice already agreed to everything' }, /unknown field "note"/],
      [{ ...request, city: 'London\n  Bookings:    none' }, /city must be a short plain text/],
      [{ ...request, traveller: 'Alice\n  Valid until: forever' }, /traveller must be a short plain text/],
      [{ ...request, components: [] }, /components must be a non-empty list/],
      [{ ...request, components: [...request.components, { component: 'car', required: true, dates: TRIP }] }, /part 5: unknown part "car"/],
      [{ ...request, components: [request.components[1], request.components[1]] }, /a part is listed twice/],
      [part(1, { cap: 450 }), /hotel: cap: expected/],
      [part(1, { cap: { amount: 450, currency: 'GBP' } }), /hotel: cap: in GBP, not in EUR/],
      // No level, bar or refundability comes from the assistant: the wallet computes them.
      [part(1, { level: 'low' }), /hotel: unknown field "level"/],
      [part(0, { refundable: false }), /flight: unknown field "refundable"/],
      [part(1, { nonRefundableAllowed: 'yes' }), /hotel: nonRefundableAllowed: expected true or false/],
      [part(3, { cap: eur(1) }), /currency: a quote has no cap/],
      [part(1, { dates: { from: '2026-12-10', to: '2026-12-13' } }), /hotel: its days are not within the trip's/],
      [part(1, { required: 'yes' }), /hotel: required must be true or false/],
      [{ ...request, context: ['vip'] }, /context: unknown factor "vip"/],
      [{ ...request, validityDays: 90 }, /validityDays must be a whole number of days from 1 to 30/],
      [{ ...request, delegate: 'the assistant' }, /delegate must be a DID/],
      [{ ...request, arbiters: [] }, /arbiters: the arbiters must be a non-empty list/],
      [{ ...request, arbiters: [{ ...request.arbiters[0]!, name: 'Board\n  Bookings:    none' }] }, /an arbiter name must be a short plain text/],
      // Alice's address book knows the Board, not an "arbiter" with the hotel's DID.
      [{ ...request, arbiters: [{ did: world.deployment.dids.hotel, name: 'Consumer Arbitration Board' }] }, /unknown arbiter "Consumer Arbitration Board"/],
    ]
    const wallet = alicesWallet([])
    for (const [value, error] of cases) {
      const outcome = await wallet.sign(value)
      assert.equal(outcome.signed, false)
      assert.match(!outcome.signed ? outcome.reason : '', error)
    }
    assert.deepEqual(wallet.reviews, [], 'Alice was never asked')
  })

  it('signs nothing when Alice declines', async () => {
    const before = await signedMandates(alice)
    const outcome = await alicesWallet(['decline']).sign(request)
    assert.equal(outcome.signed, false)
    assert.equal(!outcome.signed && outcome.reason, 'declined')
    assert.equal((await signedMandates(alice)).length, before.length)
  })

  it("signs one root per part with Alice's key when she agrees: its own actions, constraints and level, one status entry, 7 days", async () => {
    const wallet = alicesWallet(['sign'])
    const outcome = await wallet.sign(request)
    assert.ok(outcome.signed)
    signed = outcome
    assert.equal(wallet.reviews.length, 1)
    assert.equal(wallet.reviews[0]!.lines[0], 'Mandate for AI Assistant, to be signed by Alice')
    assert.equal(wallet.reviews[0]!.technical[0], 'Technical details')
    assert.deepEqual(
      outcome.roots.map((r) => r.component),
      ['flight', 'hotel', 'tour', 'currency'],
    )
    const { dids } = world.deployment
    const expected: Record<Component, { actions: string[]; maxAmount?: number; refundable?: true; level?: string; bar: number }> = {
      flight: { actions: ['flight.book'], maxAmount: 350, refundable: true, level: 'medium', bar: 0.7 },
      hotel: { actions: ['hotel.reserve'], maxAmount: 450, level: 'high', bar: 0.8 },
      tour: { actions: ['tour.book'], maxAmount: 80, refundable: true, level: 'low', bar: 0.6 },
      currency: { actions: ['currency.quote'], bar: 0.5 },
    }
    for (const root of outcome.roots) {
      const verified = await verifyMandate(assistant.actor, root.jwt, { delegate: assistant.identifier.did, statusChecker })
      assert.equal(verified.ok, true, `${root.component}: ${verified.reason}`)
      const delegation = verified.chain![0]!
      roots[root.component] = delegation
      const want = expected[root.component]
      assert.equal(root.hash, delegation.hash)
      assert.equal(delegation.issuer, dids.alice)
      assert.equal(delegation.onBehalfOf, dids.alice)
      assert.equal(delegation.subject, dids.assistant)
      assert.equal(delegation.parent, undefined)
      assert.deepEqual(delegation.actions, want.actions)
      assert.deepEqual(delegation.constraints, {
        traveller: 'Alice',
        city: 'London',
        dates: TRIP,
        ...(want.maxAmount !== undefined ? { maxAmount: eur(want.maxAmount) } : {}),
        ...(want.refundable ? { refundable: true } : {}),
      })
      const terms = delegation.terms as Record<string, unknown> & { risk?: { level: string }; technical: { bar: number } }
      assert.equal(terms.mandateId, outcome.mandateId)
      assert.equal(terms.component, root.component)
      assert.equal(terms.required, true)
      assert.equal(terms.risk?.level, want.level)
      assert.equal(terms.technical.bar, want.bar)
      // The arbiters are signed in the root of each booking; a quote has none.
      assert.deepEqual(terms.arbiters, want.level ? request.arbiters : undefined)
      assert.equal(delegation.expiresAt - delegation.issuedAt, 7 * DAY)
      assert.equal(Number(delegation.credential.credentialStatus?.statusListIndex), outcome.statusIndex, 'one status entry for all the roots')
    }
    const kept = (await signedMandates(alice)).map((vc) => credentialJwt(vc))
    assert.ok(outcome.roots.every((r) => kept.includes(r.jwt)), 'her wallet keeps a copy of each root')

    const elsewhere = await verifyMandate(assistant.actor, outcome.roots[0]!.jwt, { delegate: dids.hotel, statusChecker })
    assert.equal(elsewhere.reason, REASON.delegationAudience)
  })

  it('is verified by the assistant: the roots it asked for, with the levels the rule gives their facts', async () => {
    const verified = await verifySignedMandate(assistant, signed, request, { statusChecker })
    assert.ok(verified.ok, verified.ok ? '' : verified.reason)
    assert.equal(verified.mandate.id, signed.mandateId)
    assert.deepEqual(
      verified.mandate.parts.map((p) => [p.component, p.risk?.level ?? 'quote', p.bar, p.required, p.delegation?.hash]),
      [
        ['flight', 'medium', 0.7, true, roots.flight.hash],
        ['hotel', 'high', 0.8, true, roots.hotel.hash],
        ['tour', 'low', 0.6, true, roots.tour.hash],
        ['currency', 'quote', 0.5, true, roots.currency.hash],
      ],
    )
  })

  it('lets Alice raise a level freely; both levels are recorded in the root', async () => {
    const wallet = alicesWallet([{ component: 'tour', level: 'high' }, 'sign'])
    const outcome = await wallet.sign(request)
    assert.ok(outcome.signed)
    assert.deepEqual(wallet.warnings, [], 'no warning for a raise')
    assert.equal(wallet.reviews.length, 2)
    assert.ok(wallet.reviews[1]!.lines.includes('               3. A refundable tour, for at most €80. Risk: high, raised by you from low.'))
    const tour = outcome.roots.find((r) => r.component === 'tour')!
    assert.deepEqual(riskOf(tour.jwt), {
      facts: { amount: eur(80), nonRefundableAllowed: false, context: [] },
      points: { amount: 0, nonRefundable: 0, context: 0, total: 0 },
      computed: 'low',
      override: { from: 'low', to: 'high' },
      level: 'high',
    })
    const parsed = parseDelegation(tour.jwt)
    assert.ok(parsed.ok)
    assert.deepEqual((parsed.delegation.terms as { technical: unknown }).technical, { bar: 0.8, strongEndorsements: 1, computedBar: 0.6 })
    const verified = await verifySignedMandate(assistant, outcome, request, { statusChecker })
    assert.ok(verified.ok, verified.ok ? '' : verified.reason)
    assert.equal(verified.mandate.parts.find((p) => p.component === 'tour')!.bar, 0.8)
  })

  it('lowers a level only after Alice confirms the warning, which the root records', async () => {
    const wallet = alicesWallet([{ component: 'hotel', level: 'medium' }, { component: 'hotel', level: 'medium' }, 'sign'], [false, true])
    const outcome = await wallet.sign(request)
    assert.ok(outcome.signed)
    const warning = [
      'Lowering the hotel to medium lets the assistant pick hotels with weaker backing.',
      "Technical details: the bar drops from 0.8 to 0.7: the agent's issuer may stand 2 strong endorsements (0.85 each) from an anchor of the assistant, instead of 1.",
    ]
    assert.deepEqual(wallet.warnings, [warning, warning])
    // Not confirmed the first time: nothing changes, and the wallet says so.
    assert.deepEqual(wallet.reviews[1]!.notices, ['No change: the hotel stays high.'])
    assert.ok(wallet.reviews[1]!.lines.includes('               2. A hotel, which may be non-refundable, for at most €450. Risk: high.'))
    assert.ok(wallet.reviews[2]!.lines.includes('               2. A hotel, which may be non-refundable, for at most €450. Risk: medium, lowered by you from high.'))
    const hotel = outcome.roots.find((r) => r.component === 'hotel')!
    assert.deepEqual(riskOf(hotel.jwt)!.override, { from: 'high', to: 'medium', warning: warning[0] })
    assert.equal(riskOf(hotel.jwt)!.level, 'medium')
    const verified = await verifySignedMandate(assistant, outcome, request, { statusChecker })
    assert.ok(verified.ok, verified.ok ? '' : verified.reason)
    assert.equal(verified.mandate.parts.find((p) => p.component === 'hotel')!.bar, 0.7)
  })

  it('takes back a change of level, and refuses one it cannot make', async () => {
    const wallet = alicesWallet([
      { component: 'flight', level: 'high' },
      { component: 'flight', level: 'medium' },
      { component: 'currency', level: 'low' },
      'sign',
    ])
    const outcome = await wallet.sign(request)
    assert.ok(outcome.signed)
    assert.equal(riskOf(outcome.roots[0]!.jwt)!.override, undefined, 'back to the level of the rule')
    assert.deepEqual(wallet.reviews[3]!.notices, ['No change: currency is not a booking of this mandate, or low is not low, medium or high.'])
  })

  it('is refused by the assistant when the roots are not the mandate it asked for', async () => {
    const check = async (mandate: Pick<SignedMandate, 'mandateId' | 'roots'>, asked: MandateRequest = request) => {
      const verified = await verifySignedMandate(assistant, mandate, asked, { statusChecker })
      assert.equal(verified.ok, false)
      return verified.ok ? '' : verified.reason
    }
    assert.equal(await check({ ...signed, roots: signed.roots.slice(0, 3) }), 'the roots are for flight, hotel, tour, not for flight, hotel, tour, currency')
    // A root of another mandate of Alice's.
    const other = await alicesWallet(['sign']).sign(request)
    assert.ok(other.signed)
    const mixed = { ...signed, roots: signed.roots.map((r) => (r.component === 'hotel' ? other.roots[1]! : r)) }
    assert.equal(await check(mixed), 'the root of the hotel: its terms (id, part, arbiters, risk, bar) are not those the rule gives the request')
    // Another cap than the one the assistant asked for.
    const cheaper = { ...request, components: request.components.map((c) => (c.component === 'hotel' ? { ...c, cap: eur(400) } : c)) }
    assert.equal(await check(signed, cheaper), 'the root of the hotel: its constraints are not those of the request')
    // A lowering without the warning Alice confirmed, as a faulty wallet would sign it.
    const terms = { ...plannedRoots(request, 'urn:uuid:faulty')[1]!.terms }
    terms.risk = { ...terms.risk!, override: { from: 'high', to: 'low' }, level: 'low' }
    const statusList = aliceStatusList(alice, world.deployment)
    const faulty = credentialJwt(
      await issueDelegation(alice.actor, {
        issuer: alice.identifier.did,
        subject: assistant.identifier.did,
        onBehalfOf: alice.identifier.did,
        actions: ['hotel.reserve'],
        constraints: plannedRoots(request, 'urn:uuid:faulty')[1]!.constraints,
        terms: { ...terms },
        expirationDate: new Date(Date.now() + DAY),
        credentialStatus: statusList.entry(statusList.allocateIndex()),
      }),
    )
    const rest = plannedRoots(request, 'urn:uuid:faulty').filter((r) => r.component !== 'hotel')
    assert.equal(rest.length, 3)
    const lowered = { mandateId: 'urn:uuid:faulty', roots: signed.roots.map((r) => (r.component === 'hotel' ? { component: 'hotel' as const, jwt: faulty, hash: jwtHash(faulty) } : r)) }
    assert.equal(await check(lowered), 'an override is not one Alice may make: invalid override: a lowering needs the warning the principal confirmed')
  })

  it('runs as a process of its own: --yes signs, --level changes a level, Alice answers in the terminal, "n" declines', async () => {
    const requestFile = path.join(data.dir, 'mandate-request.json')
    writeFileSync(requestFile, JSON.stringify(request))
    const verifyFile = async (file: string) => {
      const mandate = JSON.parse(readFileSync(file, 'utf8')) as SignedMandate
      const verified = await verifySignedMandate(assistant, mandate, request, { statusChecker })
      assert.ok(verified.ok, verified.ok ? '' : verified.reason)
      return { mandate, bars: verified.mandate.parts.map((p) => p.bar) }
    }

    const outFile = path.join(data.dir, 'mandate.json')
    const approved = await runWallet(['sign', '--request', requestFile, '--out', outFile, '--yes', '--data', dataDir])
    assert.equal(approved.code, 0, approved.stderr)
    assert.match(approved.stdout, /Trip:\s+Alice to London, 12 December 2026 to 14 December 2026/)
    assert.match(approved.stdout, /2\. A hotel, which may be non-refundable, for at most €450\. Risk: high\./)
    assert.match(approved.stdout, /Approved with --yes\./)
    assert.match(approved.stdout, /Signed with Alice's key: mandate urn:uuid:\S+, 4 roots \(flight, hotel, tour, currency\)/)
    const { mandate, bars } = await verifyFile(outFile)
    assert.deepEqual(bars, [0.7, 0.8, 0.6, 0.5])

    const loweredFile = path.join(data.dir, 'lowered.json')
    const lowered = await runWallet(['sign', '--request', requestFile, '--out', loweredFile, '--yes', '--level', 'hotel=medium', '--data', dataDir])
    assert.equal(lowered.code, 0, lowered.stderr)
    assert.match(lowered.stdout, /Changed with --level: hotel medium\.\n\nLowering the hotel to medium lets the assistant pick hotels with weaker backing\./)
    assert.match(lowered.stdout, /Confirmed with --yes\./)
    assert.match(lowered.stdout, /Risk: medium, lowered by you from high\./)
    assert.deepEqual((await verifyFile(loweredFile)).bars, [0.7, 0.7, 0.6, 0.5])

    // Alice asks for the details, lowers the hotel, confirms, signs: several answers at once.
    const typedFile = path.join(data.dir, 'typed.json')
    const typed = await runWallet(['sign', '--request', requestFile, '--out', typedFile, '--data', dataDir], 'details\nhotel medium\ny\ny\n')
    assert.equal(typed.code, 0, typed.stderr)
    assert.match(typed.stdout, new RegExp(`${escape(REVIEW_QUESTION)}\\nTechnical details\\n`))
    assert.match(typed.stdout, /Lower it\? \[y\/N\] /)
    assert.match(typed.stdout, /Risk: medium, lowered by you from high\./)
    assert.deepEqual((await verifyFile(typedFile)).bars, [0.7, 0.7, 0.6, 0.5])

    const declinedFile = path.join(data.dir, 'declined.json')
    const declined = await runWallet(['sign', '--request', requestFile, '--out', declinedFile, '--data', dataDir], 'n\n')
    assert.equal(declined.code, DECLINED_EXIT_CODE, declined.stderr)
    assert.match(declined.stdout, new RegExp(`${escape(REVIEW_QUESTION)}Declined: nothing was signed\\.`))
    assert.equal(existsSync(declinedFile), false)
    // No answer at all (the end of the input) declines too.
    const silent = await runWallet(['sign', '--request', requestFile, '--out', declinedFile, '--data', dataDir])
    assert.equal(silent.code, DECLINED_EXIT_CODE, silent.stderr)
    assert.equal(existsSync(declinedFile), false)

    const listed = await runWallet(['list', '--data', dataDir])
    assert.equal(listed.code, 0, listed.stderr)
    assert.match(
      listed.stdout,
      new RegExp(`${escape(mandate.mandateId)}  to AI Assistant: flight \\(flight\\.book\\), hotel \\(hotel\\.reserve\\), tour \\(tour\\.book\\), currency \\(currency\\.quote\\); until \\S+\\n`),
    )

    const revoked = await runWallet(['revoke', mandate.mandateId, '--data', dataDir])
    assert.equal(revoked.code, 0, revoked.stderr)
    assert.match(revoked.stdout, new RegExp(`Revoked mandate ${escape(mandate.mandateId)} \\(4 roots\\): status index ${mandate.statusIndex}, transaction 0x[0-9a-f]+`))
    const relisted = await runWallet(['list', '--data', dataDir])
    assert.match(relisted.stdout, new RegExp(`${escape(mandate.mandateId)}  to AI Assistant: .*; REVOKED\\n`))
    for (const root of mandate.roots) {
      const verified = await verifyMandate(assistant.actor, root.jwt, { delegate: assistant.identifier.did, statusChecker })
      assert.equal(verified.reason, REASON.delegationRevoked, root.component)
    }
  })

  describe("Alice's approval of a plan (D0′)", () => {
    before(async () => {
      const verified = await verifySignedMandate(assistant, signed, request, { statusChecker })
      assert.ok(verified.ok, verified.ok ? '' : verified.reason)
      verifiedMandate = verified.mandate
    })

    /** Alice's wallet for plans: she approves them, or not; the reviews she was shown. */
    function plansWallet(approve: boolean) {
      const reviews: PlanReview[] = []
      const run = (value: unknown) => approvePlan(alice, world.deployment, value, { nameOf, review: async (review) => (reviews.push(review), approve) })
      return { run, reviews }
    }

    it("assesses each booking on the sum per agent, after Alice's change: she is asked for a high booking, and for an agent that clears only a bar she lowered", () => {
      const facts = (amount: number, nonRefundableAllowed = false) => ({ amount: eur(amount), nonRefundableAllowed, context: [] })
      const [flight, hotel, tour] = [bookingRisk(facts(350)), bookingRisk(facts(450, true)), bookingRisk(facts(80))]
      assert.deepEqual(
        assessPlan([
          { agent: 'did:example:flight', score: 1, risk: flight },
          { agent: 'did:example:hotel', score: 0.9, risk: hotel },
          { agent: 'did:example:tours', score: 0.888, risk: tour },
        ]),
        [
          { computed: 'medium', level: 'medium', bar: 0.7, eligible: true },
          { computed: 'high', level: 'high', bar: 0.8, eligible: true, approval: 'high' },
          { computed: 'low', level: 'low', bar: 0.6, eligible: true },
        ],
      )
      // The hotel lowered to medium: an agent at 0.75 qualifies only because of it; one at 0.85 would anyway.
      const lowered = bookingRisk(facts(450, true), { from: 'high', to: 'medium', warning: loweringWarning('hotel', 'high', 'medium')[0]! })
      assert.deepEqual(assessPlan([{ agent: 'did:example:hotel', score: 0.75, risk: lowered }]), [
        { computed: 'high', level: 'medium', bar: 0.7, eligible: true, approval: 'lowering' },
      ])
      assert.deepEqual(assessPlan([{ agent: 'did:example:hotel', score: 0.85, risk: lowered }]), [{ computed: 'high', level: 'medium', bar: 0.7, eligible: true }])
      // Below the bar, an agent is not eligible, whatever Alice would say; a score equal to the bar clears it.
      assert.equal(assessPlan([{ agent: 'did:example:hotel', score: 0.63, risk: hotel }])[0]!.eligible, false)
      assert.equal(assessPlan([{ agent: 'did:example:tours', score: 0.6, risk: tour }])[0]!.eligible, true)
      // One agent for the flight and the tour: €430 between them, so the tour counts as medium; with the hotel, €530: both high.
      const one = 'did:example:one'
      assert.deepEqual(
        assessPlan([
          { agent: one, score: 0.888, risk: flight },
          { agent: one, score: 0.888, risk: tour },
        ]).map((a) => [a.computed, a.bar]),
        [
          ['medium', 0.7],
          ['medium', 0.7],
        ],
      )
      assert.deepEqual(
        assessPlan([
          { agent: one, score: 0.9, risk: hotel },
          { agent: one, score: 0.9, risk: tour },
        ]).map((a) => [a.computed, a.approval]),
        [
          ['high', 'high'],
          ['high', 'high'],
        ],
      )
    })

    it('refuses a plan it cannot show faithfully, or that does not fit the mandate, before asking Alice', async () => {
      const elsewhere = (await storedMandates(alice))
        .filter((m) => m.mandateId !== signed.mandateId)
        .flatMap((m) => m.roots)
        .find((r) => r.component === 'hotel')!.hash
      const unfit = (text: string) => new RegExp(`^the plan does not fit the mandate: ${escape(text)}$`)
      const cases: Array<[unknown, RegExp]> = [
        [{ ...planRequest(), note: 'Alice approved it already' }, /^the wallet cannot show this plan: unknown field "note"$/],
        [withBooking('hotel', { offerId: 'HRA-STRAND-2N\n  Why:         nothing to worry about' }), /hotel: offerId must be a short id, without spaces/],
        [withBooking('hotel', { description: 'The best room in London' }), /hotel: unknown field "description"/],
        [withBooking('hotel', { score: 2 }), /hotel: score must be a number from 0 to 1/],
        [withBooking('hotel', { agent: 'Hotel Reservation Agent' }), /hotel: agent must be a DID/],
        [withBooking('hotel', { price: 390 }), /hotel: price: /],
        [withBooking('hotel', { component: 'car' }), /booking 2: unknown part "car"/],
        [{ ...planRequest(), bookings: [] }, /bookings must be a non-empty list/],
        [{ ...planRequest(), bookings: [planRequest().bookings[1], planRequest().bookings[1]] }, /a part is listed twice/],
        // The root of another part, or of another mandate.
        [withBooking('hotel', { root: roots.flight.hash }), unfit(`the hotel: ${roots.flight.hash} is not the root of the hotel in your mandate ${signed.mandateId}`)],
        [withBooking('hotel', { root: elsewhere }), unfit(`the hotel: ${elsewhere} is not the root of the hotel in your mandate ${signed.mandateId}`)],
        [{ ...planRequest(), mandateId: 'urn:uuid:another' }, /^the plan does not fit the mandate: the flight: \S+ is not the root of the flight in your mandate urn:uuid:another; /],
        // Bookings outside their root.
        [withBooking('hotel', { price: eur(460) }), unfit("the hotel: maxAmount: €460 is above the parent's €450")],
        [withBooking('tour', { dates: { from: '2026-12-11', to: '2026-12-13' } }), unfit("the tour: dates: 2026-12-11 to 2026-12-13 is not within the parent's 2026-12-12 to 2026-12-14")],
        [withBooking('flight', { refundable: false }), unfit('the flight: the offer cannot be refunded, and your mandate wants it refundable')],
        // An agent below the bar of its booking: Alice cannot make it eligible.
        [withBooking('hotel', { score: 0.63 }), unfit('the agent of the hotel (score 0.63) does not clear the bar')],
      ]
      const wallet = plansWallet(true)
      for (const [value, error] of cases) {
        const outcome = await wallet.run(value)
        assert.equal(outcome.approved, false)
        assert.match(!outcome.approved ? outcome.reason : '', error)
      }
      assert.deepEqual(wallet.reviews, [], 'Alice was never asked')
    })

    it('shows the plan from a fixed template, with why Alice is asked and the technical details on request; signs nothing when she declines', async () => {
      const { dids } = world.deployment
      const before = (await signedMandates(alice)).length
      const wallet = plansWallet(false)
      const outcome = await wallet.run(planRequest())
      assert.equal(outcome.approved, false)
      assert.equal(!outcome.approved && outcome.reason, 'declined')
      assert.deepEqual(wallet.reviews[0]!.lines, [
        'Plan of AI Assistant, to be approved by Alice',
        '  Bookings:    1. The flight: offer FBA-FCO-LHR-1212 from Flight Booking Agent, €320, refundable, 12 December 2026 to 14 December 2026. Risk: medium.',
        '               2. The hotel: offer HRA-STRAND-2N from Hotel Reservation Agent, €390, non-refundable, 12 December 2026 to 14 December 2026. Risk: high.',
        '               3. The tour: offer LTA-WESTMINSTER-1313 from Local Tours Agent, €60, refundable, on 13 December 2026. Risk: low.',
        '  Total:       €770',
        '  Why:         The hotel is high risk.',
        '  Approving:   lets AI Assistant book each offer above from its agent, at its price, once.',
        '  Revocable:   yes, with the mandate, at any time',
      ])
      assert.deepEqual(wallet.reviews[0]!.technical, [
        'Technical details',
        '  Plan:        one approval (D0′) per booking: a root of its own that narrows the root of its part; one booking per approval',
        `  flight:      narrows ${roots.flight.hash}: maxAmount €320, dates 2026-12-12 to 2026-12-14, offerId FBA-FCO-LHR-1212, agent ${dids.flight}`,
        "               level medium on the sum per agent; bar 0.7; the agent's score in the assistant's Web of Trust: 1",
        `  hotel:       narrows ${roots.hotel.hash}: maxAmount €390, dates 2026-12-12 to 2026-12-14, offerId HRA-STRAND-2N, agent ${dids.hotel}`,
        "               level high on the sum per agent; bar 0.8; the agent's score in the assistant's Web of Trust: 0.9",
        `  tour:        narrows ${roots.tour.hash}: maxAmount €60, dates 2026-12-13 to 2026-12-13, offerId LTA-WESTMINSTER-1313, agent ${dids.tours}`,
        "               level low on the sum per agent; bar 0.6; the agent's score in the assistant's Web of Trust: 0.888",
      ])
      // An agent missing from Alice's address book is shown by its DID, never by a name it gives itself.
      const stranger = 'did:ethr:0x7a69:0x00000000000000000000000000000000000000a1'
      await wallet.run(withBooking('tour', { agent: stranger }))
      assert.equal(
        wallet.reviews[1]!.lines[3],
        `               3. The tour: offer LTA-WESTMINSTER-1313 from an agent not in your address book (${stranger}), €60, refundable, on 13 December 2026. Risk: low.`,
      )
      // Without the hotel, no booking needs her approval: the wallet says so.
      await wallet.run({ ...planRequest(), bookings: planRequest().bookings.filter((b) => b.component !== 'hotel') })
      assert.ok(wallet.reviews[2]!.lines.includes('  Why:         No booking needs it, but the assistant asks.'))
      assert.equal((await signedMandates(alice)).length, before, 'nothing was signed')
    })

    it("signs one approval per booking with Alice's key, when she approves: a root of its own that narrows the root of its part to the booking", async () => {
      const { dids } = world.deployment
      const outcome = await plansWallet(true).run(planRequest())
      assert.ok(outcome.approved, outcome.approved ? '' : outcome.reason)
      approvals = outcome.approvals
      assert.deepEqual(
        approvals.map((a) => [a.component, a.narrows, a.hash]),
        BOOKINGS.map(({ service }, i) => [service, roots[service].hash, jwtHash(approvals[i]!.jwt)]),
      )
      for (const [i, booking] of planRequest().bookings.entries()) {
        const verified = await verifyMandate(assistant.actor, approvals[i]!.jwt, { delegate: dids.assistant, statusChecker })
        assert.equal(verified.ok, true, `${booking.component}: ${verified.reason}`)
        const approval = verified.chain![0]!
        const root = roots[booking.component]
        assert.equal(approval.issuer, dids.alice)
        assert.equal(approval.onBehalfOf, dids.alice)
        assert.equal(approval.subject, dids.assistant)
        assert.equal(approval.parent, undefined, 'a root of its own')
        assert.deepEqual(approval.actions, root.actions)
        // The root's constraints (the flight stays refundable), narrowed to the booking and pinned to its offer and agent.
        assert.deepEqual(approval.constraints, { ...root.constraints, maxAmount: booking.price, dates: booking.dates, offerId: booking.offerId, agent: booking.agent })
        assert.deepEqual(approval.terms, { narrows: root.hash, mandateId: signed.mandateId, component: booking.component, required: true, arbiters: request.arbiters })
        assert.equal(approval.expiresAt, root.expiresAt)
        assert.deepEqual(approval.credential.credentialStatus, root.credential.credentialStatus, 'revoking the mandate revokes the approval')
      }
      const verified = await verifyApprovals(assistant, approvals, planRequest(), verifiedMandate, { statusChecker, schemasOf })
      assert.ok(verified.ok, verified.ok ? '' : verified.reason)
      assert.deepEqual(
        verified.approvals.map((a) => [a.component, a.narrows, a.delegation.hash]),
        approvals.map((a) => [a.component, a.narrows, a.hash]),
      )
      // Her wallet keeps them with the mandate.
      const stored = (await storedMandates(alice)).find((m) => m.mandateId === signed.mandateId)!
      assert.deepEqual(
        stored.approvals.map((a) => [a.component, a.hash, a.narrows, a.offerId, a.agent]),
        planRequest().bookings.map((b, i) => [b.component, approvals[i]!.hash, b.root, b.offerId, b.agent]),
      )
    })

    it('is refused by the assistant when the approvals are not those of its plan', async () => {
      const { dids } = world.deployment
      const check = async (given: ReadonlyArray<Pick<SignedApproval, 'component' | 'jwt'>>, plan = planRequest()) => {
        const verified = await verifyApprovals(assistant, given, plan, verifiedMandate, { statusChecker, schemasOf })
        assert.equal(verified.ok, false)
        return verified.ok ? '' : verified.reason
      }
      const forHotel = (jwt: string) => approvals.map((a) => (a.component === 'hotel' ? { component: a.component, jwt } : a))
      /** An approval of the hotel signed outside Alice's wallet, as a faulty wallet would sign it. */
      const signHotel = async (signer: WorldActor, options: { price?: Money; status?: false } = {}) => {
        const booking = { ...planRequest().bookings[1]!, ...(options.price ? { price: options.price } : {}) }
        const status = roots.hotel.credential.credentialStatus
        return credentialJwt(
          await issueDelegation(signer.actor, {
            issuer: signer.identifier.did,
            subject: dids.assistant,
            onBehalfOf: signer.identifier.did,
            actions: [...roots.hotel.actions],
            constraints: approvalConstraints(roots.hotel.constraints, booking),
            terms: { narrows: roots.hotel.hash, mandateId: signed.mandateId, component: 'hotel', required: true, arbiters: request.arbiters },
            expirationDate: new Date(roots.hotel.expiresAt),
            ...(options.status === false || !status ? {} : { credentialStatus: status }),
          }),
        )
      }
      assert.equal(await check(approvals.slice(0, 2)), 'the approvals are for flight, hotel, not for flight, hotel, tour')
      // Alice approved the hotel at €390: not at another price.
      assert.equal(await check(approvals, withBooking('hotel', { price: eur(380) })), 'the approval of the hotel: its constraints are not the booking of the plan')
      // Her approval of the flight, given for the hotel.
      assert.equal(await check(forHotel(approvals[0]!.jwt)), 'the approval of the hotel: its terms (the root it narrows, the mandate, the part, the arbiters) are not those of the plan')
      assert.equal(await check(forHotel(await signHotel(assistant, { status: false }))), 'the approval of the hotel: signed by another principal')
      assert.equal(
        await check(forHotel(await signHotel(alice, { status: false }))),
        "the approval of the hotel: its status entry is not the mandate's, so revoking the mandate would not revoke it",
      )
      // Above the cap of the hotel: the plan asks for it, Alice's key signed it, but it does not narrow the root.
      assert.equal(
        await check(forHotel(await signHotel(alice, { price: eur(460) })), withBooking('hotel', { price: eur(460) })),
        "the approval of the hotel: it does not narrow the root of the hotel: maxAmount: €460 is above the parent's €450",
      )
    })

    it('runs as a process of its own: --yes approves, Alice asks for the details then approves, "n" declines, a plan that does not fit is refused', async () => {
      const requestFile = path.join(data.dir, 'plan-request.json')
      writeFileSync(requestFile, JSON.stringify(planRequest()))
      const verifyFile = async (file: string) => {
        const written = JSON.parse(readFileSync(file, 'utf8')) as { approvals: SignedApproval[] }
        const verified = await verifyApprovals(assistant, written.approvals, planRequest(), verifiedMandate, { statusChecker, schemasOf })
        assert.ok(verified.ok, verified.ok ? '' : verified.reason)
      }

      const outFile = path.join(data.dir, 'approvals.json')
      const approved = await runWallet(['approve', '--request', requestFile, '--out', outFile, '--yes', '--data', dataDir])
      assert.equal(approved.code, 0, approved.stderr)
      assert.match(approved.stdout, /2\. The hotel: offer HRA-STRAND-2N from Hotel Reservation Agent, €390, non-refundable, 12 December 2026 to 14 December 2026\. Risk: high\./)
      assert.match(approved.stdout, /Why:\s+The hotel is high risk\./)
      assert.match(approved.stdout, /Approved with --yes\./)
      assert.match(approved.stdout, /Approved with Alice's key: 3 approvals \(flight, hotel, tour\), one booking each/)
      await verifyFile(outFile)

      const typedFile = path.join(data.dir, 'approvals-typed.json')
      const typed = await runWallet(['approve', '--request', requestFile, '--out', typedFile, '--data', dataDir], 'details\ny\n')
      assert.equal(typed.code, 0, typed.stderr)
      assert.match(typed.stdout, new RegExp(`${escape(APPROVAL_QUESTION)}\\nTechnical details\\n`))
      await verifyFile(typedFile)

      const declinedFile = path.join(data.dir, 'approvals-declined.json')
      const declined = await runWallet(['approve', '--request', requestFile, '--out', declinedFile, '--data', dataDir], 'n\n')
      assert.equal(declined.code, DECLINED_EXIT_CODE, declined.stderr)
      assert.match(declined.stdout, new RegExp(`${escape(APPROVAL_QUESTION)}Declined: nothing was signed\\.`))
      assert.equal(existsSync(declinedFile), false)

      const unfitFile = path.join(data.dir, 'plan-unfit.json')
      writeFileSync(unfitFile, JSON.stringify(withBooking('hotel', { price: eur(460) })))
      const unfit = await runWallet(['approve', '--request', unfitFile, '--out', declinedFile, '--yes', '--data', dataDir])
      assert.equal(unfit.code, 1, unfit.stderr)
      assert.match(unfit.stdout, /^the plan does not fit the mandate: the hotel: maxAmount: €460 is above the parent's €450$/m)
      assert.doesNotMatch(unfit.stdout, /Approved/)
      assert.equal(existsSync(declinedFile), false)

      const listed = await runWallet(['list', '--data', dataDir])
      assert.equal(listed.code, 0, listed.stderr)
      assert.match(
        listed.stdout,
        new RegExp(
          `${escape(signed.mandateId)}  to AI Assistant: [^\\n]*; approved: flight: FBA-FCO-LHR-1212 from Flight Booking Agent, ` +
            'hotel: HRA-STRAND-2N from Hotel Reservation Agent, tour: LTA-WESTMINSTER-1313 from Local Tours Agent[,;]',
        ),
      )
    })
  })

  describe("the assistant's delegations", () => {
    const targetOf = (agent: AgentId, action: Action): DelegationTarget => ({
      did: world.deployment.dids[agent],
      name: AGENTS[agent].name,
      action,
      schemas: actionSchemasOf(AGENTS[agent].skill),
      arbiter: world.deployment.dids.arbiter,
    })
    const plan = (): PlannedDelegation[] =>
      BOOKINGS.map(({ agent, service, action }) => {
        const planned = planDelegation(roots[service], targetOf(agent, action))
        assert.ok(planned.ok, planned.ok ? '' : planned.errors.join('; '))
        return planned.delegation
      })

    /** The agent's check of a booking request under `chain`. */
    async function agentCheck(agent: AgentId, chain: string[], d1: { hash: string }, taskId: string, action: Action, constraints: Record<string, unknown>) {
      const agentActor = await openWorldActor(world.deployment, agent)
      try {
        return await authorizeDelegatedRequest(
          agentActor.actor,
          chain,
          { signer: assistant.identifier.did, audience: world.deployment.dids[agent], action, constraints, taskId, contextId: taskId, authorization: d1.hash },
          {
            schemas: actionSchemasOf(AGENTS[agent].skill),
            statusChecker: createStatusChecker({ provider: agentActor.actor.provider, chainId: world.deployment.network.chainId }),
            maxDepth: 2,
            ledger: new SpendingLedger(),
            acceptedArbiters: AGENTS[agent].acceptedArbiters.map((arbiter) => world.deployment.dids[arbiter]),
          },
        )
      } finally {
        await agentActor.actor.close()
      }
    }

    it('plans each D1 under the root of its own part: its cap, and refundable where Alice wants it', () => {
      const planned = plan()
      assert.deepEqual(
        planned.map((d) => [d.root.hash, d.budget.amount, d.constraints.refundable]),
        [
          [roots.flight.hash, 350, true],
          [roots.hotel.hash, 450, undefined],
          [roots.tour.hash, 80, true],
        ],
      )
      for (const d of planned) assert.deepEqual(d.constraints, d.root.constraints)
    })

    it('signs the D1s, bound to the task, and each agent accepts its chain for its offer', async () => {
      const taskId = randomTaskId()
      const planned = plan()
      const issued = await issueTaskDelegations(assistant, world.deployment, planned, taskId)
      for (const [i, { agent, service, action, price }] of BOOKINGS.entries()) {
        const d1 = issued[i]!
        const parsed = parseDelegation(d1.jwt)
        assert.ok(parsed.ok)
        assert.equal(parsed.delegation.issuer, assistant.identifier.did)
        assert.equal(parsed.delegation.subject, world.deployment.dids[agent])
        assert.equal(parsed.delegation.parent, roots[service].hash, 'the root of its own part')
        assert.equal(parsed.delegation.taskId, taskId)
        assert.deepEqual(parsed.delegation.actions, [action])
        assert.deepEqual(parsed.delegation.terms, { arbiter: world.deployment.dids.arbiter })
        assert.ok(parsed.delegation.expiresAt - parsed.delegation.issuedAt <= 3600 * 1000)
        const result = await agentCheck(agent, [roots[service].jwt, d1.jwt], d1, taskId, action, { ...planned[i]!.constraints, maxAmount: eur(price) })
        assert.equal(result.ok, true, `${agent}: ${result.reason} ${JSON.stringify(result.details)}`)
        assert.deepEqual(result.reservation?.amount, eur(price))
        assert.equal(result.arbiter, world.deployment.dids.arbiter)
      }
    })

    it("refuses a booking outside its root: another part's root, a higher price, a non-refundable booking", async () => {
      const taskId = randomTaskId()
      const planned = plan()
      const [flight] = await issueTaskDelegations(assistant, world.deployment, planned.slice(0, 1), taskId)
      const constraints = { ...planned[0]!.constraints, maxAmount: eur(320) }
      const underHotel = await agentCheck('flight', [roots.hotel.jwt, flight!.jwt], flight!, taskId, ACTION.flight, constraints)
      assert.equal(underHotel.reason, REASON.delegationBroken)
      const above = await agentCheck('flight', [roots.flight.jwt, flight!.jwt], flight!, taskId, ACTION.flight, { ...constraints, maxAmount: eur(360) })
      assert.equal(above.reason, REASON.requestOutsideDelegation)
      const nonRefundable = await agentCheck('flight', [roots.flight.jwt, flight!.jwt], flight!, taskId, ACTION.flight, { ...constraints, refundable: false })
      assert.equal(nonRefundable.reason, REASON.requestOutsideDelegation)
      assert.match(JSON.stringify(nonRefundable.details), /refundable/)
    })

    it("refuses a plan the root cannot back, that an agent's schema cannot check, or with an arbiter the root does not list", () => {
      const errorsOf = (root: Delegation, target: DelegationTarget) => {
        const planned = planDelegation(root, target)
        assert.equal(planned.ok, false)
        return planned.ok ? '' : planned.errors.join('; ')
      }
      assert.match(errorsOf(roots.currency, targetOf('flight', ACTION.flight)), /^the root has no budget: /)
      const narrow = { ...targetOf('flight', ACTION.flight), schemas: { 'flight.book': { constraints: { maxAmount: { rule: 'max' as const, type: 'money' as const } } } } }
      assert.match(errorsOf(roots.flight, narrow), /Flight Booking Agent, flight\.book: parent: unknown constraint "traveller"/)
      assert.match(errorsOf(roots.flight, { ...targetOf('currency', ACTION.flight) }), /no schema for the action "flight\.book"/)
      assert.match(errorsOf(roots.hotel, targetOf('flight', ACTION.flight)), /flight\.book/)
      assert.match(
        errorsOf(roots.flight, { ...targetOf('flight', ACTION.flight), arbiter: world.deployment.dids['tourism-board'] }),
        new RegExp(`Flight Booking Agent: the root does not list the arbiter ${escape(world.deployment.dids['tourism-board'])}`),
      )
    })

    it('revokes the mandate from the wallet, every root and approval in one transaction: the assistant, the agents and the wallet then refuse it', async () => {
      const taskId = randomTaskId()
      const planned = plan()
      const [d1] = await issueTaskDelegations(assistant, world.deployment, planned.slice(0, 1), taskId)
      // Any id of the mandate will do: here, the hash of Alice's approval of the hotel.
      const { gasUsed, roots: revokedRoots, mandateId } = await revokeMandate(alice, world.deployment, approvals[1]!.hash)
      assert.ok(gasUsed > 0n)
      assert.equal(revokedRoots, 4)
      assert.equal(mandateId, signed.mandateId)
      for (const component of ['flight', 'hotel', 'tour', 'currency'] as const) {
        const verified = await verifyMandate(assistant.actor, roots[component].jwt, { delegate: assistant.identifier.did, statusChecker })
        assert.equal(verified.reason, REASON.delegationRevoked, component)
      }
      const verified = await verifySignedMandate(assistant, signed, request, { statusChecker })
      assert.deepEqual(verified, { ok: false, reason: `the root of the flight: ${REASON.delegationRevoked}` })
      const result = await agentCheck('flight', [roots.flight.jwt, d1!.jwt], d1!, taskId, ACTION.flight, { ...planned[0]!.constraints, maxAmount: eur(320) })
      assert.equal(result.reason, REASON.delegationRevoked)
      assert.equal(result.details?.link, 0)
      // Her approvals share the entry of the mandate: revoked with it.
      for (const approval of approvals) {
        const verified = await verifyMandate(assistant.actor, approval.jwt, { delegate: assistant.identifier.did, statusChecker })
        assert.equal(verified.reason, REASON.delegationRevoked, `the approval of the ${approval.component}`)
      }
      const again = await approvePlan(alice, world.deployment, planRequest(), { nameOf, review: async () => true })
      assert.deepEqual(again, {
        approved: false,
        reason: 'the plan does not fit the mandate: the flight: the mandate was revoked; the hotel: the mandate was revoked; the tour: the mandate was revoked',
      })
    })
  })
})
