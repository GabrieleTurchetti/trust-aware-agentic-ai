import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, before, describe, it } from 'node:test'
import { Contract, parseEther, Wallet } from 'ethers'
import {
  assertLocalChain,
  type ChainSetup,
  fundAddress,
  HARDHAT_ACCOUNT_0,
  HARDHAT_CHAIN_ID,
  NETWORK_NAME,
  readArtifact,
  RULING_REGISTRY_ABI,
  setupLocalChain,
  startLocalChain,
  STATUS_LIST_ABI,
  TASK_ANCHOR_ABI,
} from 'trust-aware-agentic-ai'
import { TEST_PORTS } from './helpers.js'

const RPC_URL = `http://127.0.0.1:${TEST_PORTS.chain}`

/** The chain id answered at the URL, or undefined when nothing answers. */
async function chainIdAt(rpcUrl: string): Promise<number | undefined> {
  try {
    const response = await fetch(rpcUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }),
    })
    return Number(((await response.json()) as { result: string }).result)
  } catch {
    return undefined
  }
}

describe('local chain', { timeout: 120_000 }, () => {
  let setup: ChainSetup | undefined

  before(async () => {
    setup = await setupLocalChain({ port: TEST_PORTS.chain })
  })

  after(async () => {
    await setup?.stop()
  })

  it('runs a Hardhat node with the development network settings', async () => {
    assert.equal(await chainIdAt(RPC_URL), HARDHAT_CHAIN_ID)
    assert.deepEqual(setup!.network, {
      name: NETWORK_NAME,
      chainId: HARDHAT_CHAIN_ID,
      rpcUrl: RPC_URL,
      registry: setup!.registry,
    })
  })

  it('deploys the DID registry, the status list, the task anchor and the ruling registry from account #0', async () => {
    const provider = setup!.deployer.provider!
    assert.equal(setup!.deployer.address, HARDHAT_ACCOUNT_0.address)
    const addresses = [setup!.registry, setup!.statusList, setup!.taskAnchor, setup!.rulingRegistry]
    for (const address of addresses) {
      assert.notEqual(await provider.getCode(address), '0x')
    }
    assert.equal(new Set(addresses).size, 4)
    for (const name of ['registry', 'statusList', 'taskAnchor', 'rulingRegistry'] as const) {
      const deployment = setup!.deployments[name]
      assert.equal(deployment.address, setup![name])
      assert.match(deployment.txHash, /^0x[0-9a-f]{64}$/)
      assert.ok(deployment.gasUsed > 0n)
    }
  })

  it('binds the status list, the task anchor and the ruling registry to the registry', async () => {
    const provider = setup!.deployer.provider!
    const statusList = new Contract(setup!.statusList, STATUS_LIST_ABI, provider)
    const taskAnchor = new Contract(setup!.taskAnchor, TASK_ANCHOR_ABI, provider)
    const rulingRegistry = new Contract(setup!.rulingRegistry, RULING_REGISTRY_ABI, provider)
    assert.equal(await statusList.registry!(), setup!.registry)
    assert.equal(await taskAnchor.registry!(), setup!.registry)
    assert.equal(await rulingRegistry.registry!(), setup!.registry)
  })

  it('accepts the local chain for development keys', async () => {
    await assertLocalChain(RPC_URL)
  })

  it('funds an address from the deployer', async () => {
    const { address } = Wallet.createRandom()
    await fundAddress(setup!.deployer, address, '0.5')
    assert.equal(await setup!.deployer.provider!.getBalance(address), parseEther('0.5'))
  })

  it('refuses to start a second node on a port in use', async () => {
    await assert.rejects(startLocalChain({ port: TEST_PORTS.chain }), /already in use/)
  })

  it('stops the node and frees the port', async () => {
    await setup!.stop()
    setup = undefined
    assert.equal(await chainIdAt(RPC_URL), undefined)
  })
})

describe('the local-chain check', () => {
  it('refuses an endpoint that answers another chain id, and lets a silent one pass', async () => {
    const server = createServer((_request, response) => {
      response.setHeader('content-type', 'application/json')
      response.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x1' }))
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const { port } = server.address() as AddressInfo
      await assert.rejects(assertLocalChain(`http://127.0.0.1:${port}`), /has chain id 1: keys derived from Hardhat's public mnemonic are refused/)
    } finally {
      await new Promise((resolve) => server.close(resolve))
    }
    await assertLocalChain('http://127.0.0.1:9')
  })
})

describe('contract artifacts', () => {
  it('reads the compiled StatusList, TaskAnchor and RulingRegistry contracts', () => {
    for (const name of ['StatusList', 'TaskAnchor', 'RulingRegistry']) {
      const { abi, bytecode } = readArtifact(name)
      assert.ok(abi.length > 0)
      assert.match(bytecode, /^0x[0-9a-f]+$/)
    }
  })

  it('explains how to build a missing artifact', () => {
    assert.throws(() => readArtifact('Missing'), /npm run compile/)
  })
})
