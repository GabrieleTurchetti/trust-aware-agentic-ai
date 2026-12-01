/**
 * Alice's mandate and the assistant's delegations, on a chain started by the
 * test: the wallet renders D0 from its fields and signs it with Alice's key
 * only if she agrees; the assistant verifies it, splits the budget, checks
 * and signs the D1s; each agent verifies its chain before it acts.
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import {
  authorizeDelegatedRequest,
  createStatusChecker,
  type Delegation,
  type LocalChain,
  parseDelegation,
  randomTaskId,
  REASON,
  SpendingLedger,
  startLocalChain,
  type StatusChecker,
  verifyMandate,
} from 'trust-aware-agentic-ai'
import { type DelegationTarget, issueTaskDelegations, planDelegations } from '../assistant/delegations.js'
import { mandateRequestFrom } from '../assistant/extract.js'
import { type World, setupWorld } from '../issuers/setup.js'
import { DECLINED_EXIT_CODE } from '../wallet/cli.js'
import { type MandateRequest, renderMandate, revokeMandate, signedMandates, signMandate } from '../wallet/mandate.js'
import { openWorldActor, type WorldActor } from '../world/actors.js'
import { ACTION, type Action, actionSchemasOf } from '../world/actions.js'
import { AGENTS, type AgentId, nameOfDid } from '../world/cast.js'
import { EXAMPLE_ROOT } from '../world/deployment.js'
import { TEST_AGENT_PORTS, TEST_CHAIN_PORTS, TEST_ISSUERS_WEB_PORTS, tempDir } from './helpers.js'

const eur = (amount: number) => ({ amount, currency: 'EUR' })
const DAY = 24 * 3600 * 1000

/** The agents the assistant delegates to, and the price of their offers. */
const BOOKINGS: Array<{ agent: AgentId; action: Action; price: number }> = [
  { agent: 'flight', action: ACTION.flight, price: 320 },
  { agent: 'hotel', action: ACTION.hotel, price: 390 },
  { agent: 'tours', action: ACTION.tour, price: 60 },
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

describe("Alice's mandate and the assistant's delegations", { timeout: 180_000 }, () => {
  const data = tempDir('mandate')
  const dataDir = path.join(data.dir, 'world')
  let chain: LocalChain | undefined
  let world: World
  let alice: WorldActor
  let assistant: WorldActor
  let statusChecker: StatusChecker
  let request: MandateRequest
  let mandate: Delegation

  const nameOf = (did: string) => nameOfDid(world.deployment.dids, did)
  const sign = (value: unknown, confirm: (lines: string[]) => Promise<boolean> = async () => true) =>
    signMandate(alice, world.deployment, value, { nameOf, confirm })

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
    request = mandateRequestFrom(
      { city: 'London', dates: { from: '2026-12-12', to: '2026-12-14' }, budget: eur(1000), services: ['flight', 'hotel', 'tour'] },
      { delegate: world.deployment.dids.assistant },
    )
  })

  after(async () => {
    await alice?.actor.close()
    await assistant?.actor.close()
    await chain?.stop()
    data.cleanup()
  })

  it('renders the mandate from its fields, with a fixed template', () => {
    const { dids } = world.deployment
    const lines = renderMandate(request, {
      principal: { name: 'Alice', did: dids.alice },
      delegateName: 'AI Assistant',
      expiresAt: new Date('2026-12-08T10:00:00Z'),
    })
    assert.deepEqual(lines, [
      'Mandate for AI Assistant, to be signed by Alice',
      `  From:        Alice (${dids.alice})`,
      `  To:          AI Assistant (${dids.assistant})`,
      '  It may:      book flights (flight.book)',
      '               reserve hotel rooms (hotel.reserve)',
      '               book tours (tour.book)',
      '  Traveller:   Alice',
      '  City:        London',
      '  Dates:       12 December 2026 to 14 December 2026',
      '  Spending:    at most €1,000 in all',
      '  Agents:      trust score at least 0.5 for quotes, 0.7 for bookings,',
      '               0.85 for bookings above €500',
      '  Valid until: 8 December 2026, 10:00 UTC (7 days)',
      '  Revocable:   yes, by Alice, at any time',
    ])
  })

  it('refuses requests it cannot show faithfully, before showing anything', async () => {
    const shown: string[][] = []
    const confirm = async (lines: string[]) => (shown.push(lines), true)
    const cases: Array<[unknown, RegExp]> = [
      [{ ...request, actions: ['hotel.reserve', 'car.rent'] }, /unknown action "car\.rent"/],
      [{ ...request, note: 'Alice already agreed to everything' }, /unknown field "note"/],
      [{ ...request, constraints: { ...request.constraints, city: 'London\n  Spending:    at most €1 in all' } }, /city must be a short plain text/],
      [{ ...request, constraints: (({ maxAmount: _m, ...rest }) => rest)(request.constraints) }, /missing "maxAmount"/],
      [{ ...request, constraints: { ...request.constraints, maxAmount: 1000 } }, /constraints: maxAmount: expected/],
      [{ ...request, constraints: { ...request.constraints, discount: 10 } }, /unknown constraint "discount"/],
      [{ ...request, validityDays: 90 }, /validityDays must be a whole number of days from 1 to 30/],
      [{ ...request, delegate: 'the assistant' }, /delegate must be a DID/],
    ]
    for (const [value, error] of cases) {
      const outcome = await sign(value, confirm)
      assert.equal(outcome.signed, false)
      assert.match(!outcome.signed ? outcome.reason : '', error)
    }
    assert.deepEqual(shown, [], 'Alice was never asked')
  })

  it('signs nothing when Alice declines', async () => {
    const before = await signedMandates(alice)
    const outcome = await sign(request, async () => false)
    assert.equal(outcome.signed, false)
    assert.equal(!outcome.signed && outcome.reason, 'declined')
    assert.equal((await signedMandates(alice)).length, before.length)
  })

  it("signs D0 with Alice's key when she agrees: the root of the chain, for 7 days, revocable", async () => {
    let shown: string[] = []
    const outcome = await sign(request, async (lines) => ((shown = lines), true))
    assert.ok(outcome.signed)
    assert.equal(shown[0], 'Mandate for AI Assistant, to be signed by Alice')

    const verified = await verifyMandate(assistant.actor, outcome.jwt, { delegate: assistant.identifier.did, statusChecker })
    assert.equal(verified.ok, true, verified.reason)
    mandate = verified.chain![0]!
    assert.equal(mandate.issuer, alice.identifier.did)
    assert.equal(mandate.onBehalfOf, alice.identifier.did)
    assert.equal(mandate.subject, assistant.identifier.did)
    assert.deepEqual(mandate.actions, request.actions)
    assert.deepEqual(mandate.constraints, request.constraints)
    assert.equal(mandate.parent, undefined)
    assert.equal(mandate.expiresAt - mandate.issuedAt, 7 * DAY)
    assert.equal(Number(mandate.credential.credentialStatus?.statusListIndex), outcome.statusIndex)
    assert.ok((await signedMandates(alice)).some((vc) => vc.proof?.jwt === outcome.jwt), 'her wallet keeps a copy')

    const elsewhere = await verifyMandate(assistant.actor, outcome.jwt, { delegate: world.deployment.dids.hotel, statusChecker })
    assert.equal(elsewhere.reason, REASON.delegationAudience)
  })

  it('runs as a process of its own: --yes signs, "n" declines', async () => {
    const requestFile = path.join(data.dir, 'mandate-request.json')
    const outFile = path.join(data.dir, 'mandate.json')
    writeFileSync(requestFile, JSON.stringify(request))

    const approved = await runWallet(['sign', '--request', requestFile, '--out', outFile, '--yes', '--data', dataDir])
    assert.equal(approved.code, 0, approved.stderr)
    assert.match(approved.stdout, /City:\s+London/)
    assert.match(approved.stdout, /Approved with --yes\./)
    const signed = JSON.parse(readFileSync(outFile, 'utf8')) as { jwt: string; hash: string }
    const verified = await verifyMandate(assistant.actor, signed.jwt, { delegate: assistant.identifier.did, statusChecker })
    assert.equal(verified.ok, true, verified.reason)

    const declinedFile = path.join(data.dir, 'declined.json')
    const declined = await runWallet(['sign', '--request', requestFile, '--out', declinedFile, '--data', dataDir], 'n\n')
    assert.equal(declined.code, DECLINED_EXIT_CODE, declined.stderr)
    assert.match(declined.stdout, /Sign this mandate\? \[y\/N\] Declined: nothing was signed\./)
    assert.equal(existsSync(declinedFile), false)

    const listed = await runWallet(['list', '--data', dataDir])
    assert.equal(listed.code, 0, listed.stderr)
    assert.match(listed.stdout, new RegExp(`${signed.hash}  to AI Assistant: flight\\.book, hotel\\.reserve, tour\\.book`))
  })

  describe("the assistant's delegations", () => {
    const targets = (): DelegationTarget[] =>
      BOOKINGS.map(({ agent, action }) => ({
        did: world.deployment.dids[agent],
        name: AGENTS[agent].name,
        action,
        schemas: actionSchemasOf(AGENTS[agent].skill),
      }))

    it('splits the budget 350 / 450 / 80, checks each D1 against D0 and the agent\'s schema, and the sum 880 ≤ 1,000', async () => {
      const plan = planDelegations(mandate, targets())
      assert.ok(plan.ok, plan.ok ? '' : plan.errors.join('; '))
      assert.deepEqual(plan.delegations.map((d) => d.budget.amount), [350, 450, 80])
      assert.deepEqual(plan.total, eur(880))
      assert.deepEqual(plan.limit, eur(1000))
    })

    it('signs the D1s, bound to the task, and each agent accepts its chain for its offer', async () => {
      const plan = planDelegations(mandate, targets())
      assert.ok(plan.ok)
      const taskId = randomTaskId()
      const issued = await issueTaskDelegations(assistant, world.deployment, mandate, plan.delegations, taskId)
      for (const [i, { agent, action, price }] of BOOKINGS.entries()) {
        const d1 = issued[i]!
        const parsed = parseDelegation(d1.jwt)
        assert.ok(parsed.ok)
        assert.equal(parsed.delegation.issuer, assistant.identifier.did)
        assert.equal(parsed.delegation.subject, world.deployment.dids[agent])
        assert.equal(parsed.delegation.parent, mandate.hash)
        assert.equal(parsed.delegation.taskId, taskId)
        assert.deepEqual(parsed.delegation.actions, [action])
        assert.ok(parsed.delegation.expiresAt - parsed.delegation.issuedAt <= 3600 * 1000)

        const agentActor = await openWorldActor(world.deployment, agent)
        try {
          const result = await authorizeDelegatedRequest(
            agentActor.actor,
            [mandate.jwt, d1.jwt],
            {
              signer: assistant.identifier.did,
              audience: world.deployment.dids[agent],
              action,
              constraints: { ...plan.delegations[i]!.constraints, maxAmount: eur(price) },
              taskId,
              contextId: taskId,
              authorization: d1.hash,
            },
            {
              schemas: actionSchemasOf(AGENTS[agent].skill),
              statusChecker: createStatusChecker({ provider: agentActor.actor.provider, chainId: world.deployment.network.chainId }),
              maxDepth: 2,
              ledger: new SpendingLedger(),
            },
          )
          assert.equal(result.ok, true, `${agent}: ${result.reason} ${JSON.stringify(result.details)}`)
          assert.deepEqual(result.reservation?.amount, eur(price))
        } finally {
          await agentActor.actor.close()
        }
      }
    })

    it("refuses a plan that overshoots D0, or that an agent's schema cannot check", () => {
      const over = planDelegations(mandate, targets(), { shares: { 'tour.book': 0.25 } })
      assert.equal(over.ok, false)
      assert.deepEqual(!over.ok && over.errors, ["the budgets sum to €1,050, above the parent's €1,000"])

      const [flight] = targets()
      const narrow = { ...flight!, schemas: { 'flight.book': { constraints: { maxAmount: { rule: 'max' as const, type: 'money' as const } } } } }
      const unchecked = planDelegations(mandate, [narrow])
      assert.equal(unchecked.ok, false)
      assert.match(!unchecked.ok ? unchecked.errors.join('; ') : '', /Flight Booking Agent, flight\.book: parent: unknown constraint "traveller"/)

      const currency = { did: world.deployment.dids.currency, name: 'Currency Conversion Agent', action: 'flight.book' as const, schemas: actionSchemasOf(AGENTS.currency.skill) }
      const quotesOnly = planDelegations(mandate, [currency])
      assert.match(!quotesOnly.ok ? quotesOnly.errors.join('; ') : '', /no schema for the action "flight\.book"/)
    })

    it('revokes the mandate from the wallet: the assistant and the agents then refuse it', async () => {
      const plan = planDelegations(mandate, targets())
      assert.ok(plan.ok)
      const taskId = randomTaskId()
      const [d1] = await issueTaskDelegations(assistant, world.deployment, mandate, plan.delegations.slice(0, 1), taskId)
      const { gasUsed } = await revokeMandate(alice, world.deployment, mandate.hash)
      assert.ok(gasUsed > 0n)

      const verified = await verifyMandate(assistant.actor, mandate.jwt, { delegate: assistant.identifier.did, statusChecker })
      assert.equal(verified.reason, REASON.delegationRevoked)

      const flight = await openWorldActor(world.deployment, 'flight')
      try {
        const result = await authorizeDelegatedRequest(
          flight.actor,
          [mandate.jwt, d1!.jwt],
          {
            signer: assistant.identifier.did,
            audience: world.deployment.dids.flight,
            action: ACTION.flight,
            constraints: { ...plan.delegations[0]!.constraints, maxAmount: eur(320) },
            taskId,
            contextId: taskId,
            authorization: d1!.hash,
          },
          {
            schemas: actionSchemasOf(AGENTS.flight.skill),
            statusChecker: createStatusChecker({ provider: flight.actor.provider, chainId: world.deployment.network.chainId }),
            ledger: new SpendingLedger(),
          },
        )
        assert.equal(result.reason, REASON.delegationRevoked)
        assert.equal(result.details?.link, 0)
      } finally {
        await flight.actor.close()
      }
    })
  })
})
