/**
 * `npm run trip:setup`: the world before Alice's request, on the chain
 * started by `npm run trip:chain`.
 *
 *   npm run trip:setup                                  chain at http://127.0.0.1:8570, data in data/
 *   npm run trip:setup -- --rpc <url> --data <folder>
 *
 * Every setup deploys fresh contracts with Hardhat's development account #0,
 * so it always starts from an empty registry, status list, anchor contract
 * and ruling registry, and empties the data folder first:
 *
 * 1. the ERC-1056 registry, the StatusList, the TaskAnchor and the
 *    RulingRegistry contracts, the last three bound to the registry;
 * 2. a did:ethr for every actor, each with its own database and key store,
 *    its key being its Hardhat development account (so the DIDs are the same
 *    at every run);
 * 3. every agent publishes the URL of its Agent Card as an `AgentCard`
 *    service of its DID document: one registry transaction each;
 * 4. the issuers issue the agents' skill credentials, each with an entry in
 *    the issuer's on-chain status list; every agent keeps its credential. The
 *    Consumer Protection Authority issues the Consumer Arbitration Board's
 *    arbitration credential, which the Board lists on the issuers' web at
 *    the URL of a `CredentialList` service of its DID document;
 * 5. the issuers issue the endorsements of the Web of Trust, each with a
 *    status entry; every endorsed issuer publishes the list of the
 *    endorsements it received on the issuers' web, at the URL of an
 *    `EndorsementList` service of its DID document;
 * 6. the Civil Aviation Authority revokes Flight Agent B's credential;
 * 7. `data/deployment.json`, which every other command reads.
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
  CREDENTIAL_LIST_SERVICE_TYPE,
  credentialJwt,
  credentialListDocument,
  deployTrustContracts,
  ENDORSEMENT_LIST_SERVICE_TYPE,
  endorsementListDocument,
  ethereumAddressOf,
  fundAddress,
  HARDHAT_CHAIN_ID,
  hardhatWallet,
  issueEndorsement,
  issueSkillCredential,
  jwtHash,
  NETWORK_NAME,
  OVERCHARGE_RULE,
  StatusListIssuer,
  type VerifiableCredential,
  verifyServiceEndpoint,
} from 'trust-aware-agentic-ai'
import { createWorldActor, type WorldActor } from '../world/actors.js'
import {
  ACTOR_IDS,
  ACTORS,
  type ActorId,
  AGENT_IDS,
  AGENTS,
  type AgentId,
  agentBaseUrl,
  ARBITER_CREDENTIAL,
  DEMO_AGENT_PORTS,
  DEMO_ISSUERS_WEB_PORT,
  ENDORSEMENTS,
  type IssuerId,
  ISSUERS,
  SKILL_CREDENTIALS,
} from '../world/cast.js'
import { isMain, runMain } from '../world/cli.js'
import { DEFAULT_DATA_DIR, DEMO_RPC_URL, type Deployment, writeDeployment } from '../world/deployment.js'
import { arbiterCardUrl, arbiterCredentialsUrl, endorsementListUrl, publishArbiterCard, publishArbiterCredentials, publishEndorsementList } from './web.js'

export interface SetupOptions {
  /** JSON-RPC URL of a running chain. */
  rpcUrl: string
  /** Folder of the deployment and of the actors' databases; emptied first. */
  dataDir: string
  /** Ports of the agents' A2A servers (default: the demo's, 9401 to 9408). */
  agentPorts?: Record<AgentId, number>
  /** Port of the issuers' web (default: the demo's, 9409). */
  issuersWebPort?: number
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
/** What the setup gives an actor whose account Hardhat does not fund, in ETH. */
const FUNDING = '10'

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
  const issuersWebPort = options.issuersWebPort ?? DEMO_ISSUERS_WEB_PORT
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
      ['RulingRegistry', 'rulingRegistry'],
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
      step(`  #${String(ACTORS[id].account).padEnd(3)} ${ACTORS[id].name.padEnd(30)} ${created.identifier.did}`)
    }
    const get = (id: ActorId) => actors.get(id)!
    const dids = Object.fromEntries(ACTOR_IDS.map((id) => [id, get(id).identifier.did])) as Deployment['dids']
    for (const id of ACTOR_IDS) {
      const address = ethereumAddressOf(get(id).identifier)
      if ((await deployer.provider!.getBalance(address)) < MIN_BALANCE) {
        await fundAddress(deployer, address, FUNDING)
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

    // Every issuer has one status list, keyed by its identity; it keeps its next index in the data folder.
    const statusLists = new Map<IssuerId, StatusListIssuer>()
    const statusList = (id: IssuerId) => {
      let list = statusLists.get(id)
      if (!list) {
        const { actor, identifier } = get(id)
        list = new StatusListIssuer(actor, identifier, { chainId, address: contracts.statusList }, {
          stateFile: path.join(dataDir, `${id}.status-list.json`),
        })
        statusLists.set(id, list)
      }
      return list
    }

    // 4. Skill credentials, each with a status entry of its issuer; every agent keeps its own.
    step('Skill credentials:')
    const credentials = {} as Deployment['credentials']
    const issued = new Map<AgentId, VerifiableCredential>()
    for (const id of AGENT_IDS) {
      const { issuer } = SKILL_CREDENTIALS[id]
      const list = statusList(issuer)
      const statusIndex = list.allocateIndex()
      const credential = await issueSkillCredential(get(issuer).actor, {
        issuer: dids[issuer],
        subject: dids[id],
        skill: AGENTS[id].skill,
        credentialStatus: list.entry(statusIndex),
      })
      await get(id).actor.agent.dataStoreSaveVerifiableCredential({ verifiableCredential: credential })
      issued.set(id, credential)
      credentials[id] = { issuer, skill: AGENTS[id].skill, statusIndex, hash: jwtHash(credentialJwt(credential)) }
      step(`  ${ISSUERS[issuer].name.padEnd(29)} → ${AGENTS[id].name.padEnd(26)} ${AGENTS[id].skill} (status index ${statusIndex})`)
    }

    // The arbiter's credential, at the CredentialList service of its DID document.
    const { holder, issuer: arbiterIssuer, skill: arbitration } = ARBITER_CREDENTIAL
    const arbiterList = statusList(arbiterIssuer)
    const arbiterStatusIndex = arbiterList.allocateIndex()
    const arbiterCredential = await issueSkillCredential(get(arbiterIssuer).actor, {
      issuer: dids[arbiterIssuer],
      subject: dids[holder],
      skill: arbitration,
      credentialStatus: arbiterList.entry(arbiterStatusIndex),
    })
    await get(holder).actor.agent.dataStoreSaveVerifiableCredential({ verifiableCredential: arbiterCredential })
    publishArbiterCredentials(dataDir, credentialListDocument(dids[holder], [arbiterCredential]))
    const credentialListTx = await addServiceEndpoint(get(holder).actor, dids[holder], {
      id: `${dids[holder]}#credentials`,
      type: CREDENTIAL_LIST_SERVICE_TYPE,
      serviceEndpoint: arbiterCredentialsUrl(issuersWebPort),
    })
    const arbiterCredentialInfo: Deployment['arbiterCredential'] = {
      issuer: arbiterIssuer,
      skill: arbitration,
      statusIndex: arbiterStatusIndex,
      hash: jwtHash(credentialJwt(arbiterCredential)),
      serviceGas: String((await deployer.provider!.getTransactionReceipt(credentialListTx))?.gasUsed ?? 0n),
    }
    step(
      `  ${ISSUERS[arbiterIssuer].name.padEnd(29)} → ${ACTORS[holder].name.padEnd(26)} ${arbitration} (status index ${arbiterStatusIndex}), ` +
        `listed at its CredentialList service ${arbiterCredentialsUrl(issuersWebPort)}`,
    )
    publishArbiterCard(dataDir, { name: ACTORS[holder].name, did: dids[holder], rules: [OVERCHARGE_RULE], credentials: arbiterCredentialsUrl(issuersWebPort) })
    step(`  ${ACTORS[holder].name} publishes its card, with the rule it applies (${OVERCHARGE_RULE}), at ${arbiterCardUrl(issuersWebPort)}`)

    // 5. Endorsements, published by the endorsed issuers on the issuers' web.
    step(`Endorsements, each listed by the endorsed issuer on the issuers' web (http://localhost:${issuersWebPort}/issuers/<issuer>/endorsements.json):`)
    const endorsements: Deployment['endorsements'] = []
    const received = new Map<IssuerId, VerifiableCredential[]>()
    for (const { endorser, endorsed, scope, weight } of ENDORSEMENTS) {
      const list = statusList(endorser)
      const statusIndex = list.allocateIndex()
      const credential = await issueEndorsement(get(endorser).actor, {
        issuer: dids[endorser],
        subject: dids[endorsed],
        scope: [...scope],
        weight,
        credentialStatus: list.entry(statusIndex),
      })
      await get(endorsed).actor.agent.dataStoreSaveVerifiableCredential({ verifiableCredential: credential })
      received.set(endorsed, [...(received.get(endorsed) ?? []), credential])
      endorsements.push({ endorser, endorsed, scope: [...scope], weight, statusIndex, hash: jwtHash(credentialJwt(credential)) })
      step(`  ${ISSUERS[endorser].name.padEnd(29)} → ${ISSUERS[endorsed].name.padEnd(29)} ${scope.join(', ')}, weight ${weight}`)
    }
    const endorsementServiceGas: Deployment['endorsementServiceGas'] = {}
    for (const [endorsed, list] of received) {
      const { actor, identifier } = get(endorsed)
      publishEndorsementList(dataDir, endorsed, endorsementListDocument(identifier.did, list))
      const txHash = await addServiceEndpoint(actor, identifier.did, {
        id: `${identifier.did}#endorsements`,
        type: ENDORSEMENT_LIST_SERVICE_TYPE,
        serviceEndpoint: endorsementListUrl(issuersWebPort, endorsed),
      })
      endorsementServiceGas[endorsed] = String((await deployer.provider!.getTransactionReceipt(txHash))?.gasUsed ?? 0n)
    }

    // 6. Revocations.
    const revocations: Deployment['revocations'] = []
    for (const id of AGENT_IDS) {
      const { issuer, revoked } = SKILL_CREDENTIALS[id]
      if (!revoked) continue
      const { statusIndex } = credentials[id]
      const { txHash, gasUsed } = await statusList(issuer).revoke(statusIndex)
      revocations.push({ issuer, holder: id, statusIndex, txHash, gasUsed: gasUsed.toString() })
      step(
        `Revocation: the ${ISSUERS[issuer].name} revokes ${AGENTS[id].name}'s credential ` +
          `(status index ${statusIndex}, ${gasUsed.toLocaleString('en-US')} gas)`,
      )
    }

    // 7. The deployment file.
    const deployment: Deployment = {
      network,
      contracts: {
        registry: contracts.registry,
        statusList: contracts.statusList,
        taskAnchor: contracts.taskAnchor,
        rulingRegistry: contracts.rulingRegistry,
      },
      deploymentGas: {
        registry: contracts.deployments.registry.gasUsed.toString(),
        statusList: contracts.deployments.statusList.gasUsed.toString(),
        taskAnchor: contracts.deployments.taskAnchor.gasUsed.toString(),
        rulingRegistry: contracts.deployments.rulingRegistry.gasUsed.toString(),
      },
      dataDir,
      dids,
      agentPorts,
      serviceGas,
      issuersWebPort,
      credentials,
      arbiterCredential: arbiterCredentialInfo,
      endorsements,
      endorsementServiceGas,
      revocations,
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
