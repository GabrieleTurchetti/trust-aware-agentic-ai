/**
 * `npm run trip:setup`: the world before Alice's request, on the chain
 * started by `npm run trip:chain`.
 *
 *   npm run trip:setup                                  chain at http://127.0.0.1:8570, data in data/
 *   npm run trip:setup -- --rpc <url> --data <folder>
 *
 * Every setup deploys fresh contracts with Hardhat's development account #0,
 * so it always starts from an empty registry, status list and anchor
 * contract, and empties the data folder first:
 *
 * 1. the ERC-1056 registry, the StatusList and the TaskAnchor contracts, the
 *    last two bound to the registry;
 * 2. `data/deployment.json`, which every other command reads.
 *
 * The identities, credentials, endorsements and revocations are added in the
 * next phases of the implementation.
 */
import { mkdirSync, rmSync } from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { chainIdAt, deployTrustContracts, HARDHAT_CHAIN_ID, hardhatWallet, NETWORK_NAME } from 'trust-aware-agentic-ai'
import { isMain, runMain } from '../world/cli.js'
import { DEFAULT_DATA_DIR, DEMO_RPC_URL, type Deployment, writeDeployment } from '../world/deployment.js'

export interface SetupOptions {
  /** JSON-RPC URL of a running chain. */
  rpcUrl: string
  /** Folder of the deployment and of the actors' databases; emptied first. */
  dataDir: string
  /** Prints one readable step. */
  step?: (line: string) => void
}

export interface World {
  deployment: Deployment
  /** Where the deployment was written. */
  deploymentFile: string
}

export async function setupWorld(options: SetupOptions): Promise<World> {
  const step = options.step ?? (() => {})
  const chainId = await chainIdAt(options.rpcUrl)
  if (chainId === undefined) {
    throw new Error(`no chain answers at ${options.rpcUrl}: start it with "npm run trip:chain" in another terminal`)
  }
  if (chainId !== HARDHAT_CHAIN_ID) {
    throw new Error(`the chain at ${options.rpcUrl} has chain id ${chainId}, not the local Hardhat chain (${HARDHAT_CHAIN_ID})`)
  }

  rmSync(options.dataDir, { recursive: true, force: true })
  mkdirSync(options.dataDir, { recursive: true })

  const deployer = hardhatWallet(options.rpcUrl)
  try {
    step(`Local chain at ${options.rpcUrl} (chain id ${chainId})`)
    const contracts = await deployTrustContracts(deployer)
    step('Contracts, deployed by Hardhat account #0:')
    const rows: Array<[string, keyof typeof contracts.deployments]> = [
      ['ERC-1056 registry', 'registry'],
      ['StatusList', 'statusList'],
      ['TaskAnchor', 'taskAnchor'],
    ]
    for (const [label, name] of rows) {
      const { address, gasUsed } = contracts.deployments[name]
      step(`  ${label.padEnd(18)} ${address}  (${gasUsed.toLocaleString('en-US')} gas)`)
    }
    const deployment: Deployment = {
      network: { name: NETWORK_NAME, chainId, rpcUrl: options.rpcUrl, registry: contracts.registry },
      contracts: { registry: contracts.registry, statusList: contracts.statusList, taskAnchor: contracts.taskAnchor },
      deploymentGas: {
        registry: contracts.deployments.registry.gasUsed.toString(),
        statusList: contracts.deployments.statusList.gasUsed.toString(),
        taskAnchor: contracts.deployments.taskAnchor.gasUsed.toString(),
      },
      dataDir: path.resolve(options.dataDir),
      createdAt: new Date().toISOString(),
    }
    const deploymentFile = writeDeployment(deployment)
    step(`Deployment written to ${deploymentFile}`)
    return { deployment, deploymentFile }
  } finally {
    deployer.provider?.destroy()
  }
}

if (isMain(import.meta.url)) {
  runMain(async () => {
    const { values } = parseArgs({ options: { rpc: { type: 'string' }, data: { type: 'string' } } })
    await setupWorld({
      rpcUrl: values.rpc ?? DEMO_RPC_URL,
      dataDir: values.data ? path.resolve(values.data) : DEFAULT_DATA_DIR,
      step: (line) => console.log(line),
    })
  })
}
