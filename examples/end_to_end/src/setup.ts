/**
 * Phase 0 of the scenario: the world before Alice's request (README, "Phase 0").
 *
 * 1. A local chain with the ERC-1056 registry and the StatusList contract.
 * 2. A did:ethr for every agent and issuer, each with its own Veramo agent,
 *    database and keys. The secret of each private key store is handed later
 *    only to the process of that actor.
 * 3. Every server agent publishes the URL of its Agent Card as an `AgentCard`
 *    service of its DID document (one registry transaction each).
 * 4. The issuers issue the skill credentials, each with its own index in the
 *    issuer's on-chain status list, and the holders store them.
 * 5. The Civil Aviation Authority revokes Airline B's credential.
 *
 * The Agent Cards themselves are signed and served by the agents when they
 * start (src/agent.ts), and the discovery indexes are built by the clients.
 */
import { randomBytes } from 'node:crypto'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import {
  type Actor,
  addServiceEndpoint,
  AGENT_CARD_SERVICE_TYPE,
  agentCardUrl,
  createActor,
  createIdentity,
  ethereumAddressOf,
  type EventLog,
  fundAddress,
  type IIdentifier,
  issueSkillCredential,
  setupLocalChain,
  StatusListIssuer,
  verifyServiceEndpoint,
} from 'trust-aware-agentic-ai'
import {
  AGENTS,
  type AgentId,
  agentUrl,
  type Deployment,
  type IssuerId,
  ISSUERS,
  type Ports,
  SERVER_AGENTS,
} from './cast.js'

export interface World {
  deployment: Deployment
  /** Where the deployment is written, for the agent processes. */
  deploymentFile: string
  /** Secret of each actor's private key store. */
  secrets: Record<AgentId | IssuerId, string>
  stop(): Promise<void>
}

export interface SetupOptions {
  /** Folder of the actors' databases and of the deployment file; emptied first. */
  dataDir: string
  ports: Ports
  log: EventLog
  /** Prints one readable step. */
  step?: (line: string) => void
}

const ACTOR_IDS = [...(Object.keys(ISSUERS) as IssuerId[]), ...(Object.keys(AGENTS) as AgentId[])]

export function displayName(id: AgentId | IssuerId): string {
  return id in AGENTS ? AGENTS[id as AgentId].name : ISSUERS[id as IssuerId].name
}

export async function setupWorld(options: SetupOptions): Promise<World> {
  const step = options.step ?? (() => {})
  rmSync(options.dataDir, { recursive: true, force: true })
  mkdirSync(options.dataDir, { recursive: true })

  const chain = await setupLocalChain({ port: options.ports.chain })
  const actors = new Map<AgentId | IssuerId, { actor: Actor; id: IIdentifier }>()
  try {
    const network = chain.network
    step(`Local chain at ${network.rpcUrl} (chain id ${network.chainId})`)
    step(`  ERC-1056 registry ${chain.registry}, StatusList ${chain.statusList}`)

    // DIDs: every actor has its own Veramo agent, database and keys.
    const secrets = Object.fromEntries(ACTOR_IDS.map((id) => [id, randomBytes(32).toString('hex')])) as World['secrets']
    for (const id of ACTOR_IDS) {
      const actor = await createActor({ name: id, dataDir: options.dataDir, ethr: network, secretKey: secrets[id] })
      actors.set(id, { actor, id: await createIdentity(actor, { alias: id }) })
    }
    const get = (id: AgentId | IssuerId) => actors.get(id)!
    const dids = Object.fromEntries(ACTOR_IDS.map((id) => [id, get(id).id.did])) as Deployment['dids']
    step('DIDs:')
    for (const id of ACTOR_IDS) step(`  ${displayName(id).padEnd(30)} ${dids[id]}`)

    // Issuers publish revocations, server agents their Agent Card endpoint: they pay for their transactions.
    for (const id of [...(Object.keys(ISSUERS) as IssuerId[]), ...SERVER_AGENTS]) {
      await fundAddress(chain.deployer, ethereumAddressOf(get(id).id))
    }

    const deployment: Deployment = {
      network,
      statusList: chain.statusList,
      dataDir: options.dataDir,
      dids,
      ports: options.ports,
    }

    // Agent Card endpoints in the DID documents.
    step('Agent Card endpoints, published in the DID documents:')
    const assistant = get('assistant')
    for (const id of SERVER_AGENTS) {
      const { actor, id: identifier } = get(id)
      const service = { type: AGENT_CARD_SERVICE_TYPE, serviceEndpoint: agentCardUrl(agentUrl(deployment, id)) }
      const txHash = await addServiceEndpoint(actor, identifier.did, { id: `${identifier.did}#agent-card`, ...service })
      step(`  ${AGENTS[id].name.padEnd(20)} ${service.serviceEndpoint} (tx ${txHash.slice(0, 10)}…)`)
      options.log.record({
        phase: 'phase 0',
        check: `AgentCard service in DID document (${AGENTS[id].name})`,
        verifier: assistant.id.did,
        holder: identifier.did,
        expected: 'accepted',
        result: await verifyServiceEndpoint(assistant.actor, identifier.did, service),
      })
    }

    // Skill credentials, each with a status list entry of its issuer.
    step('Skill credentials:')
    const statusLists = new Map<IssuerId, StatusListIssuer>()
    const statusList = (issuer: IssuerId) => {
      if (!statusLists.has(issuer)) {
        const { actor, id } = get(issuer)
        statusLists.set(issuer, new StatusListIssuer(actor, id, { chainId: network.chainId, address: chain.statusList }))
      }
      return statusLists.get(issuer)!
    }
    const revocations: Array<{ issuer: IssuerId; index: number; holder: AgentId }> = []
    for (const id of SERVER_AGENTS) {
      const profile = AGENTS[id]
      const issuerId = profile.issuer!
      const list = statusList(issuerId)
      const index = list.allocateIndex()
      const credential = await issueSkillCredential(get(issuerId).actor, {
        issuer: dids[issuerId],
        subject: dids[id],
        skill: profile.skill!,
        ...(profile.licence ? { licence: profile.licence } : {}),
        credentialStatus: list.entry(index),
      })
      await get(id).actor.agent.dataStoreSaveVerifiableCredential({ verifiableCredential: credential })
      step(`  ${ISSUERS[issuerId].name} → ${profile.name}: ${profile.skill} (status index ${index})`)
      if (profile.revoked) revocations.push({ issuer: issuerId, index, holder: id })
    }

    for (const { issuer, index, holder } of revocations) {
      const { txHash } = await statusList(issuer).revoke(index)
      step(`Revocation: the ${ISSUERS[issuer].name} revokes ${AGENTS[holder].name}'s credential (index ${index}, tx ${txHash.slice(0, 10)}…)`)
    }

    const deploymentFile = path.join(options.dataDir, 'deployment.json')
    writeFileSync(deploymentFile, JSON.stringify(deployment, null, 2))
    await Promise.all([...actors.values()].map(({ actor }) => actor.close()))
    actors.clear()
    return { deployment, deploymentFile, secrets, stop: () => chain.stop() }
  } catch (e) {
    await Promise.all([...actors.values()].map(({ actor }) => actor.close()))
    await chain.stop()
    throw e
  }
}

/** Opens the Veramo agent of an actor created by the setup, in the current process. */
export async function openActor(
  deployment: Deployment,
  id: AgentId | IssuerId,
  secret: string,
): Promise<{ actor: Actor; identifier: IIdentifier }> {
  const actor = await createActor({ name: id, dataDir: deployment.dataDir, ethr: deployment.network, fresh: false, secretKey: secret })
  try {
    const identifier = await actor.agent.didManagerGetByAlias({ alias: id })
    if (identifier.did !== deployment.dids[id]) throw new Error(`the database of ${id} holds ${identifier.did}, not ${deployment.dids[id]}`)
    return { actor, identifier }
  } catch (e) {
    await actor.close()
    throw e
  }
}
