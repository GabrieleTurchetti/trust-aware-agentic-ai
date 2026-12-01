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
 * 2. a did:ethr for every actor, each with its own database and key store,
 *    its key being its Hardhat development account (so the DIDs are the same
 *    at every run);
 * 3. every agent publishes the URL of its Agent Card as an `AgentCard`
 *    service of its DID document: one registry transaction each;
 * 4. `data/deployment.json`, which every other command reads.
 *
 * The credentials, endorsements and revocations are added in the next phases
 * of the implementation.
 */
import { mkdirSync, rmSync } from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { parseEther } from 'ethers'
import {
  addServiceEndpoint,
  AGENT_CARD_SERVICE_TYPE,
  agentCardUrl,
  chainIdAt,
  deployTrustContracts,
  ethereumAddressOf,
  fundAddress,
  HARDHAT_CHAIN_ID,
  hardhatWallet,
  NETWORK_NAME,
  verifyServiceEndpoint,
} from 'trust-aware-agentic-ai'
import { createWorldActor, type WorldActor } from '../world/actors.js'
import { ACTOR_IDS, ACTORS, type ActorId, AGENT_IDS, AGENTS, type AgentId, agentBaseUrl, DEMO_AGENT_PORTS } from '../world/cast.js'
import { isMain, runMain } from '../world/cli.js'
import { DEFAULT_DATA_DIR, DEMO_RPC_URL, type Deployment, writeDeployment } from '../world/deployment.js'

export interface SetupOptions {
  /** JSON-RPC URL of a running chain. */
  rpcUrl: string
  /** Folder of the deployment and of the actors' databases; emptied first. */
  dataDir: string
  /** Ports of the agents' A2A servers (default: the demo's, 9401 to 9407). */
  agentPorts?: Record<AgentId, number>
  /** Prints one readable step. */
  step?: (line: string) => void
}

export interface World {
  deployment: Deployment
  /** Where the deployment was written. */
  deploymentFile: string
}

/** Every actor needs some ETH to send its own transactions; Hardhat funds accounts #0 to #19 only. */
const MIN_BALANCE = parseEther('1')

export async function setupWorld(options: SetupOptions): Promise<World> {
  const step = options.step ?? (() => {})
  const chainId = await chainIdAt(options.rpcUrl)
  if (chainId === undefined) {
    throw new Error(`no chain answers at ${options.rpcUrl}: start it with "npm run trip:chain" in another terminal`)
  }
  if (chainId !== HARDHAT_CHAIN_ID) {
    throw new Error(`the chain at ${options.rpcUrl} has chain id ${chainId}, not the local Hardhat chain (${HARDHAT_CHAIN_ID})`)
  }
  const dataDir = path.resolve(options.dataDir)
  const agentPorts = { ...(options.agentPorts ?? DEMO_AGENT_PORTS) }
  rmSync(dataDir, { recursive: true, force: true })
  mkdirSync(dataDir, { recursive: true })

  const deployer = hardhatWallet(options.rpcUrl)
  const actors = new Map<ActorId, WorldActor>()
  try {
    // 1. Contracts.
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
    const network = { name: NETWORK_NAME, chainId, rpcUrl: options.rpcUrl, registry: contracts.registry }

    // 2. Identities, from the Hardhat development accounts.
    step('Identities (keys from Hardhat development accounts: public, for this local chain only):')
    for (const id of ACTOR_IDS) {
      const created = await createWorldActor(id, network, dataDir)
      actors.set(id, created)
      step(`  #${String(ACTORS[id].account).padEnd(3)} ${ACTORS[id].name.padEnd(27)} ${created.identifier.did}`)
    }
    const get = (id: ActorId) => actors.get(id)!
    const dids = Object.fromEntries(ACTOR_IDS.map((id) => [id, get(id).identifier.did])) as Deployment['dids']
    for (const id of ACTOR_IDS) {
      const address = ethereumAddressOf(get(id).identifier)
      if ((await deployer.provider!.getBalance(address)) < MIN_BALANCE) {
        await fundAddress(deployer, address)
        step(`  funded ${ACTORS[id].name} (account #${ACTORS[id].account} is not funded by Hardhat)`)
      }
    }

    // 3. Agent Card endpoints in the agents' DID documents.
    step('Agent Card endpoints, published in the agents\' DID documents:')
    const serviceGas = {} as Deployment['serviceGas']
    const assistant = get('assistant')
    for (const id of AGENT_IDS) {
      const { actor, identifier } = get(id)
      const service = { type: AGENT_CARD_SERVICE_TYPE, serviceEndpoint: agentCardUrl(agentBaseUrl(agentPorts[id])) }
      const txHash = await addServiceEndpoint(actor, identifier.did, { id: `${identifier.did}#agent-card`, ...service })
      const receipt = await deployer.provider!.getTransactionReceipt(txHash)
      serviceGas[id] = String(receipt?.gasUsed ?? 0n)
      const check = await verifyServiceEndpoint(assistant.actor, identifier.did, service)
      if (!check.ok) throw new Error(`the AgentCard service of ${AGENTS[id].name} does not resolve: ${check.reason}`)
      step(`  ${AGENTS[id].name.padEnd(26)} ${service.serviceEndpoint}  (${Number(serviceGas[id]).toLocaleString('en-US')} gas)`)
    }

    // 4. The deployment file.
    const deployment: Deployment = {
      network,
      contracts: { registry: contracts.registry, statusList: contracts.statusList, taskAnchor: contracts.taskAnchor },
      deploymentGas: {
        registry: contracts.deployments.registry.gasUsed.toString(),
        statusList: contracts.deployments.statusList.gasUsed.toString(),
        taskAnchor: contracts.deployments.taskAnchor.gasUsed.toString(),
      },
      dataDir,
      dids,
      agentPorts,
      serviceGas,
      createdAt: new Date().toISOString(),
    }
    const deploymentFile = writeDeployment(deployment)
    step(`Deployment written to ${deploymentFile}`)
    return { deployment, deploymentFile }
  } finally {
    await Promise.all([...actors.values()].map(({ actor }) => actor.close()))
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
