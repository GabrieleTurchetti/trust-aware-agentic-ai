/**
 * Discovery: a local index of the agents registered on-chain.
 *
 * The crawler reads the `DIDAttributeChanged` events of the ERC-1056 registry
 * and keeps the identities that set an `AgentCard` service at some point. It
 * resolves each one to get its current services (so expired and revoked
 * attributes are ignored), fetches the Agent Cards they point to and indexes
 * every card by the skills it lists. A card names the agent's DID in the SSI
 * extension params: the index keeps the card only if that DID stands for the
 * identity that registered the service.
 *
 * The index is a cache of untrusted data, used to find candidates by skill.
 * A client re-resolves every DID it picks and verifies its card again before
 * relying on it (see `resolveAndVerifyAgentCard` in cards.ts).
 */
import { decodeBytes32String, getAddress, Interface } from 'ethers'
import { performance } from 'node:perf_hooks'
import type { Actor } from './actor.js'
import { AGENT_CARD_SERVICE_TYPE, agentCardServices, fetchAgentCard, type FetchAgentCardOptions, skillIdsOf, ssiExtensionOf } from './cards.js'
import { didEthrAddress, resolveDidDocument } from './identity.js'

/** The ERC-1056 event written by `setAttribute` and `revokeAttribute`. */
export const DID_ATTRIBUTE_CHANGED_EVENT =
  'event DIDAttributeChanged(address indexed identity, bytes32 name, bytes value, uint256 validTo, uint256 previousChange)'

/** Registry attribute name of an `AgentCard` service. */
export const AGENT_CARD_ATTRIBUTE = `did/svc/${AGENT_CARD_SERVICE_TYPE}`

const registryEvents = new Interface([DID_ATTRIBUTE_CHANGED_EVENT])

export interface DiscoveryEntry {
  /** The agent's DID, as named by its card. */
  did: string
  /** Name in the card. */
  name: string
  /** Where the card was found, i.e. the `AgentCard` service of the DID document. */
  cardUrl: string
  /** Skill ids listed in the card. */
  skills: string[]
}

export interface SkippedCard {
  identity: string
  cardUrl?: string
  reason: string
}

/** Skills to DIDs, from the cards found on-chain. */
export class DiscoveryIndex {
  constructor(readonly entries: readonly DiscoveryEntry[]) {}

  /** The agents whose card lists `skill`, in registration order. */
  lookup(skill: string): DiscoveryEntry[] {
    return this.entries.filter((entry) => entry.skills.includes(skill))
  }

  /** Every skill in the index. */
  get skills(): string[] {
    return [...new Set(this.entries.flatMap((entry) => entry.skills))].sort()
  }

  get size(): number {
    return this.entries.length
  }
}

/**
 * Addresses that set an `AgentCard` attribute in the registry, in order of
 * their first registration.
 */
export async function agentCardIdentities(
  actor: Actor,
  options: { registry?: string; fromBlock?: number; toBlock?: number } = {},
): Promise<string[]> {
  const registry = options.registry ?? actor.ethr.registry
  const event = registryEvents.getEvent('DIDAttributeChanged')!
  const logs = await actor.provider.getLogs({
    address: registry,
    topics: [event.topicHash],
    fromBlock: options.fromBlock ?? 0,
    toBlock: options.toBlock ?? 'latest',
  })
  const identities: string[] = []
  for (const log of logs) {
    const parsed = registryEvents.parseLog(log)
    if (!parsed) continue
    let name: string
    try {
      name = decodeBytes32String(parsed.args.name as string)
    } catch {
      continue
    }
    const identity = getAddress(parsed.args.identity as string)
    if (name === AGENT_CARD_ATTRIBUTE && !identities.includes(identity)) identities.push(identity)
  }
  return identities
}

export interface CrawlOptions extends FetchAgentCardOptions {
  /** ERC-1056 registry address (default: the actor's network). */
  registry?: string
  fromBlock?: number
  /** DIDs to leave out, e.g. the crawler's own. */
  exclude?: readonly string[]
}

export interface CrawlResult {
  index: DiscoveryIndex
  /** Identities found in the registry events. */
  identities: string[]
  /** Cards that were found but not indexed, with the reason. */
  skipped: SkippedCard[]
  durationMs: number
}

/**
 * Builds a {@link DiscoveryIndex} from the registry the actor's network points
 * to, through the actor's own chain connection and resolver.
 */
export async function crawlRegistry(actor: Actor, options: CrawlOptions = {}): Promise<CrawlResult> {
  const start = performance.now()
  const identities = await agentCardIdentities(actor, options)
  const excluded = new Set((options.exclude ?? []).map((did) => didEthrAddress(did)).filter(Boolean))
  const entries: DiscoveryEntry[] = []
  const skipped: SkippedCard[] = []

  const found = await Promise.all(
    identities
      .filter((identity) => !excluded.has(identity))
      .map(async (identity) => {
        const results: Array<DiscoveryEntry | SkippedCard> = []
        let cardUrls: string[]
        try {
          cardUrls = agentCardServices(await resolveDidDocument(actor, `did:ethr:${actor.ethr.name}:${identity}`))
        } catch (e) {
          return [{ identity, reason: `DID resolution failed: ${(e as Error).message}` }]
        }
        if (cardUrls.length === 0) return [{ identity, reason: 'no current AgentCard service' }]
        for (const cardUrl of cardUrls) {
          let card: unknown
          try {
            card = await fetchAgentCard(cardUrl, options)
          } catch (e) {
            results.push({ identity, cardUrl, reason: `Agent Card unavailable: ${(e as Error).message}` })
            continue
          }
          const did = ssiExtensionOf(card)?.params.did
          if (!did) {
            results.push({ identity, cardUrl, reason: 'the card does not declare the SSI extension' })
          } else if (didEthrAddress(did) !== identity) {
            results.push({ identity, cardUrl, reason: `the card names ${did}, which is not this identity` })
          } else {
            const name = (card as { name?: unknown }).name
            results.push({ did, name: typeof name === 'string' ? name : did, cardUrl, skills: skillIdsOf(card) })
          }
        }
        return results
      }),
  )
  for (const result of found.flat()) {
    if ('did' in result) entries.push(result)
    else skipped.push(result)
  }
  return {
    index: new DiscoveryIndex(entries),
    identities,
    skipped,
    durationMs: Math.round((performance.now() - start) * 100) / 100,
  }
}
