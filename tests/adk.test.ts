/**
 * The ADK entry point: an ADK agent served with the SSI extension, and a
 * client that verifies it and calls it with signed requests.
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, describe, it } from 'node:test'
import type { Message, MessageSendParams } from '@a2a-js/sdk'
import { ClientFactory } from '@a2a-js/sdk/client'
import { BaseAgent, createEvent, type Event, type InvocationContext, LogLevel, setLogLevel } from '@google/adk'
import {
  addServiceEndpoint,
  AGENT_CARD_SERVICE_TYPE,
  anchorTask,
  type CallerRequirements,
  type ChainSetup,
  collectCosignatures,
  createChallenge,
  createStatusChecker,
  credentialJwt,
  ethereumAddressOf,
  EXTENSION_URI,
  fundAddress,
  issueDelegation,
  issueSkillCredential,
  jwtHash,
  leafHash,
  proveNested,
  randomTaskId,
  readTaskAnchor,
  recordEntry,
  taskTree,
  verifyNestedInclusion,
  JWT_CREDENTIAL_FORMAT,
  REASON,
  setupLocalChain,
  signTaskRequest,
  SSI_EXTENSION_URI,
  type SsiExtensionParams,
  ssiExtensionOf,
  StatusListIssuer,
  type VerifiableCredential,
} from 'trust-aware-agentic-ai'
import {
  actionData,
  askRemoteAgent,
  type ClientCheck,
  EXTENSIONS_HEADER,
  EXTENSIONS_HEADER_V1,
  replyTexts,
  type ServerCheck,
  serveSsiAgent,
  type VerifiedRequestMetadata,
  SsiClient,
  type SsiAgentServer,
  ssiClientFactory,
  verifiedCaller,
} from 'trust-aware-agentic-ai/adk'
import { closeActors, createActors, FLIGHT_SKILL, TEST_PORTS, type TestActor, tempDir } from './helpers.js'

/** Answers with the caller verified by the SSI layer and the text it received. */
class EchoAgent extends BaseAgent {
  protected async *runAsyncImpl(ctx: InvocationContext): AsyncGenerator<Event, void, void> {
    const text = (ctx.userContent?.parts ?? []).map((p) => p.text ?? '').join('')
    const caller = verifiedCaller(ctx)?.caller ?? null
    yield createEvent({
      invocationId: ctx.invocationId,
      author: this.name,
      branch: ctx.branch,
      content: { role: 'model', parts: [{ text: JSON.stringify({ caller, text }) }] },
    })
  }

  protected async *runLiveImpl(): AsyncGenerator<Event, void, void> {
    throw new Error('no live mode')
  }
}

/**
 * Books flights under a delegation: answers a quote, confirms a booking at the
 * amount reserved, and fails when asked to (no seat left).
 */
class BookingAgent extends BaseAgent {
  readonly seen: VerifiedRequestMetadata[] = []

  protected async *runAsyncImpl(ctx: InvocationContext): AsyncGenerator<Event, void, void> {
    const request = verifiedCaller(ctx)
    if (request) this.seen.push(request)
    const text = (ctx.userContent?.parts ?? []).map((p) => p.text ?? '').join('')
    const base = { invocationId: ctx.invocationId, author: this.name, branch: ctx.branch }
    if (text.includes('no seat left')) {
      yield createEvent({ ...base, errorCode: 'NO_SEAT', errorMessage: 'no seat left on AZ-1' })
      return
    }
    const answer = request?.action
      ? { status: 'confirmed', offer: 'AZ-1', charged: request.reservation?.amount ?? null }
      : { offer: 'AZ-1', price: { amount: 320, currency: 'EUR' } }
    yield createEvent({ ...base, content: { role: 'model', parts: [{ text: JSON.stringify(answer) }] } })
  }

  protected async *runLiveImpl(): AsyncGenerator<Event, void, void> {
    throw new Error('no live mode')
  }
}

const eur = (amount: number) => ({ amount, currency: 'EUR' })

const CARD = {
  name: 'ITA Airways agent',
  description: 'Flight offers',
  skills: [{ id: FLIGHT_SKILL, name: 'Flight booking', description: 'Finds flights', tags: ['flight'] }],
}

const ACTIONS: NonNullable<SsiExtensionParams['actions']> = {
  'flight.book': {
    description: 'Books a return flight',
    constraints: { traveller: { rule: 'equal', type: 'string' }, maxAmount: { rule: 'max', type: 'money' } },
  },
}

const REQUIREMENTS: CallerRequirements = {
  signedRequests: true,
  delegatedActions: ['flight.book'],
  delegationFormats: [JWT_CREDENTIAL_FORMAT],
  maxDelegationDepth: 3,
}

/** A JSON-RPC `message/send` posted by hand, with the given headers. */
async function postMessage(url: string, params: MessageSendParams, headers: Record<string, string>) {
  const response = await fetch(`${url}/jsonrpc`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'message/send', params }),
  })
  const body = (await response.json()) as { result?: Message; error?: { message: string } }
  return { headers: response.headers, ...body }
}

describe('ADK agents with the SSI extension', { timeout: 120_000 }, () => {
  const data = tempDir('adk')
  let setup: ChainSetup | undefined
  let caa: TestActor, ita: TestActor, booking: TestActor, plain: TestActor, alice: TestActor, airline: TestActor
  let credential: VerifiableCredential
  let server: SsiAgentServer, baseline: SsiAgentServer, booker: SsiAgentServer
  const bookingAgent = new BookingAgent({ name: 'booker', description: 'Books flights' })
  const serverChecks: ServerCheck[] = []
  const clientChecks: ClientCheck[] = []
  let client: SsiClient
  const policy = () => ({ skill: FLIGHT_SKILL, trustedIssuers: [caa.id.did] })

  /** Sends params with the A2A SDK client, with or without the extension header, and returns the reply or the error. */
  const sendRaw = async (params: MessageSendParams, options: { extension?: boolean; to?: SsiAgentServer } = {}) => {
    const factory = options.extension === false ? new ClientFactory() : ssiClientFactory()
    const a2a = await factory.createFromAgentCard((options.to ?? server).card)
    try {
      return { reply: await a2a.sendMessage(params) }
    } catch (e) {
      return { error: (e as Error).message }
    }
  }
  const textMessage = (text: string, metadata?: Record<string, unknown>): MessageSendParams => ({
    message: { kind: 'message', role: 'user', messageId: randomUUID(), parts: [{ kind: 'text', text }] },
    ...(metadata ? { metadata } : {}),
  })
  const echoed = (reply: unknown) => {
    const task = reply as { artifacts?: Array<{ parts: Array<{ kind: string; text?: string }> }> }
    return JSON.parse(task.artifacts?.[0]?.parts[0]?.text ?? 'null')
  }

  before(async () => {
    setLogLevel(LogLevel.ERROR)
    setup = await setupLocalChain({ port: TEST_PORTS.adk })
    ;({ caa, ita, booking, plain, alice, airline } = await createActors(['caa', 'ita', 'booking', 'plain', 'alice', 'airline'], data.dir, setup.network))
    for (const actor of [caa, ita, plain, airline, booking]) await fundAddress(setup.deployer, ethereumAddressOf(actor.id))
    const statusList = new StatusListIssuer(caa.actor, caa.id, { chainId: setup.network.chainId, address: setup.statusList })
    credential = await issueSkillCredential(caa.actor, {
      issuer: caa.id.did,
      subject: ita.id.did,
      skill: FLIGHT_SKILL,
      credentialStatus: statusList.entry(statusList.allocateIndex()),
    })
    const serve = (agent: TestActor, trust: boolean) =>
      serveSsiAgent(new EchoAgent({ name: 'echo', description: 'Echo' }), {
        actor: agent.actor,
        identifier: agent.id,
        card: CARD,
        credentials: trust ? [credential] : [],
        callerRequirements: REQUIREMENTS,
        actions: ACTIONS,
        port: 0,
        trust,
        onCheck: (check) => serverChecks.push(check),
      })
    server = await serve(ita, true)
    baseline = await serve(plain, false)
    const airlineCredential = await issueSkillCredential(caa.actor, { issuer: caa.id.did, subject: airline.id.did, skill: FLIGHT_SKILL })
    booker = await serveSsiAgent(bookingAgent, {
      actor: airline.actor,
      identifier: airline.id,
      card: { ...CARD, name: 'Airline agent' },
      credentials: [airlineCredential],
      callerRequirements: REQUIREMENTS,
      actions: ACTIONS,
      port: 0,
      onCheck: (check) => serverChecks.push(check),
    })
    for (const [agent, served] of [[ita, server], [plain, baseline], [airline, booker]] as const) {
      await addServiceEndpoint(agent.actor, agent.id.did, {
        id: `${agent.id.did}#agent-card`,
        type: AGENT_CARD_SERVICE_TYPE,
        serviceEndpoint: served.cardUrl,
      })
    }
    client = new SsiClient({
      actor: booking.actor,
      identifier: booking.id,
      statusChecker: createStatusChecker({ provider: booking.actor.provider, chainId: setup.network.chainId }),
      onCheck: (check) => clientChecks.push(check),
    })
  })

  after(async () => {
    await server?.close()
    await baseline?.close()
    await booker?.close()
    await closeActors({ caa, ita, booking, plain, alice, airline })
    await setup?.stop()
    data.cleanup()
  })

  it('serves a signed Agent Card that declares the extension with the agent DID', async () => {
    const card = (await (await fetch(server.cardUrl)).json()) as typeof server.card
    assert.deepEqual(card, server.card)
    assert.equal(card.url, `${server.url}/jsonrpc`)
    const extension = ssiExtensionOf(card)
    assert.equal(extension?.required, true)
    assert.equal(extension?.params.did, ita.id.did)
    assert.deepEqual(extension?.params.attestedSkills, [FLIGHT_SKILL])
    assert.deepEqual(extension?.params.callerRequirements, REQUIREMENTS)
    assert.deepEqual(extension?.params.actions, ACTIONS)
    assert.equal(card.signatures?.length, 1)
  })

  it('sends several requests in one session: every answer brings the nonce of the next request', async () => {
    const agent = await client.verifyAgent(ita.id.did, policy())
    assert.equal(agent.accepted, true, agent.reason)
    const nonces = [agent.serverNonce]
    for (const text of ['first', 'second', 'third']) {
      const result = await client.send(agent, { text, contextId: 'task-1' })
      assert.equal(result.error, undefined)
      assert.equal(result.nextNonce, true)
      assert.deepEqual(JSON.parse(result.text), { caller: booking.id.did, text })
      nonces.push(agent.serverNonce)
    }
    assert.equal(new Set(nonces).size, 4, 'a new nonce every time')
    assert.equal(serverChecks.at(-1)?.result.reason, REASON.requestVerified)
  })

  it('refuses a request signed over a nonce that was already used, and then gives no new nonce', async () => {
    const agent = await client.verifyAgent(ita.id.did, policy())
    const used = agent.serverNonce!
    await client.send(agent, { text: 'once' })
    agent.serverNonce = used
    const replay = await client.send(agent, { text: 'twice' })
    assert.match(replay.error ?? '', /nonce already used/)
    assert.equal(replay.nextNonce, false)
    assert.equal(agent.serverNonce, undefined)
    await assert.rejects(client.send(agent, { text: 'again' }), /verify it again/)
  })

  it('activates the extension with the A2A 1.0 header name too, and answers with both names', async () => {
    const challenge = (): MessageSendParams => ({
      message: { kind: 'message', role: 'user', messageId: randomUUID(), parts: [{ kind: 'text', text: 'SSI challenge' }] },
      metadata: { [EXTENSION_URI]: createChallenge(booking.id.did) },
    })
    for (const header of [EXTENSIONS_HEADER, EXTENSIONS_HEADER_V1]) {
      const { result, error, headers } = await postMessage(server.url, challenge(), { [header]: EXTENSION_URI })
      assert.equal(error, undefined, `${header}: ${error?.message}`)
      assert.equal((result?.metadata?.[EXTENSION_URI] as { type?: string }).type, 'challenge-response')
      assert.equal(headers.get(EXTENSIONS_HEADER), EXTENSION_URI)
      assert.equal(headers.get(EXTENSIONS_HEADER_V1), EXTENSION_URI)
    }
    const { error } = await postMessage(server.url, challenge(), {})
    assert.match(error?.message ?? '', /SSI extension required/)
  })

  it('verifies the agent, then calls it with a request signed over its nonce', async () => {
    const agent = await client.verifyAgent({ did: ita.id.did }, policy())
    assert.equal(agent.accepted, true, agent.reason)
    assert.equal(agent.name, 'ITA Airways agent')
    assert.deepEqual(agent.checks.map((c) => [c.check, c.result.reason]), [
      ['Agent Card', REASON.cardVerified],
      ['presentation', REASON.accepted],
    ])
    assert.ok(agent.serverNonce)

    const reply = await askRemoteAgent(client.remoteAgent(agent), 'search flights')
    assert.equal(reply.error, undefined)
    assert.deepEqual(JSON.parse(reply.text), { caller: booking.id.did, text: 'search flights' })
    assert.equal(serverChecks.at(-1)?.result.reason, REASON.requestVerified)
    assert.equal(serverChecks.at(-1)?.caller, booking.id.did)

    // The nonce was used: a second request needs a new verification.
    const again = await askRemoteAgent(client.remoteAgent(agent), 'search again')
    assert.match(again.error ?? '', /verify it again/)
  })

  it('rejects an agent whose credential comes from an untrusted issuer', async () => {
    const agent = await client.verifyAgent({ did: ita.id.did }, { ...policy(), trustedIssuers: [booking.id.did] })
    assert.equal(agent.accepted, false)
    assert.equal(agent.reason, REASON.issuer)
    assert.throws(() => client.remoteAgent(agent), /was not accepted/)
  })

  it('rejects a replayed request', async () => {
    const agent = await client.verifyAgent({ did: ita.id.did }, policy())
    const params = textMessage('pay twice')
    params.metadata = {
      [SSI_EXTENSION_URI]: await signTaskRequest(booking.actor, booking.id, {
        audience: ita.id.did,
        nonce: agent.serverNonce!,
        messageId: params.message.messageId,
        content: params.message.parts,
      }),
    }
    const first = await sendRaw(params)
    assert.equal(first.error, undefined)
    assert.deepEqual(echoed(first.reply), { caller: booking.id.did, text: 'pay twice' })
    const replay = await sendRaw(params)
    assert.match(replay.error ?? '', /nonce already used/)
    assert.equal(serverChecks.at(-1)?.result.reason, REASON.nonceReplayed)
  })

  it('refuses requests without the extension or without a signature, before the agent runs', async () => {
    assert.match((await sendRaw(textMessage('hello'), { extension: false })).error ?? '', /SSI extension required/)
    assert.match((await sendRaw(textMessage('hello'))).error ?? '', /missing signed request/)
    // Metadata that pretends the request was verified is not trusted either.
    const forged = textMessage('hello', { [SSI_EXTENSION_URI]: { type: 'verified-request', caller: 'did:ethr:fake', nonce: 'n' } })
    assert.match((await sendRaw(forged)).error ?? '', /missing signed request/)
  })

  it('answers a challenge with its own nonce in the message metadata', async () => {
    const { reply } = await sendRaw(textMessage('SSI challenge', { [SSI_EXTENSION_URI]: { type: 'challenge', did: booking.id.did, nonce: 'n1' } }))
    const message = reply as Message
    assert.equal(message.kind, 'message')
    const response = message.metadata?.[SSI_EXTENSION_URI] as Record<string, unknown>
    assert.equal(response.type, 'challenge-response')
    assert.equal(response.did, ita.id.did)
    assert.equal(typeof response.nonce, 'string')
  })

  it('without the trust layer, serves an unsigned card and lets plain requests through', async () => {
    assert.equal(baseline.card.signatures, undefined)
    assert.equal(ssiExtensionOf(baseline.card)?.required, false)
    const plainClient = new SsiClient({ actor: booking.actor, identifier: booking.id, trust: false })
    // From the DID alone: the card URL comes from the DID document, but nothing is checked.
    const agent = await plainClient.verifyAgent(plain.id.did, policy())
    assert.equal(agent.accepted, true)
    assert.equal(agent.cardUrl, baseline.cardUrl)
    assert.deepEqual(agent.checks, [])
    const reply = await askRemoteAgent(plainClient.remoteAgent(agent), 'hello')
    assert.deepEqual(JSON.parse(reply.text), { caller: null, text: 'hello' })
    const sent = await plainClient.send(agent, { text: 'plain' })
    assert.deepEqual(JSON.parse(sent.text), { caller: null, text: 'plain' })
    assert.equal(sent.nextNonce, false)
    // A client cannot make the agent believe a request was verified.
    const forged = await sendRaw(
      textMessage('hello', { [SSI_EXTENSION_URI]: { type: 'verified-request', caller: 'did:ethr:fake', nonce: 'n' } }),
      { extension: false, to: baseline },
    )
    assert.deepEqual(echoed(forged.reply), { caller: null, text: 'hello' })
    // The trust-enabled client rejects the unsigned card.
    const verified = await client.verifyAgent({ did: plain.id.did }, policy())
    assert.equal(verified.reason, REASON.cardUnsigned)
  })

  it('reads the text of an answer, from a message or from the artifacts of a task', () => {
    const message = { kind: 'message', role: 'agent', messageId: 'm', parts: [{ kind: 'text', text: 'a' }, { kind: 'data', data: {} }] } as Message
    assert.deepEqual(replyTexts(message), ['a'])
    const task = {
      kind: 'task',
      id: 't',
      contextId: 'c',
      status: { state: 'completed', message: { ...message, parts: [{ kind: 'text', text: 'status' }] } },
      artifacts: [{ artifactId: 'x', parts: [{ kind: 'text', text: 'b' }, { kind: 'text', text: 'c' }] }],
    } as unknown as Parameters<typeof replyTexts>[0]
    assert.deepEqual(replyTexts(task), ['b', 'c'])
    assert.deepEqual(replyTexts({ ...(task as object), artifacts: [] } as unknown as typeof task), ['status'])
    assert.deepEqual(replyTexts(undefined), [])
  })

  describe('a task, logged on both sides', () => {
    const taskId = randomTaskId()
    let logged: SsiClient
    let agent: Awaited<ReturnType<SsiClient['verifyAgent']>>
    let chain: string[]
    let confirmation: string
    const book = (amount: number, options: { text?: string; delegations?: string[] } = {}) =>
      logged.send(agent, {
        ...(options.text ? { text: options.text } : {}),
        data: actionData('flight.book', { traveller: 'Alice', maxAmount: eur(amount) }, { offer: 'AZ-1' }),
        taskId,
        step: 'booking',
        ...(options.delegations !== undefined ? { delegations: options.delegations } : { delegations: chain }),
      })
    /** After a refusal the server gives no nonce: verify again. */
    const reverify = async () => {
      agent = await logged.verifyAgent(airline.id.did, policy())
      assert.equal(agent.accepted, true, agent.reason)
    }

    before(async () => {
      logged = new SsiClient({ actor: booking.actor, identifier: booking.id })
      agent = await logged.verifyAgent(airline.id.did, policy())
      const d0 = await issueDelegation(alice.actor, {
        issuer: alice.id.did,
        subject: booking.id.did,
        onBehalfOf: alice.id.did,
        actions: ['flight.book'],
        constraints: { traveller: 'Alice', maxAmount: eur(400) },
        expirationDate: new Date(Date.now() + 24 * 3600 * 1000),
      })
      const d1 = await issueDelegation(booking.actor, {
        issuer: booking.id.did,
        subject: airline.id.did,
        onBehalfOf: alice.id.did,
        actions: ['flight.book'],
        constraints: { traveller: 'Alice', maxAmount: eur(350) },
        parent: d0,
        taskId,
      })
      chain = [d0.proof!.jwt as string, d1.proof!.jwt as string]
    })

    it('signs the answer to a quote, with a receipt of the request, and the client verifies both', async () => {
      const quote = await logged.send(agent, { text: 'a quote for AZ-1', taskId, step: 'quote' })
      assert.equal(quote.error, undefined)
      assert.equal(quote.response?.ok, true, String(quote.response?.reason))
      assert.deepEqual(JSON.parse(quote.text), { offer: 'AZ-1', price: eur(320) })
      assert.ok(quote.leaves)
      // Both logs hold the request, the receipt and the response; the client also holds its own receipt.
      for (const leaf of [quote.leaves.request, quote.leaves.receipt, quote.leaves.response]) {
        assert.ok(booker.taskLog.get(taskId, leafHash(leaf)), 'in the agent log')
        assert.ok(logged.taskLog.get(taskId, leafHash(leaf)), 'in the client log')
      }
      assert.equal(booker.taskLog.get(taskId, leafHash(quote.leaves.clientReceipt)), undefined, 'not delivered yet')
    })

    it('checks the delegation chain before the agent runs, and settles the reservation when the task completes', async () => {
      const booked = await book(320)
      assert.equal(booked.error, undefined)
      assert.equal(booked.response?.ok, true, String(booked.response?.reason))
      confirmation = booked.leaves!.response
      assert.deepEqual(JSON.parse(booked.text), { status: 'confirmed', offer: 'AZ-1', charged: eur(320) })
      const seen = bookingAgent.seen.at(-1)!
      assert.deepEqual(
        [seen.caller, seen.taskId, seen.seq, seen.step, seen.action, seen.principal, seen.delegations],
        [booking.id.did, taskId, 2, 'booking', 'flight.book', alice.id.did, chain.map(jwtHash)],
      )
      assert.deepEqual(seen.reservation?.amount, eur(320))
      assert.deepEqual(serverChecks.at(-1)?.check, 'delegation chain')
      assert.deepEqual(booker.ledger.status({ delegation: jwtHash(chain[1]!), limit: eur(350) }).spent, eur(320))
      // The receipt of the quote's answer went with the booking request.
      assert.ok(booker.taskLog.get(taskId, leafHash(logged.taskLog.entries(taskId).find((e) => e.claims.kind === 'receipt' && e.claims.iss === booking.id.did)!.record)))
    })

    it('refuses what the chain does not allow, before the agent runs', async () => {
      const runs = bookingAgent.seen.length
      const over = await book(100)
      assert.match(over.error ?? '', /delegated budget exceeded/)
      assert.equal(over.nextNonce, false)
      await reverify()
      assert.match((await book(10, { delegations: [] })).error ?? '', /missing delegation/)
      await reverify()
      assert.equal(bookingAgent.seen.length, runs, 'the agent never ran')
    })

    it('releases the reservation of a booking that fails', async () => {
      const failed = await book(20, { text: 'no seat left' })
      assert.equal(failed.error, undefined)
      assert.equal((failed.reply as { status?: { state?: string } }).status?.state, 'failed')
      assert.equal(failed.response?.ok, true, 'the failure is signed too')
      assert.deepEqual(booker.ledger.status({ delegation: jwtHash(chain[1]!), limit: eur(350) }), {
        delegation: jwtHash(chain[1]!),
        limit: eur(350),
        spent: eur(320),
        reserved: eur(0),
      })
    })

    it('closes the conversation: the agent signs its root, which is the client\'s too', async () => {
      const closing = await logged.closeConversation(agent, taskId)
      assert.equal(closing.ok, true, closing.reason)
      assert.equal(closing.reason, REASON.logMatches)
      assert.equal(logged.taskLog.subtreeRoot(taskId, airline.id.did, booking.id.did)?.record, closing.leaf)
    })

    it('has the root co-signed, anchors it, and proves the confirmation in it', async () => {
      await recordEntry(booking.actor, booking.id, logged.taskLog, { taskId, step: 'trust-decision', payload: { agent: airline.id.did, outcome: 'accepted' } })
      const tree = taskTree(logged.taskLog, taskId, booking.id.did)
      const leaf = logged.taskLog.subtreeRoot(taskId, airline.id.did, booking.id.did)!.record
      const outcomes = await collectCosignatures(booking.actor, taskId, tree, [{ did: airline.id.did, leaf }], logged.cosignTransport([agent]))
      assert.deepEqual(outcomes.map((o) => [o.status, o.reason]), [['signed', REASON.cosigned]])
      const location = { chainId: setup!.network.chainId, address: setup!.taskAnchor }
      await anchorTask(booking.actor, booking.id, location, { taskId, root: tree.root, size: tree.size, outcomes, log: logged.taskLog })
      assert.equal((await readTaskAnchor(booking.actor.provider, location, { identity: booking.id.did, taskId }))?.root, tree.root)
      const proof = proveNested(logged.taskLog, taskId, booking.id.did, airline.id.did, leafHash(confirmation))
      assert.equal(verifyNestedInclusion(leafHash(confirmation), proof, tree.root), true)
    })
  })

  describe('the arbiter of disputes', () => {
    const taskId = randomTaskId()
    const BOARD = { did: 'did:ethr:development:0x1111111111111111111111111111111111111111', name: 'Consumer Arbitration Board' }
    const PANEL = { did: 'did:ethr:development:0x2222222222222222222222222222222222222222', name: 'Travel Disputes Panel' }
    const carrierAgent = new BookingAgent({ name: 'carrier', description: 'Books flights; disputes go to the Board' })
    let carrier: TestActor
    let served: SsiAgentServer
    let arbitrated: SsiClient

    /** D0 listing `listed` in its terms, and D1 to the carrier naming `arbiter` in its own. */
    const chainNaming = async (listed: Array<typeof BOARD>, arbiter: string | undefined) => {
      const d0 = await issueDelegation(alice.actor, {
        issuer: alice.id.did,
        subject: booking.id.did,
        onBehalfOf: alice.id.did,
        actions: ['flight.book'],
        constraints: { traveller: 'Alice', maxAmount: eur(400) },
        expirationDate: new Date(Date.now() + 24 * 3600 * 1000),
        terms: { arbiters: listed },
      })
      const d1 = await issueDelegation(booking.actor, {
        issuer: booking.id.did,
        subject: carrier.id.did,
        onBehalfOf: alice.id.did,
        actions: ['flight.book'],
        constraints: { traveller: 'Alice', maxAmount: eur(350) },
        parent: d0,
        taskId,
        ...(arbiter ? { terms: { arbiter } } : {}),
      })
      return [credentialJwt(d0), credentialJwt(d1)]
    }
    /** Verifies the carrier (for a fresh nonce) and asks it to book under `chain`. */
    const book = async (chain: string[]) => {
      const agent = await arbitrated.verifyAgent(carrier.id.did, policy())
      assert.equal(agent.accepted, true, agent.reason)
      return arbitrated.send(agent, { data: actionData('flight.book', { traveller: 'Alice', maxAmount: eur(320) }, { offer: 'AZ-1' }), taskId, step: 'booking', delegations: chain })
    }

    before(async () => {
      ;({ carrier } = await createActors(['carrier'], data.dir, setup!.network))
      await fundAddress(setup!.deployer, ethereumAddressOf(carrier.id))
      const carrierCredential = await issueSkillCredential(caa.actor, { issuer: caa.id.did, subject: carrier.id.did, skill: FLIGHT_SKILL })
      served = await serveSsiAgent(carrierAgent, {
        actor: carrier.actor,
        identifier: carrier.id,
        card: { ...CARD, name: 'Carrier agent' },
        credentials: [carrierCredential],
        callerRequirements: REQUIREMENTS,
        actions: ACTIONS,
        acceptedArbiters: [BOARD.did],
        port: 0,
      })
      await addServiceEndpoint(carrier.actor, carrier.id.did, { id: `${carrier.id.did}#agent-card`, type: AGENT_CARD_SERVICE_TYPE, serviceEndpoint: served.cardUrl })
      arbitrated = new SsiClient({ actor: booking.actor, identifier: booking.id })
    })

    after(async () => {
      await served?.close()
      if (carrier) await closeActors({ carrier })
    })

    it('publishes the arbiters it accepts in its signed card', async () => {
      const agent = await arbitrated.verifyAgent(carrier.id.did, policy())
      assert.equal(agent.accepted, true, agent.reason)
      assert.deepEqual(ssiExtensionOf(agent.card)?.params.acceptedArbiters, [BOARD.did])
    })

    it('runs the agent under a chain that names an arbiter it accepts, and tells it which', async () => {
      const booked = await book(await chainNaming([PANEL, BOARD], BOARD.did))
      assert.equal(booked.error, undefined)
      assert.equal(booked.response?.ok, true, String(booked.response?.reason))
      assert.equal(carrierAgent.seen.at(-1)?.arbiter, BOARD.did)
    })

    it('refuses, before the agent runs, a chain without an arbiter, or with one it does not accept or the root does not list', async () => {
      const runs = carrierAgent.seen.length
      assert.match((await book(await chainNaming([PANEL, BOARD], PANEL.did))).error ?? '', /arbiter not accepted/)
      assert.match((await book(await chainNaming([PANEL, BOARD], undefined))).error ?? '', /arbiter not accepted/)
      assert.match((await book(await chainNaming([PANEL], BOARD.did))).error ?? '', /arbiter not accepted/)
      assert.equal(carrierAgent.seen.length, runs, 'the agent never ran')
      assert.deepEqual(served.ledger.status({ delegation: 'none', limit: eur(350) }).reserved, eur(0))
    })
  })

  it('reports every client check', () => {
    assert.ok(clientChecks.length >= 6)
    assert.ok(clientChecks.every((c) => typeof c.result.durationMs === 'number' && c.name.length > 0))
  })
})
