import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import {
  addServiceEndpoint,
  AGENT_CARD_SERVICE_TYPE,
  agentCardIdentities,
  type ChainSetup,
  crawlRegistry,
  didEthrAddress,
  DiscoveryIndex,
  ethereumAddressOf,
  fundAddress,
  JWT_CREDENTIAL_FORMAT,
  setupLocalChain,
  withSsiExtension,
} from 'trust-aware-agentic-ai'
import { closeActors, createActors, type JsonServer, startJsonServer, TEST_PORTS, type TestActor, tempDir } from './helpers.js'

describe('didEthrAddress', () => {
  it('derives the ERC-1056 identity of both forms of did:ethr', () => {
    const address = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266'
    assert.equal(didEthrAddress(`did:ethr:development:${address.toLowerCase()}`), address)
    assert.equal(didEthrAddress(`did:ethr:${address}`), address)
    // Public key of Hardhat account #0.
    const publicKey = '0x038318535b54105d4a7aae60c08fc45f9687181b4fdfc625bd1a753fa7397fed75'
    assert.equal(didEthrAddress(`did:ethr:development:${publicKey}`), address)
    assert.equal(didEthrAddress('did:web:example.org'), undefined)
  })
})

describe('DiscoveryIndex', () => {
  const index = new DiscoveryIndex([
    { did: 'did:a', skills: ['flight-booking'] },
    { did: 'did:b', skills: ['hotel-booking', 'flight-booking'] },
    { did: 'did:a', skills: ['flight-booking'] },
  ])

  it('finds the DIDs of the agents with a skill, in registration order', () => {
    assert.deepEqual(index.lookup('flight-booking'), ['did:a', 'did:b'])
    assert.deepEqual(index.lookup('hotel-booking'), ['did:b'])
    assert.deepEqual(index.lookup('car-rental'), [])
    assert.deepEqual(index.skills, ['flight-booking', 'hotel-booking'])
    assert.deepEqual(index.dids, ['did:a', 'did:b'])
    assert.equal(index.size, 2)
  })

  it('keeps nothing but DIDs, and hands out copies', () => {
    for (const did of index.lookup('flight-booking')) assert.equal(typeof did, 'string')
    index.lookup('flight-booking').push('did:injected')
    assert.deepEqual(index.lookup('flight-booking'), ['did:a', 'did:b'])
  })
})

describe('crawling the registry', { timeout: 120_000 }, () => {
  const data = tempDir('discovery')
  let setup: ChainSetup | undefined
  let server: JsonServer
  let ita: TestActor, hotel: TestActor, impostor: TestActor, offline: TestActor, plain: TestActor, client: TestActor

  const card = (agent: TestActor, skill: string, did = agent.id.did) =>
    withSsiExtension(
      { name: agent.actor.name, url: 'http://localhost/jsonrpc', skills: [{ id: skill, name: skill }] },
      { did, credentialFormats: [JWT_CREDENTIAL_FORMAT], attestedSkills: [skill] },
    )

  const register = async (agent: TestActor, body: unknown) => {
    const path = `/${agent.actor.name}/.well-known/agent-card.json`
    const serviceEndpoint = server.set(path, body)
    if (body === undefined) server.set(path, undefined)
    await addServiceEndpoint(agent.actor, agent.id.did, { id: `${agent.id.did}#agent-card`, type: AGENT_CARD_SERVICE_TYPE, serviceEndpoint })
    return serviceEndpoint
  }

  before(async () => {
    setup = await setupLocalChain({ port: TEST_PORTS.discovery })
    server = await startJsonServer()
    ;({ ita, hotel, impostor, offline, plain, client } = await createActors(
      ['ita', 'hotel', 'impostor', 'offline', 'plain', 'client'],
      data.dir,
      setup.network,
    ))
    for (const agent of [ita, hotel, impostor, offline, plain]) await fundAddress(setup.deployer, ethereumAddressOf(agent.id))
    await register(ita, card(ita, 'flight-booking'))
    await register(hotel, card(hotel, 'hotel-booking'))
    // A card that claims to be ITA's, registered by another identity.
    await register(impostor, card(impostor, 'flight-booking', ita.id.did))
    await register(offline, undefined)
    await register(plain, { name: 'plain', skills: [{ id: 'flight-booking' }] })
  })

  after(async () => {
    await closeActors({ ita, hotel, impostor, offline, plain, client })
    await server?.close()
    await setup?.stop()
    data.cleanup()
  })

  it('lists the identities that registered an AgentCard service, in order', async () => {
    const identities = await agentCardIdentities(client.actor)
    assert.deepEqual(identities, [ita, hotel, impostor, offline, plain].map((a) => ethereumAddressOf(a.id)))
  })

  it('indexes the cards by skill under the DID they name, and keeps only the DIDs', async () => {
    const { index, skipped } = await crawlRegistry(client.actor)
    assert.deepEqual(index.dids, [ita.id.did, hotel.id.did])
    assert.deepEqual(index.lookup('flight-booking'), [ita.id.did])
    assert.deepEqual(index.lookup('hotel-booking'), [hotel.id.did])
    const reasons = Object.fromEntries(skipped.map((s) => [s.identity, s.reason]))
    assert.match(reasons[ethereumAddressOf(impostor.id)]!, /names .* which is not this identity/)
    assert.match(reasons[ethereumAddressOf(offline.id)]!, /^Agent Card unavailable/)
    assert.equal(reasons[ethereumAddressOf(plain.id)], 'the card does not declare the SSI extension')
  })

  it('leaves out the DIDs it is told to', async () => {
    const { index } = await crawlRegistry(client.actor, { exclude: [ita.id.did] })
    assert.deepEqual(index.dids, [hotel.id.did])
  })
})
