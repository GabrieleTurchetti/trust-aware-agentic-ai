/**
 * The deployment of the trip planner: where the local chain answers, which
 * contracts the setup deployed on it, and where the actors keep their data.
 *
 * `npm run trip:chain` starts a Hardhat node that keeps running;
 * `npm run trip:setup` deploys fresh contracts on it and writes
 * `data/deployment.json`; every other command reads that file.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { EthrNetwork } from 'trust-aware-agentic-ai'
import type { ActorId, AgentId, IssuerId, Skill } from './cast.js'

/** Root of this example. */
export const EXAMPLE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/** Where the setup writes the deployment and the actors' databases. */
export const DEFAULT_DATA_DIR = path.join(EXAMPLE_ROOT, 'data')

/**
 * Port of the chain started by `npm run trip:chain`. The trip planner uses
 * 8570 to 8579 for chains (8571 and up for its tests) and 9401 to 9499 for
 * HTTP servers, apart from the other examples and the library tests.
 */
export const DEMO_CHAIN_PORT = 8570
export const DEMO_RPC_URL = `http://127.0.0.1:${DEMO_CHAIN_PORT}`

export type ContractName = 'registry' | 'statusList' | 'taskAnchor' | 'rulingRegistry'

export interface Deployment {
  /** The did:ethr network: the chain and its ERC-1056 registry. */
  network: EthrNetwork
  contracts: Record<ContractName, string>
  /** Gas used by each contract deployment, as a decimal string. */
  deploymentGas: Record<ContractName, string>
  /** Folder of the actors' databases. */
  dataDir: string
  /** Every actor's did:ethr. */
  dids: Record<ActorId, string>
  /** Port of each agent's A2A server. */
  agentPorts: Record<AgentId, number>
  /** Gas used by each agent to publish its Agent Card service, as a decimal string. */
  serviceGas: Record<AgentId, string>
  /** Port of the issuers' web, which hosts their lists of endorsements. */
  issuersWebPort: number
  /** Each agent's skill credential: its issuer, its index in the issuer's status list, and its hash. */
  credentials: Record<AgentId, { issuer: IssuerId; skill: Skill; statusIndex: number; hash: string }>
  /** The arbiter's arbitration credential, listed at its `CredentialList` service, and the gas of that service. */
  arbiterCredential: { issuer: IssuerId; skill: Skill; statusIndex: number; hash: string; serviceGas: string }
  /** The endorsements issued, with their index in the endorser's status list. */
  endorsements: Array<{ endorser: IssuerId; endorsed: IssuerId; scope: Skill[]; weight: number; statusIndex: number; hash: string }>
  /** Gas used by each endorsed issuer to publish its `EndorsementList` service, as a decimal string. */
  endorsementServiceGas: Partial<Record<IssuerId, string>>
  /** The revocations made during the setup. */
  revocations: Array<{ issuer: IssuerId; holder: AgentId; statusIndex: number; txHash: string; gasUsed: string }>
  createdAt: string
}

export function deploymentFile(dataDir: string): string {
  return path.join(dataDir, 'deployment.json')
}

export function writeDeployment(deployment: Deployment): string {
  mkdirSync(deployment.dataDir, { recursive: true })
  const file = deploymentFile(deployment.dataDir)
  writeFileSync(file, JSON.stringify(deployment, null, 2) + '\n')
  return file
}

/** Reads the deployment written by `npm run trip:setup`, or explains how to create it. */
export function readDeployment(dataDir: string = DEFAULT_DATA_DIR): Deployment {
  const file = deploymentFile(dataDir)
  if (!existsSync(file)) {
    throw new Error(
      `no deployment in ${file}: start the chain with "npm run trip:chain" in another terminal, then run "npm run trip:setup"`,
    )
  }
  return JSON.parse(readFileSync(file, 'utf8')) as Deployment
}
