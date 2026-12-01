/**
 * The actors' Veramo agents. Each actor has its own SQLite database in the
 * data folder, its own key store and its own did:ethr. Its key is a Hardhat
 * development account (see cast.ts), imported into its key store; the secret
 * that encrypts the key store is derived from that key, so a process can
 * reopen the actor knowing only who it is.
 */
import { createHash } from 'node:crypto'
import { type Actor, createActor, createIdentity, type EthrNetwork, hardhatAccount, type IIdentifier } from 'trust-aware-agentic-ai'
import { ACTORS, type ActorId } from './cast.js'
import type { Deployment } from './deployment.js'

export interface WorldActor {
  actor: Actor
  identifier: IIdentifier
}

/** The secret of an actor's key store, derived from its development key. */
export function keyStoreSecret(privateKey: string): string {
  return createHash('sha256').update(`trip-planner key store\n${privateKey}`).digest('hex')
}

/** Creates the actor's database, from scratch, with its did:ethr. */
export async function createWorldActor(id: ActorId, network: EthrNetwork, dataDir: string): Promise<WorldActor> {
  const account = hardhatAccount(ACTORS[id].account)
  const actor = await createActor({ name: id, dataDir, ethr: network, fresh: true, secretKey: keyStoreSecret(account.privateKey) })
  try {
    return { actor, identifier: await createIdentity(actor, { alias: id, privateKey: account.privateKey }) }
  } catch (e) {
    await actor.close()
    throw e
  }
}

/** Opens the database the setup created for the actor, in the current process. */
export async function openWorldActor(deployment: Pick<Deployment, 'network' | 'dataDir' | 'dids'>, id: ActorId): Promise<WorldActor> {
  const account = hardhatAccount(ACTORS[id].account)
  const actor = await createActor({
    name: id,
    dataDir: deployment.dataDir,
    ethr: deployment.network,
    fresh: false,
    secretKey: keyStoreSecret(account.privateKey),
  })
  try {
    const identifier = await actor.agent.didManagerGetByAlias({ alias: id })
    if (identifier.did !== deployment.dids[id]) throw new Error(`the database of ${id} holds ${identifier.did}, not ${deployment.dids[id]}`)
    return { actor, identifier }
  } catch (e) {
    await actor.close()
    throw e
  }
}
