/**
 * `npm run trip:setup`, on a chain started by the test: the contracts, the
 * actors' identities, the agents' Agent Card services and the deployment
 * file.
 */
import assert from 'node:assert/strict'
import { existsSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { Contract, parseEther } from 'ethers'
import {
  AGENT_CARD_SERVICE_TYPE,
  agentCardServices,
  createProvider,
  HARDHAT_CHAIN_ID,
  hardhatAccount,
  type LocalChain,
  resolveDidDocument,
  signJws,
  startLocalChain,
  STATUS_LIST_ABI,
  TASK_ANCHOR_ABI,
  verifyJws,
} from 'trust-aware-agentic-ai'
import { type World, setupWorld } from '../issuers/setup.js'
import { openWorldActor } from '../world/actors.js'
import { ACTOR_IDS, ACTORS, AGENT_IDS, agentBaseUrl, nameOfDid } from '../world/cast.js'
import { readDeployment } from '../world/deployment.js'
import { TEST_AGENT_PORTS, TEST_CHAIN_PORTS, tempDir } from './helpers.js'

describe('the setup', { timeout: 180_000 }, () => {
  const data = tempDir('setup')
  let chain: LocalChain | undefined
  let world: World
  const dataDir = path.join(data.dir, 'world')
  const lines: string[] = []

  before(async () => {
    chain = await startLocalChain({ port: TEST_CHAIN_PORTS.setup })
    world = await setupWorld({ rpcUrl: chain.rpcUrl, dataDir, agentPorts: TEST_AGENT_PORTS.setup, step: (line) => lines.push(line) })
  })

  after(async () => {
    await chain?.stop()
    data.cleanup()
  })

  it('explains how to start the chain when none is running', async () => {
    await assert.rejects(
      setupWorld({ rpcUrl: 'http://127.0.0.1:9', dataDir: path.join(data.dir, 'nothing') }),
      /npm run trip:chain/,
    )
  })

  it('deploys the three contracts, two bound to the registry, and writes the deployment', async () => {
    assert.deepEqual(readDeployment(dataDir), world.deployment)
    const { network, contracts, deploymentGas } = world.deployment
    assert.deepEqual(network, { name: 'development', chainId: HARDHAT_CHAIN_ID, rpcUrl: chain!.rpcUrl, registry: contracts.registry })
    for (const gas of Object.values(deploymentGas)) assert.ok(BigInt(gas) > 0n)

    const provider = createProvider(chain!.rpcUrl)
    try {
      for (const address of Object.values(contracts)) assert.notEqual(await provider.getCode(address), '0x')
      assert.equal(await new Contract(contracts.statusList, STATUS_LIST_ABI, provider).registry!(), contracts.registry)
      assert.equal(await new Contract(contracts.taskAnchor, TASK_ANCHOR_ABI, provider).registry!(), contracts.registry)
    } finally {
      provider.destroy()
    }
    assert.deepEqual(Object.keys(contracts), ['registry', 'statusList', 'taskAnchor'])
    assert.ok(lines.some((line) => line.includes('TaskAnchor')))
  })

  it("gives every actor the did:ethr of its Hardhat development account", () => {
    for (const id of ACTOR_IDS) {
      assert.equal(world.deployment.dids[id], `did:ethr:development:${hardhatAccount(ACTORS[id].account).publicKey}`, id)
    }
    assert.equal(new Set(Object.values(world.deployment.dids)).size, ACTOR_IDS.length)
    assert.equal(nameOfDid(world.deployment.dids, world.deployment.dids['tourism-board']), 'Tourism Board')
  })

  it('funds the actors whose account Hardhat does not fund', async () => {
    const provider = createProvider(chain!.rpcUrl)
    try {
      const staycheck = hardhatAccount(ACTORS.staycheck.account)
      assert.equal(ACTORS.staycheck.account, 20)
      // Funded with 10 ETH, less what StayCheck already spent on its own transactions.
      assert.ok((await provider.getBalance(staycheck.address)) >= parseEther('9'))
    } finally {
      provider.destroy()
    }
  })

  it('publishes the Agent Card URL of every agent, and of agents only, in their DID documents', async () => {
    const assistant = await openWorldActor(world.deployment, 'assistant')
    try {
      for (const id of ACTOR_IDS) {
        const document = await resolveDidDocument(assistant.actor, world.deployment.dids[id])
        const expected = id in TEST_AGENT_PORTS.setup ? [`${agentBaseUrl(world.deployment.agentPorts[id as (typeof AGENT_IDS)[number]])}/.well-known/agent-card.json`] : []
        assert.deepEqual(agentCardServices(document), expected, id)
        if (expected.length > 0) assert.equal(document.service?.[0]?.type, AGENT_CARD_SERVICE_TYPE)
      }
      for (const id of AGENT_IDS) assert.ok(BigInt(world.deployment.serviceGas[id]) > 0n)
    } finally {
      await assistant.actor.close()
    }
  })

  it("reopens an actor's database in another process, with its key", async () => {
    const hotel = await openWorldActor(world.deployment, 'hotel')
    const assistant = await openWorldActor(world.deployment, 'assistant')
    try {
      assert.equal(hotel.identifier.did, world.deployment.dids.hotel)
      const jws = await signJws(hotel.actor, hotel.identifier, 'room confirmed')
      const result = await verifyJws(assistant.actor, jws, { signer: world.deployment.dids.hotel })
      assert.equal(result.ok, true, result.reason)
    } finally {
      await hotel.actor.close()
      await assistant.actor.close()
    }
    await assert.rejects(openWorldActor({ ...world.deployment, dids: { ...world.deployment.dids, hotel: 'did:ethr:development:0x02' } }, 'hotel'), /holds/)
  })

  it('starts again from fresh contracts and an empty data folder, with the same DIDs', async () => {
    const againDir = path.join(data.dir, 'again')
    const first = await setupWorld({ rpcUrl: chain!.rpcUrl, dataDir: againDir, agentPorts: TEST_AGENT_PORTS.setup })
    const leftover = path.join(againDir, 'leftover.txt')
    writeFileSync(leftover, 'from the previous run')
    const second = await setupWorld({ rpcUrl: chain!.rpcUrl, dataDir: againDir, agentPorts: TEST_AGENT_PORTS.setup })
    assert.equal(existsSync(leftover), false)
    for (const name of ['registry', 'statusList', 'taskAnchor'] as const) {
      assert.notEqual(second.deployment.contracts[name], first.deployment.contracts[name])
    }
    assert.deepEqual(second.deployment.dids, first.deployment.dids)
  })

  it('tells the user to run the setup when there is no deployment', () => {
    assert.throws(() => readDeployment(path.join(data.dir, 'empty')), /npm run trip:setup/)
  })
})
