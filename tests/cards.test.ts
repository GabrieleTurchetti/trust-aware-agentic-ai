import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { Wallet } from 'ethers'
import {
  addServiceEndpoint,
  AGENT_CARD_SERVICE_TYPE,
  type AgentCardLike,
  agentCardSigningPayload,
  type CallerRequirements,
  cardSignatureHeader,
  type ChainSetup,
  ethereumAddressOf,
  EXTENSION_URI,
  extensionParamErrors,
  fundAddress,
  JWT_CREDENTIAL_FORMAT,
  REASON,
  resolveAndVerifyAgentCard,
  setupLocalChain,
  signAgentCard,
  SSI_EXTENSION_URI,
  ssiExtensionOf,
  type SsiExtensionParams,
  verifyAgentCard,
  withSsiExtension,
} from 'trust-aware-agentic-ai'
import { changeOwner, closeActors, createActors, type JsonServer, startJsonServer, TEST_PORTS, type TestActor, tempDir } from './helpers.js'

const SKILL = 'flight-booking'

function baseCard(name: string): AgentCardLike {
  return {
    name,
    description: 'Flight offers',
    version: '1.0.0',
    url: 'http://localhost:9999/jsonrpc',
    skills: [{ id: SKILL, name: 'Flight booking', description: 'Finds flights', tags: ['flight'] }],
    capabilities: { streaming: true },
  }
}

const ACTIONS = {
  'flight.book': {
    constraints: {
      traveller: { rule: 'equal', type: 'string' },
      maxAmount: { rule: 'max', type: 'money' },
    },
  },
} as const satisfies SsiExtensionParams['actions']

const REQUIREMENTS: CallerRequirements = {
  signedRequests: true,
  delegatedActions: ['flight.book'],
  delegationFormats: [JWT_CREDENTIAL_FORMAT],
  maxDelegationDepth: 3,
}

/** Extension params with caller requirements and action schemas. */
const fullParams = (did: string): SsiExtensionParams => ({
  did,
  credentialFormats: [JWT_CREDENTIAL_FORMAT],
  attestedSkills: [SKILL],
  callerRequirements: REQUIREMENTS,
  actions: ACTIONS,
})

describe('the extension URI', () => {
  it('is versioned and keeps its former name as an alias', () => {
    assert.match(EXTENSION_URI, /\/v1$/)
    assert.equal(SSI_EXTENSION_URI, EXTENSION_URI)
  })
})

describe('extension params', () => {
  it('are well formed with caller requirements and action schemas, or without them', () => {
    assert.deepEqual(extensionParamErrors(fullParams('did:ethr:x')), [])
    assert.deepEqual(extensionParamErrors({ did: 'did:ethr:x', credentialFormats: [], attestedSkills: [] }), [])
  })

  it('list every problem: unknown params, malformed schemas, delegated actions without a schema', () => {
    const errors = extensionParamErrors({
      ...fullParams('did:ethr:x'),
      trustMe: true,
      actions: { 'flight.book': { constraints: { maxAmount: { rule: 'max', type: 'string' } } } },
      callerRequirements: { ...REQUIREMENTS, delegatedActions: ['hotel.reserve'], maxDelegationDepth: 0 },
    })
    assert.ok(errors.includes('unknown param "trustMe"'), errors.join('; '))
    assert.ok(errors.some((e) => /rule "max" does not apply to values of type "string"/.test(e)), errors.join('; '))
    assert.ok(errors.some((e) => /maxDelegationDepth must be a positive integer/.test(e)), errors.join('; '))
    assert.ok(errors.some((e) => /delegated action "hotel.reserve" has no schema/.test(e)), errors.join('; '))
    assert.deepEqual(extensionParamErrors({ did: 'not a did', credentialFormats: 'jwt', attestedSkills: [1] }), [
      'did must be a DID',
      'credentialFormats must be an array of strings',
      'attestedSkills must be an array of strings',
    ])
  })

  it('list the arbiters the agent accepts, as distinct DIDs', () => {
    const arbiters = ['did:ethr:board', 'did:ethr:panel']
    assert.deepEqual(extensionParamErrors({ ...fullParams('did:ethr:x'), acceptedArbiters: arbiters }), [])
    assert.deepEqual(extensionParamErrors({ ...fullParams('did:ethr:x'), acceptedArbiters: [] }), [], 'an agent may accept none')
    for (const acceptedArbiters of ['did:ethr:board', ['Consumer Arbitration Board'], ['did:ethr:board', 'did:ethr:board'], [7]]) {
      assert.deepEqual(extensionParamErrors({ ...fullParams('did:ethr:x'), acceptedArbiters }), ['acceptedArbiters must be an array of distinct DIDs'], JSON.stringify(acceptedArbiters))
    }
  })

  it('are read back from a card, the optional ones only when well formed', () => {
    const card = withSsiExtension(baseCard('ITA'), fullParams('did:ethr:x'))
    assert.deepEqual(ssiExtensionOf(card)?.params, fullParams('did:ethr:x'))
    const arbitrated = withSsiExtension(baseCard('ITA'), { ...fullParams('did:ethr:x'), acceptedArbiters: ['did:ethr:board'] })
    assert.deepEqual(ssiExtensionOf(arbitrated)?.params.acceptedArbiters, ['did:ethr:board'])
    const unreadable = withSsiExtension(baseCard('ITA'), { ...fullParams('did:ethr:x'), acceptedArbiters: ['board'] })
    assert.equal(ssiExtensionOf(unreadable)?.params.acceptedArbiters, undefined)
    const malformed = withSsiExtension(baseCard('ITA'), { ...fullParams('did:ethr:x'), actions: { book: { constraints: {} } } })
    assert.equal(ssiExtensionOf(malformed)?.params.actions, undefined)
    assert.equal(ssiExtensionOf(malformed)?.params.callerRequirements, undefined)
  })
})

describe('ssiExtensionOf', () => {
  it('reads the extension params of a card, ignoring malformed declarations', () => {
    const card = withSsiExtension(baseCard('ITA'), { did: 'did:ethr:x', credentialFormats: [JWT_CREDENTIAL_FORMAT], attestedSkills: [SKILL] })
    assert.deepEqual(ssiExtensionOf(card)?.params, { did: 'did:ethr:x', credentialFormats: [JWT_CREDENTIAL_FORMAT], attestedSkills: [SKILL] })
    assert.equal(ssiExtensionOf(card)?.required, true)
    assert.equal(ssiExtensionOf(baseCard('plain')), undefined)
    assert.equal(ssiExtensionOf({ capabilities: { extensions: [{ uri: SSI_EXTENSION_URI, params: { did: 42 } }] } }), undefined)
    assert.equal(ssiExtensionOf('not a card'), undefined)
  })

  it('replaces a previous declaration', () => {
    const once = withSsiExtension(baseCard('ITA'), { did: 'did:a', credentialFormats: [], attestedSkills: [] })
    const twice = withSsiExtension(once, { did: 'did:b', credentialFormats: [], attestedSkills: [] }, { required: false })
    assert.equal(twice.capabilities?.extensions?.length, 1)
    assert.equal(ssiExtensionOf(twice)?.params.did, 'did:b')
    assert.equal(ssiExtensionOf(twice)?.required, false)
  })

  it('signs the canonical card without its signatures', () => {
    const card = { b: 1, a: { d: 2, c: 3 }, signatures: [{ protected: 'x', signature: 'y' }] }
    assert.equal(agentCardSigningPayload(card), '{"a":{"c":3,"d":2},"b":1}')
  })
})

describe('Agent Cards bound to DIDs', { timeout: 120_000 }, () => {
  const data = tempDir('cards')
  let setup: ChainSetup | undefined
  let server: JsonServer
  let ita: TestActor, booking: TestActor, rotating: TestActor, bare: TestActor
  let itaCard: AgentCardLike
  let itaCardUrl: string

  /** A card for `agent`, declaring its DID, signed by `signer` (by default the agent itself). */
  const signedCard = (agent: TestActor, signer: TestActor = agent) =>
    signAgentCard(
      signer.actor,
      signer.id,
      withSsiExtension(baseCard(agent.actor.name), {
        did: agent.id.did,
        credentialFormats: [JWT_CREDENTIAL_FORMAT],
        attestedSkills: [SKILL],
      }),
    )

  const publish = async (agent: TestActor, path: string) => {
    const serviceEndpoint = `${server.baseUrl}${path}`
    await addServiceEndpoint(agent.actor, agent.id.did, { id: `${agent.id.did}#agent-card`, type: AGENT_CARD_SERVICE_TYPE, serviceEndpoint })
    return serviceEndpoint
  }

  before(async () => {
    setup = await setupLocalChain({ port: TEST_PORTS.cards })
    server = await startJsonServer()
    ;({ ita, booking, rotating, bare } = await createActors(['ita', 'booking', 'rotating', 'bare'], data.dir, setup.network))
    for (const agent of [ita, rotating]) await fundAddress(setup.deployer, ethereumAddressOf(agent.id))
    itaCard = await signedCard(ita)
    itaCardUrl = await publish(ita, '/ita/.well-known/agent-card.json')
    server.set('/ita/.well-known/agent-card.json', itaCard)
  })

  after(async () => {
    await closeActors({ ita, booking, rotating, bare })
    await server?.close()
    await setup?.stop()
    data.cleanup()
  })

  it('signs a card with a JWS whose kid is the DID URL of the key', () => {
    assert.equal(itaCard.signatures?.length, 1)
    assert.deepEqual(cardSignatureHeader(itaCard.signatures![0]!), { alg: 'ES256K', kid: `${ita.id.did}#controllerKey` })
  })

  it('accepts a card signed by its DID and listed in its DID document', async () => {
    const result = await verifyAgentCard(booking.actor, itaCard, { did: ita.id.did, cardUrl: itaCardUrl, skill: SKILL })
    assert.equal(result.ok, true, result.reason)
    assert.equal(result.reason, REASON.cardVerified)
    assert.equal(result.details?.kid, `${ita.id.did}#controllerKey`)
  })

  it('rejects a tampered card', async () => {
    const tampered = { ...itaCard, url: 'http://attacker.example/jsonrpc' }
    const result = await verifyAgentCard(booking.actor, tampered, { did: ita.id.did, cardUrl: itaCardUrl })
    assert.equal(result.reason, REASON.cardSignature)
  })

  it('rejects an unsigned card', async () => {
    const { signatures: _s, ...unsigned } = itaCard
    assert.equal((await verifyAgentCard(booking.actor, unsigned, { did: ita.id.did, cardUrl: itaCardUrl })).reason, REASON.cardUnsigned)
  })

  it('rejects a card that names another DID, or none', async () => {
    const result = await verifyAgentCard(booking.actor, itaCard, { did: booking.id.did, cardUrl: itaCardUrl })
    assert.equal(result.reason, REASON.cardBinding)
    assert.equal((await verifyAgentCard(booking.actor, baseCard('plain'), { did: ita.id.did, cardUrl: itaCardUrl })).reason, REASON.cardBinding)
  })

  it('rejects a card signed by a key of another DID', async () => {
    const forged = await signedCard(ita, booking)
    assert.equal((await verifyAgentCard(booking.actor, forged, { did: ita.id.did, cardUrl: itaCardUrl })).reason, REASON.cardSignature)
  })

  it('rejects a card served at a URL that the DID document does not list', async () => {
    const elsewhere = server.set('/copy/.well-known/agent-card.json', itaCard)
    assert.equal((await verifyAgentCard(booking.actor, itaCard, { did: ita.id.did, cardUrl: elsewhere })).reason, REASON.cardBinding)
  })

  it('rejects a card that does not attest the requested skill', async () => {
    assert.equal(
      (await verifyAgentCard(booking.actor, itaCard, { did: ita.id.did, cardUrl: itaCardUrl, skill: 'hotel-booking' })).reason,
      REASON.cardSkill,
    )
  })

  it('starts from a DID only: resolution, card URL, card', async () => {
    const result = await resolveAndVerifyAgentCard(booking.actor, ita.id.did, { skill: SKILL })
    assert.equal(result.ok, true, result.reason)
    assert.equal(result.cardUrl, itaCardUrl)
    assert.equal(result.card?.name, 'ita')
    assert.equal((await resolveAndVerifyAgentCard(booking.actor, bare.id.did)).reason, REASON.serviceMissing)
  })

  it('reports a card that cannot be fetched', async () => {
    const path = '/rotating/.well-known/agent-card.json'
    await publish(rotating, path)
    assert.equal((await resolveAndVerifyAgentCard(booking.actor, rotating.id.did)).reason, REASON.cardUnavailable)
  })

  it('rejects a card signed with a key the DID no longer lists', async () => {
    const card = await signedCard(rotating)
    server.set('/rotating/.well-known/agent-card.json', card)
    assert.equal((await resolveAndVerifyAgentCard(booking.actor, rotating.id.did)).ok, true)
    await changeOwner(rotating.actor, rotating.id, Wallet.createRandom().address)
    assert.equal((await resolveAndVerifyAgentCard(booking.actor, rotating.id.did)).reason, REASON.cardKey)
  })

  it('accepts a card that publishes its caller requirements and action schemas, and rejects malformed ones', async () => {
    const declared = withSsiExtension(baseCard('ita'), fullParams(ita.id.did))
    const signed = await signAgentCard(ita.actor, ita.id, declared)
    const result = await verifyAgentCard(booking.actor, signed, { did: ita.id.did, cardUrl: itaCardUrl, skill: SKILL })
    assert.equal(result.ok, true, result.reason)

    // Correctly signed by its DID, but the action schema does not follow the vocabulary.
    const malformed = await signAgentCard(
      ita.actor,
      ita.id,
      withSsiExtension(baseCard('ita'), {
        ...fullParams(ita.id.did),
        actions: { 'flight.book': { constraints: { maxAmount: { rule: 'atMost', type: 'money' } } } },
      } as unknown as SsiExtensionParams),
    )
    const rejected = await verifyAgentCard(booking.actor, malformed, { did: ita.id.did, cardUrl: itaCardUrl })
    assert.equal(rejected.reason, REASON.cardParams)
    assert.match(String((rejected.details?.errors as string[])[0]), /unknown rule "atMost"/)
  })

  it('rejects a card whose action schema was changed after signing', async () => {
    const signed = await signAgentCard(ita.actor, ita.id, withSsiExtension(baseCard('ita'), fullParams(ita.id.did)))
    const weakened = structuredClone(signed) as AgentCardLike
    const params = weakened.capabilities!.extensions![0]!.params as unknown as SsiExtensionParams
    params.actions!['flight.book']!.constraints['maxAmount'] = { rule: 'min', type: 'money' }
    assert.equal((await verifyAgentCard(booking.actor, weakened, { did: ita.id.did, cardUrl: itaCardUrl })).reason, REASON.cardSignature)
  })
})
