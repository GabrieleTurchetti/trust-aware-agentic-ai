/**
 * `npm run trip:setup`, on a chain started by the test: the contracts and the
 * deployment file.
 */
import assert from 'node:assert/strict'
import { existsSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { Contract } from 'ethers'
import {
  createProvider,
  HARDHAT_CHAIN_ID,
  type LocalChain,
  startLocalChain,
  STATUS_LIST_ABI,
  TASK_ANCHOR_ABI,
} from 'trust-aware-agentic-ai'
import { setupWorld } from '../issuers/setup.js'
import { readDeployment } from '../world/deployment.js'
import { TEST_CHAIN_PORTS, tempDir } from './helpers.js'

describe('the setup', { timeout: 120_000 }, () => {
  const data = tempDir('setup')
  let chain: LocalChain | undefined

  before(async () => {
    chain = await startLocalChain({ port: TEST_CHAIN_PORTS.setup })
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

  it('deploys the three contracts, bound to the registry, and writes the deployment', async () => {
    const dataDir = path.join(data.dir, 'world')
    const lines: string[] = []
    const world = await setupWorld({ rpcUrl: chain!.rpcUrl, dataDir, step: (line) => lines.push(line) })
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
    assert.ok(lines.some((line) => line.includes('TaskAnchor')))
  })

  it('starts again from fresh contracts and an empty data folder at every run', async () => {
    const dataDir = path.join(data.dir, 'again')
    const first = await setupWorld({ rpcUrl: chain!.rpcUrl, dataDir })
    const leftover = path.join(dataDir, 'leftover.txt')
    writeFileSync(leftover, 'from the previous run')
    const second = await setupWorld({ rpcUrl: chain!.rpcUrl, dataDir })
    assert.equal(existsSync(leftover), false)
    for (const name of ['registry', 'statusList', 'taskAnchor'] as const) {
      assert.notEqual(second.deployment.contracts[name], first.deployment.contracts[name])
    }
  })

  it('tells the user to run the setup when there is no deployment', () => {
    assert.throws(() => readDeployment(path.join(data.dir, 'empty')), /npm run trip:setup/)
  })
})
