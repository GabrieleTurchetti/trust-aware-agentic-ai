/**
 * The AI Assistant's trust policy: its own anchors, the issuers it trusts
 * directly for some skills, and the Web of Trust it builds from them by
 * reading the endorsements the issuers publish (the `EndorsementList`
 * service of their DID documents); and the rulings against agents, read from
 * the RulingRegistry and weighted by its trust in each ruling's arbiter; and
 * the arbiters it proposes for Alice's mandates. It decides on its own: no
 * other actor, and no language model, can change it.
 */
import {
  type Actor,
  createStatusChecker,
  DidServiceEndorsementSource,
  type EndorsementSource,
  type MandateArbiter,
  registryRulingSource,
  type RulingSource,
  type TrustAnchor,
  type TrustPolicy,
  WebOfTrust,
  webOfTrustArbiterTrust,
} from 'trust-aware-agentic-ai'
import { arbiterCardUrl } from '../issuers/web.js'
import { ACTORS, ASSISTANT_ANCHORS, ASSISTANT_ARBITERS, type ActorId, type IssuerId } from '../world/cast.js'
import type { Deployment } from '../world/deployment.js'

/**
 * The arbiters the AI Assistant proposes for Alice's mandate, from its
 * configuration, in its order of preference: each with its DID, its name and
 * the URL of its card. Alice confirms them in one sentence of the mandate.
 */
export function mandateArbiters(deployment: Pick<Deployment, 'dids' | 'issuersWebPort'>): MandateArbiter[] {
  return ASSISTANT_ARBITERS.map((id) => ({ did: deployment.dids[id], name: ACTORS[id].name, cardUrl: arbiterCardUrl(deployment.issuersWebPort) }))
}

/** The AI Assistant's anchors, with the DIDs of the deployment. */
export function assistantAnchors(dids: Record<ActorId, string>): TrustAnchor[] {
  return Object.entries(ASSISTANT_ANCHORS).map(([issuer, skills]) => ({ did: dids[issuer as IssuerId], skills: [...skills!] }))
}

/** The AI Assistant's trust policy: its anchors, at most 3 hops, the default caps of the walk. */
export function assistantTrustPolicy(dids: Record<ActorId, string>, endorsements: EndorsementSource): TrustPolicy {
  return { anchors: assistantAnchors(dids), maxHops: 3, endorsements }
}

/**
 * The AI Assistant's Web of Trust, through its own Veramo agent: it resolves
 * the issuers' DIDs, reads their lists of endorsements and the status bits on
 * its own connection to the chain.
 */
export function assistantWebOfTrust(assistant: Actor, deployment: Pick<Deployment, 'dids' | 'network'>): WebOfTrust {
  return new WebOfTrust(assistant, assistantTrustPolicy(deployment.dids, new DidServiceEndorsementSource(assistant)), {
    statusChecker: createStatusChecker({ provider: assistant.provider, chainId: deployment.network.chainId }),
  })
}

/**
 * The rulings against an agent, as the AI Assistant counts them: read from
 * the RulingRegistry on its own connection to the chain, at every decision.
 * A ruling that found the agent at fault, is not revoked and is at most 365
 * days old multiplies the agent's score by 1 − 0.5·t, t being the assistant's
 * trust in the ruling's arbiter: its own Web of Trust score, for arbitration,
 * of the issuer of the credential at the arbiter's `CredentialList` service.
 * No ruling ever changes an issuer's score.
 */
export function assistantRulings(assistant: Actor, deployment: Pick<Deployment, 'network' | 'contracts'>, web: WebOfTrust): RulingSource {
  const statusChecker = createStatusChecker({ provider: assistant.provider, chainId: deployment.network.chainId })
  return registryRulingSource({
    provider: assistant.provider,
    location: { chainId: deployment.network.chainId, address: deployment.contracts.rulingRegistry },
    arbiterTrust: webOfTrustArbiterTrust(assistant, { web, statusChecker }),
  })
}
