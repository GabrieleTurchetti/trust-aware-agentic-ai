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
  type CallerRequirements,
  type ChainSetup,
  createChallenge,
  createStatusChecker,
  ethereumAddressOf,
  EXTENSION_URI,
  fundAddress,
  issueSkillCredential,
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
  askRemoteAgent,
  type ClientCheck,
  EXTENSIONS_HEADER,
  EXTENSIONS_HEADER_V1,
  replyTexts,
  type ServerCheck,
  serveSsiAgent,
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
  let caa: TestActor, ita: TestActor, booking: TestActor, plain: TestActor
  let credential: VerifiableCredential
  let server: SsiAgentServer, baseline: SsiAgentServer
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
    ;({ caa, ita, booking, plain } = await createActors(['caa', 'ita', 'booking', 'plain'], data.dir, setup.network))
    for (const actor of [caa, ita, plain]) await fundAddress(setup.deployer, ethereumAddressOf(actor.id))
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
    for (const [agent, served] of [[ita, server], [plain, baseline]] as const) {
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
    await closeActors({ caa, ita, booking, plain })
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

  it('reports every client check', () => {
    assert.ok(clientChecks.length >= 6)
    assert.ok(clientChecks.every((c) => typeof c.result.durationMs === 'number' && c.name.length > 0))
  })
})
