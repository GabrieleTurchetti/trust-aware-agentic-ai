/**
 * Delegation chains on a local chain: Alice's mandate D0 to her assistant,
 * the assistant's delegation D1 to the hotel agent, and the requests the
 * hotel verifies before it acts, with their budgets.
 */
import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import {
  type ActionSchemas,
  authorizeDelegatedRequest,
  type ChainSetup,
  createStatusChecker,
  credentialJwt,
  CREDENTIALS_CONTEXT,
  DELEGATION_CREDENTIAL_TYPE,
  type DelegatedRequest,
  type DelegationInput,
  ethereumAddressOf,
  fundAddress,
  issueDelegation,
  jwtHash,
  NonceStore,
  parseDelegation,
  randomTaskId,
  REASON,
  setupLocalChain,
  signTaskRequest,
  SpendingLedger,
  type StatusChecker,
  StatusListIssuer,
  type VerifiableCredential,
  verifyDelegationChain,
  type VerifyDelegationOptions,
  verifyMandate,
  verifyTaskRequest,
} from 'trust-aware-agentic-ai'
import { closeActors, createActors, tamperJwt, TEST_PORTS, type TestActor, tempDir } from './helpers.js'

const eur = (amount: number) => ({ amount, currency: 'EUR' })
const HOUR = 3600 * 1000
const DAY = 24 * HOUR
const ACTIONS = ['flight.book', 'hotel.reserve', 'tour.book']

const TRIP_CONSTRAINTS = {
  traveller: { rule: 'equal', type: 'string' },
  city: { rule: 'equal', type: 'string' },
  dates: { rule: 'within', type: 'dateRange' },
  maxAmount: { rule: 'max', type: 'money' },
  refundable: { rule: 'equal', type: 'boolean' },
} as const

/** The schema the hotel agent publishes in its Agent Card. */
const HOTEL_SCHEMAS: ActionSchemas = { 'hotel.reserve': { constraints: TRIP_CONSTRAINTS } }

const MANDATE = {
  traveller: 'Alice',
  city: 'London',
  dates: { from: '2026-12-12', to: '2026-12-14' },
  maxAmount: eur(1000),
  refundable: true,
}
const HOTEL_BUDGET = { ...MANDATE, maxAmount: eur(450) }
/** The reservation the assistant asks for: the hotel's offer, €390 for the two nights. */
const RESERVATION = { ...HOTEL_BUDGET, maxAmount: eur(390) }

const NAMES = ['alice', 'assistant', 'hotel', 'tours', 'mallory'] as const
type Name = (typeof NAMES)[number]

describe('delegation chains on a local chain', { timeout: 180_000 }, () => {
  const data = tempDir('delegation')
  let setup: ChainSetup | undefined
  let a: Record<Name, TestActor>
  let statusChecker: StatusChecker
  const lists = new Map<string, StatusListIssuer>()
  const task = randomTaskId()
  let d0: VerifiableCredential
  let d1: VerifiableCredential
  let chain: string[]

  const did = (name: Name) => a[name].id.did
  const statusList = (name: Name) => {
    let list = lists.get(name)
    if (!list) {
      list = new StatusListIssuer(a[name].actor, a[name].id, { chainId: setup!.network.chainId, address: setup!.statusList })
      lists.set(name, list)
    }
    return list
  }

  /** Alice's mandate to her assistant, signed by Alice: 7 days, revocable. */
  const mandate = (overrides: Partial<DelegationInput> = {}) =>
    issueDelegation(a.alice.actor, {
      issuer: did('alice'),
      subject: did('assistant'),
      onBehalfOf: did('alice'),
      actions: ACTIONS,
      constraints: MANDATE,
      expirationDate: new Date(Date.now() + 7 * DAY),
      credentialStatus: statusList('alice').entry(statusList('alice').allocateIndex()),
      ...overrides,
    })

  /** The assistant's delegation to the hotel agent, under `parent`: €450, bound to the task. */
  const hotelDelegation = (parent: VerifiableCredential, overrides: Partial<DelegationInput> = {}) =>
    issueDelegation(a.assistant.actor, {
      issuer: did('assistant'),
      subject: did('hotel'),
      onBehalfOf: did('alice'),
      actions: ['hotel.reserve'],
      constraints: HOTEL_BUDGET,
      parent,
      taskId: task,
      credentialStatus: statusList('assistant').entry(statusList('assistant').allocateIndex()),
      ...overrides,
    })

  /** A delegation signed by `signer` with whatever fields it likes, as issueDelegation would refuse to make. */
  const forge = (signer: Name, subject: Record<string, unknown>) =>
    a[signer].actor.agent.createVerifiableCredential({
      credential: {
        '@context': [CREDENTIALS_CONTEXT],
        type: ['VerifiableCredential', DELEGATION_CREDENTIAL_TYPE],
        issuer: { id: did(signer) },
        issuanceDate: new Date().toISOString(),
        expirationDate: new Date(Date.now() + HOUR).toISOString(),
        credentialSubject: subject,
      },
      proofFormat: 'jwt',
    })

  const jwts = (...credentials: Array<VerifiableCredential | string>) => credentials.map(credentialJwt)

  /** The reservation as the hotel received it from the assistant, under `links`. */
  const request = (links: string[], overrides: Partial<DelegatedRequest> = {}): DelegatedRequest => ({
    signer: did('assistant'),
    audience: did('hotel'),
    action: 'hotel.reserve',
    constraints: RESERVATION,
    taskId: task,
    contextId: task,
    authorization: jwtHash(links.at(-1)!),
    ...overrides,
  })

  const verify = (links: unknown, req: DelegatedRequest, options: Partial<VerifyDelegationOptions> = {}) =>
    verifyDelegationChain(a.hotel.actor, links, req, { schemas: HOTEL_SCHEMAS, statusChecker, maxDepth: 2, ...options })

  before(async () => {
    setup = await setupLocalChain({ port: TEST_PORTS.delegation })
    a = await createActors(NAMES, data.dir, setup.network)
    for (const name of ['alice', 'assistant'] as const) await fundAddress(setup.deployer, ethereumAddressOf(a[name].id))
    statusChecker = createStatusChecker({ provider: a.hotel.actor.provider, chainId: setup.network.chainId })
    d0 = await mandate()
    d1 = await hotelDelegation(d0)
    chain = jwts(d0, d1)
  })

  after(async () => {
    if (a) await closeActors(a)
    await setup?.stop()
    data.cleanup()
  })

  it("accepts a reservation within the hotel's delegation, within Alice's mandate", async () => {
    const result = await verify(chain, request(chain))
    assert.equal(result.ok, true, JSON.stringify(result.details))
    assert.equal(result.reason, REASON.delegationVerified)
    assert.equal(result.principal, did('alice'))
    assert.deepEqual(result.chain?.map((link) => [link.issuer, link.subject]), [
      [did('alice'), did('assistant')],
      [did('assistant'), did('hotel')],
    ])
    const [root, leaf] = result.chain!
    assert.equal(leaf!.parent, root!.hash)
    assert.equal(leaf!.taskId, task)
    assert.equal(root!.taskId, undefined)
  })

  it('verifies a mandate before the assistant acts on it', async () => {
    const check = (mandateJwt: unknown, delegate = did('assistant'), now?: number) =>
      verifyMandate(a.assistant.actor, mandateJwt, { delegate, statusChecker, ...(now ? { now } : {}) })
    const accepted = await check(chain[0])
    assert.equal(accepted.ok, true, accepted.reason)
    assert.equal(accepted.principal, did('alice'))
    assert.equal((await check(chain[0], did('hotel'))).reason, REASON.delegationAudience)
    assert.equal((await check(chain[1], did('hotel'))).reason, REASON.delegationBroken, 'a D1 is not a mandate')
    assert.equal((await check(chain[0], did('assistant'), Date.now() + 8 * DAY)).reason, REASON.delegationExpired)
    const fake = await forge('assistant', { id: did('assistant'), onBehalfOf: did('alice'), actions: ACTIONS, constraints: MANDATE })
    assert.equal((await check(credentialJwt(fake))).reason, REASON.delegationRoot)
    assert.equal((await check(tamperJwt(chain[0]!, (p) => (p.vc.credentialSubject.constraints.maxAmount.amount = 9000)))).reason, REASON.delegationSignature)
    assert.equal((await check(undefined)).reason, REASON.delegationMissing)
  })

  it('verifies a real signed request: the assistant signs it over the nonce of the hotel, naming D1', async () => {
    const nonces = new NonceStore()
    const content = { action: 'hotel.reserve', constraints: RESERVATION }
    const signed = await signTaskRequest(a.assistant.actor, a.assistant.id, {
      audience: did('hotel'),
      nonce: nonces.issue(did('assistant')),
      messageId: 'message-1',
      content,
      taskId: task,
      seq: 1,
      step: 'booking',
      delegations: chain,
    })
    assert.deepEqual(signed.delegations, chain)
    const checked = await verifyTaskRequest(a.hotel.actor, signed, { audience: did('hotel'), nonces, messageId: 'message-1', content })
    assert.equal(checked.ok, true, checked.reason)
    assert.equal(checked.claims?.authorization, jwtHash(chain[1]!))
    const result = await verify(signed.delegations, {
      signer: checked.caller!,
      audience: did('hotel'),
      action: content.action,
      constraints: content.constraints,
      contextId: task,
      ...(checked.claims?.taskId ? { taskId: checked.claims.taskId } : {}),
      ...(checked.claims?.authorization ? { authorization: checked.claims.authorization } : {}),
    })
    assert.equal(result.ok, true, result.reason)
  })

  it('refuses a request signed by someone other than the last delegator', async () => {
    // Mallory saw D0 and D1 go by, and signs a request of her own with them.
    const nonces = new NonceStore()
    const content = { action: 'hotel.reserve', constraints: RESERVATION }
    const signed = await signTaskRequest(a.mallory.actor, a.mallory.id, {
      audience: did('hotel'),
      nonce: nonces.issue(did('mallory')),
      messageId: 'message-2',
      content,
      taskId: task,
      seq: 1,
      step: 'booking',
      delegations: chain,
    })
    const checked = await verifyTaskRequest(a.hotel.actor, signed, { audience: did('hotel'), nonces, messageId: 'message-2', content })
    assert.equal(checked.ok, true, 'her signature is valid: she is just not the delegator')
    const result = await verify(signed.delegations, request(chain, { signer: checked.caller! }))
    assert.equal(result.reason, REASON.delegationSigner)
    assert.deepEqual(result.details?.signer, did('mallory'))
  })

  it('refuses a root that the principal did not sign', async () => {
    // The assistant writes itself a mandate "on behalf of Alice".
    const fake = await forge('assistant', {
      id: did('assistant'),
      onBehalfOf: did('alice'),
      actions: ACTIONS,
      constraints: MANDATE,
    })
    const links = jwts(fake, await hotelDelegation(fake))
    const result = await verify(links, request(links))
    assert.equal(result.reason, REASON.delegationRoot)
    await assert.rejects(
      issueDelegation(a.assistant.actor, {
        issuer: did('assistant'),
        subject: did('hotel'),
        onBehalfOf: did('alice'),
        actions: ['hotel.reserve'],
        constraints: HOTEL_BUDGET,
      }),
      /the root of a chain must be signed by the principal/,
    )
  })

  it('refuses broken links', async () => {
    // D1 under another mandate of Alice's.
    const other = await mandate({ constraints: { ...MANDATE, maxAmount: eur(2000) } })
    const elsewhere = jwts(d0, await hotelDelegation(other))
    assert.match(String((await verify(elsewhere, request(elsewhere))).details?.message), /does not name delegation 0 as its parent/)

    // D1 signed by Mallory, naming D0 as its parent.
    const stolen = jwts(d0, await forge('mallory', {
      id: did('hotel'),
      onBehalfOf: did('alice'),
      actions: ['hotel.reserve'],
      constraints: HOTEL_BUDGET,
      parent: jwtHash(credentialJwt(d0)),
      taskId: task,
    }))
    const byMallory = await verify(stolen, request(stolen, { signer: did('mallory') }))
    assert.equal(byMallory.reason, REASON.delegationBroken)
    assert.match(String(byMallory.details?.message), /signed by .*, not by .*, the delegate of delegation 0/)

    // D1 for another principal.
    const otherPrincipal = jwts(d0, await forge('assistant', {
      id: did('hotel'),
      onBehalfOf: did('mallory'),
      actions: ['hotel.reserve'],
      constraints: HOTEL_BUDGET,
      parent: jwtHash(credentialJwt(d0)),
      taskId: task,
    }))
    assert.match(String((await verify(otherPrincipal, request(otherPrincipal))).details?.message), /acts on behalf of/)

    // The links in the wrong order.
    const reversed = [chain[1]!, chain[0]!]
    const result = await verify(reversed, request(chain))
    assert.equal(result.reason, REASON.delegationBroken)
    assert.match(String(result.details?.message), /does not start at its root/)

    await assert.rejects(
      issueDelegation(a.mallory.actor, {
        issuer: did('mallory'),
        subject: did('hotel'),
        onBehalfOf: did('alice'),
        actions: ['hotel.reserve'],
        constraints: HOTEL_BUDGET,
        parent: d0,
      }),
      /only the delegate of the parent/,
    )
  })

  it('refuses an expired link, and one not yet valid', async () => {
    const expired = jwts(d0, await hotelDelegation(d0, { issuanceDate: new Date(Date.now() - 2 * HOUR), expirationDate: new Date(Date.now() - HOUR) }))
    const result = await verify(expired, request(expired))
    assert.equal(result.reason, REASON.delegationExpired)
    assert.equal(result.details?.link, 1)
    const early = await verify(chain, request(chain), { now: Date.now() - DAY })
    assert.equal(early.reason, REASON.delegationNotYetValid)
    const late = await verify(chain, request(chain), { now: Date.now() + 2 * HOUR })
    assert.equal(late.reason, REASON.delegationExpired)
  })

  it('refuses links that would outlive their parent, or delegate other actions', async () => {
    const shortMandate = await mandate({ expirationDate: new Date(Date.now() + HOUR) })
    await assert.rejects(hotelDelegation(shortMandate, { expirationDate: new Date(Date.now() + 2 * HOUR) }), /expire after its parent/)
    // Without an expiry of its own, a link expires with its parent at the latest.
    const parent = parseDelegation(credentialJwt(shortMandate))
    const clamped = parseDelegation(credentialJwt(await hotelDelegation(shortMandate)))
    assert.ok(parent.ok && clamped.ok)
    assert.equal(clamped.delegation.expiresAt, parent.delegation.expiresAt)
    await assert.rejects(hotelDelegation(d0, { actions: ['hotel.reserve', 'car.rent'] }), /actions beyond the parent's: car\.rent/)

    // A forged D1 that outlives D0 and adds an action.
    const hotelOnly = await mandate({ actions: ['hotel.reserve'], expirationDate: new Date(Date.now() + 30 * 60 * 1000) })
    const wider = jwts(hotelOnly, await forge('assistant', {
      id: did('hotel'),
      onBehalfOf: did('alice'),
      actions: ['hotel.reserve', 'tour.book'],
      constraints: HOTEL_BUDGET,
      parent: jwtHash(credentialJwt(hotelOnly)),
      taskId: task,
    }))
    const result = await verify(wider, request(wider))
    assert.equal(result.reason, REASON.delegationWidens)
    assert.deepEqual(result.details?.errors, ["actions beyond the parent's: tour.book", 'expires after its parent'])
  })

  it('refuses a revoked mandate', async () => {
    const revocable = await mandate()
    const links = jwts(revocable, await hotelDelegation(revocable))
    assert.equal((await verify(links, request(links))).ok, true)
    await statusList('alice').revoke(Number(revocable.credentialStatus!.statusListIndex))
    const result = await verify(links, request(links))
    assert.equal(result.reason, REASON.delegationRevoked)
    assert.equal(result.details?.link, 0)
    assert.equal((await verify(links, request(links), { statusChecker: undefined })).reason, REASON.statusUnavailable)
  })

  it('refuses a delegation addressed to another agent', async () => {
    const result = await verifyDelegationChain(a.tours.actor, chain, request(chain, { audience: did('tours') }), {
      schemas: { 'hotel.reserve': { constraints: TRIP_CONSTRAINTS } },
      statusChecker,
    })
    assert.equal(result.reason, REASON.delegationAudience)
  })

  it("binds D1 to its task: the request's task and its conversation must be D1's", async () => {
    const otherTask = await verify(chain, request(chain, { taskId: randomTaskId() }))
    assert.equal(otherTask.reason, REASON.delegationTask)
    const otherContext = await verify(chain, request(chain, { contextId: 'another-conversation' }))
    assert.equal(otherContext.reason, REASON.delegationTask)
    const { taskId: _taskId, ...noTask } = request(chain)
    assert.equal((await verify(chain, noTask)).reason, REASON.delegationTask)

    const unbound = jwts(d0, await hotelDelegation(d0, { taskId: undefined }))
    assert.equal((await verify(unbound, request(unbound))).reason, REASON.delegationNoTask)
    assert.equal((await verify(unbound, request(unbound), { requireTaskId: false })).ok, true)
  })

  it('binds the request to the last delegation', async () => {
    const { authorization: _authorization, ...unnamed } = request(chain)
    assert.equal((await verify(chain, unnamed)).reason, REASON.delegationAuthorization)
    assert.equal((await verify(chain, request(chain, { authorization: jwtHash(chain[0]!) }))).reason, REASON.delegationAuthorization)
  })

  it('refuses actions the agent does not execute, or that the chain does not delegate', async () => {
    assert.equal((await verify(chain, request(chain, { action: 'tour.book' }))).reason, REASON.actionUnknown)
    const both: ActionSchemas = { ...HOTEL_SCHEMAS, 'tour.book': { constraints: TRIP_CONSTRAINTS } }
    const result = await verify(chain, request(chain, { action: 'tour.book' }), { schemas: both })
    assert.equal(result.reason, REASON.actionNotDelegated)
  })

  it('refuses a D1 that widens D0, whatever field it touches', async () => {
    const cases: Array<[Record<string, unknown>, string, RegExp]> = [
      [{ ...HOTEL_BUDGET, maxAmount: eur(1200) }, REASON.delegationWidens, /maxAmount: €1,200 is above the parent's €1,000/],
      [{ ...HOTEL_BUDGET, city: 'Paris' }, REASON.delegationWidens, /city: Paris differs from the parent's London/],
      [{ ...HOTEL_BUDGET, dates: { from: '2026-12-10', to: '2026-12-14' } }, REASON.delegationWidens, /dates: .* is not within/],
      [{ ...HOTEL_BUDGET, refundable: false }, REASON.delegationWidens, /refundable: false differs from the parent's true/],
      [(({ city: _c, ...rest }) => rest)(HOTEL_BUDGET), REASON.delegationWidens, /drops the constraint "city"/],
      [{ ...HOTEL_BUDGET, discount: 50 }, REASON.constraintsInvalid, /unknown constraint "discount"/],
      [{ ...HOTEL_BUDGET, maxAmount: { amount: 5000, currency: 'EUR', rule: 'min' } }, REASON.constraintsInvalid, /maxAmount: unexpected key "rule"/],
    ]
    for (const [constraints, reason, error] of cases) {
      const links = jwts(d0, await hotelDelegation(d0, { constraints: constraints as DelegationInput['constraints'] }))
      const result = await verify(links, request(links, { constraints: { ...RESERVATION, ...constraints, maxAmount: eur(390) } }))
      assert.equal(result.reason, reason, JSON.stringify(constraints))
      assert.match(String((result.details?.errors as string[] | undefined)?.join('; ')), error)
    }
  })

  it("refuses a request outside the hotel's delegation", async () => {
    const cases: Array<[Record<string, unknown>, string, RegExp]> = [
      [{ ...RESERVATION, maxAmount: eur(520) }, REASON.requestOutsideDelegation, /maxAmount: €520 is above the parent's €450/],
      [{ ...RESERVATION, city: 'Paris' }, REASON.requestOutsideDelegation, /city: Paris differs/],
      [{ ...RESERVATION, dates: { from: '2026-12-14', to: '2026-12-16' } }, REASON.requestOutsideDelegation, /is not within/],
      [{ ...RESERVATION, refundable: false }, REASON.requestOutsideDelegation, /refundable: false differs/],
      [(({ maxAmount: _m, ...rest }) => rest)(RESERVATION), REASON.requestOutsideDelegation, /drops the constraint "maxAmount"/],
      [{ ...RESERVATION, upgrade: 'suite' }, REASON.constraintsInvalid, /unknown constraint "upgrade"/],
    ]
    for (const [constraints, reason, error] of cases) {
      const result = await verify(chain, request(chain, { constraints }))
      assert.equal(result.reason, reason, JSON.stringify(constraints))
      assert.match(String((result.details?.errors as string[]).join('; ')), error)
    }
  })

  it('refuses missing chains, chains longer than the agent accepts, and tampered links', async () => {
    assert.equal((await verify([], request(chain))).reason, REASON.delegationMissing)
    assert.equal((await verify(undefined, request(chain))).reason, REASON.delegationMissing)
    assert.equal((await verify(chain, request(chain), { maxDepth: 1 })).reason, REASON.delegationTooLong)
    const tampered = [chain[0]!, tamperJwt(chain[1]!, (p) => (p.vc.credentialSubject.constraints.maxAmount.amount = 5000))]
    const result = await verify(tampered, request(tampered))
    assert.equal(result.reason, REASON.delegationSignature)
    assert.equal(result.details?.link, 1)
    const notADelegation = await verify([chain[0]!, credentialJwt(await forge('assistant', { id: did('hotel'), actions: ['hotel.reserve'] }))], request(chain))
    assert.equal(notADelegation.reason, REASON.delegationInvalid)
    assert.match(String(notADelegation.details?.message), /without a principal/)
  })

  describe('terms, and the arbiter of disputes', () => {
    const BOARD = { did: 'did:ethr:development:0x1111111111111111111111111111111111111111', name: 'Consumer Arbitration Board' }
    const PANEL = { did: 'did:ethr:development:0x2222222222222222222222222222222222222222', name: 'Travel Disputes Panel' }
    let listed: string[]

    before(async () => {
      const root = await mandate({ terms: { arbiters: [BOARD, PANEL], mandateId: 'trip-1' } })
      listed = jwts(root, await hotelDelegation(root, { terms: { arbiter: PANEL.did } }))
    })

    it('signs the terms with the rest of a delegation, and reads them back', () => {
      const [root, leaf] = listed.map((jwt) => parseDelegation(jwt))
      assert.ok(root?.ok && leaf?.ok)
      assert.deepEqual(root.delegation.terms, { arbiters: [BOARD, PANEL], mandateId: 'trip-1' })
      assert.deepEqual(leaf.delegation.terms, { arbiter: PANEL.did })
      const plain = parseDelegation(chain[0]!)
      assert.ok(plain.ok)
      assert.equal(plain.delegation.terms, undefined, 'no terms, none read')
    })

    it('refuses terms that are not an object, when issuing and when reading', async () => {
      await assert.rejects(mandate({ terms: ['arbiters'] as unknown as Record<string, unknown> }), /terms must be an object/)
      const forged = credentialJwt(await forge('alice', { id: did('assistant'), onBehalfOf: did('alice'), actions: ACTIONS, constraints: MANDATE, terms: 'arbiter: Mallory' }))
      assert.deepEqual(parseDelegation(forged), { ok: false, reason: 'invalid terms' })
    })

    it('accepts a chain whose last delegation names an arbiter that the root lists and the agent accepts', async () => {
      const result = await verify(listed, request(listed), { acceptedArbiters: [BOARD.did, PANEL.did] })
      assert.equal(result.ok, true, result.reason)
      assert.equal(result.arbiter, PANEL.did)
      assert.equal(result.details?.arbiter, PANEL.did)
      const unchecked = await verify(listed, request(listed))
      assert.equal(unchecked.ok, true)
      assert.equal(unchecked.arbiter, undefined, 'without accepted arbiters, the agent checks no arbiter')
    })

    it('refuses a chain without an arbiter, with one the root does not list, or with one the agent does not accept', async () => {
      const refused = async (links: string[], accepted: string[], message: RegExp) => {
        const result = await verify(links, request(links), { acceptedArbiters: accepted })
        assert.equal(result.reason, REASON.arbiterRefused)
        assert.match(String(result.details?.message), message)
      }
      await refused(chain, [BOARD.did], /names no arbiter/)
      await refused(listed, [BOARD.did], /not an arbiter this agent accepts/)
      await refused(listed, [], /not an arbiter this agent accepts/)
      const root = await mandate({ terms: { arbiters: [BOARD] } })
      const elsewhere = jwts(root, await hotelDelegation(root, { terms: { arbiter: PANEL.did } }))
      await refused(elsewhere, [BOARD.did, PANEL.did], /does not list .* among its arbiters/)
      const bare = await mandate()
      const unlisted = jwts(bare, await hotelDelegation(bare, { terms: { arbiter: BOARD.did } }))
      await refused(unlisted, [BOARD.did], /root lists no arbiters/)
    })

    it('reserves nothing for a chain whose arbiter the agent refuses', async () => {
      const ledger = new SpendingLedger()
      const refused = await authorizeDelegatedRequest(a.hotel.actor, listed, request(listed), {
        schemas: HOTEL_SCHEMAS,
        statusChecker,
        maxDepth: 2,
        ledger,
        acceptedArbiters: [BOARD.did],
      })
      assert.equal(refused.reason, REASON.arbiterRefused)
      assert.equal(refused.reservation, undefined)
      assert.deepEqual(ledger.status({ delegation: jwtHash(listed[1]!), limit: eur(450) }).reserved, eur(0))
    })
  })

  describe('spending under the chain', () => {
    const authorize = (ledger: SpendingLedger, amount: number, links = chain) =>
      authorizeDelegatedRequest(a.hotel.actor, links, request(links, { constraints: { ...RESERVATION, maxAmount: eur(amount) } }), {
        schemas: HOTEL_SCHEMAS,
        statusChecker,
        maxDepth: 2,
        ledger,
      })

    it('reserves under D0 and D1, and refuses the second of two requests that together exceed D1', async () => {
      const ledger = new SpendingLedger()
      const first = await authorize(ledger, 300)
      assert.equal(first.ok, true, first.reason)
      assert.deepEqual(first.reservation?.delegations, [jwtHash(chain[0]!), jwtHash(chain[1]!)])
      ledger.confirm(first.reservation!)
      const second = await authorize(ledger, 200)
      assert.equal(second.reason, REASON.budgetExceeded)
      assert.match(String(second.details?.message), /€200 more would exceed the budget of €450 \(€300 spent/)
      assert.equal((await authorize(ledger, 150)).ok, true)
    })

    it('lets only one of two concurrent requests through', async () => {
      const ledger = new SpendingLedger()
      const outcomes = await Promise.all([authorize(ledger, 300), authorize(ledger, 300)])
      assert.deepEqual(outcomes.map((o) => o.ok).sort(), [false, true])
      assert.equal(outcomes.find((o) => !o.ok)?.reason, REASON.budgetExceeded)
    })

    it('frees the reservation of a booking that fails', async () => {
      const ledger = new SpendingLedger()
      const booking = await authorize(ledger, 390)
      assert.ok(booking.reservation)
      assert.equal((await authorize(ledger, 390)).ok, false)
      ledger.release(booking.reservation)
      assert.equal((await authorize(ledger, 390)).ok, true)
    })

    it('reserves nothing when the chain is refused', async () => {
      const ledger = new SpendingLedger()
      const refused = await authorizeDelegatedRequest(a.hotel.actor, chain, request(chain, { signer: did('mallory') }), {
        schemas: HOTEL_SCHEMAS,
        statusChecker,
        ledger,
      })
      assert.equal(refused.reason, REASON.delegationSigner)
      assert.equal(refused.reservation, undefined)
      assert.deepEqual(ledger.status({ delegation: jwtHash(chain[1]!), limit: eur(450) }).reserved, eur(0))
    })
  })
})
