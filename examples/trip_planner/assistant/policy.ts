/**
 * The AI Assistant's trust policy: its own anchors, the issuers it trusts
 * directly for some skills, and the Web of Trust it builds from them by
 * reading the endorsements the issuers publish (the `EndorsementList`
 * service of their DID documents). It decides on its own: no other actor,
 * and no language model, can change it.
 */
import {
  type Actor,
  type BehaviourSource,
  createStatusChecker,
  DISPUTE_RULING_CREDENTIAL_TYPE,
  rulingsBehaviourSource,
  DidServiceEndorsementSource,
  type EndorsementSource,
  type TrustAnchor,
  type TrustPolicy,
  WebOfTrust,
} from 'trust-aware-agentic-ai'
import { ASSISTANT_ANCHORS, type ActorId, type IssuerId } from '../world/cast.js'
import type { Deployment } from '../world/deployment.js'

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
 * The AI Assistant's view of the agents' behaviour: the rulings it holds in
 * its own data store, signed by the arbiter it trusts. Each ruling upheld
 * against an agent in the last 365 days halves its score.
 */
export function assistantBehaviour(assistant: Actor, deployment: Pick<Deployment, 'dids' | 'network'>): BehaviourSource {
  return rulingsBehaviourSource(assistant, {
    rulings: async () =>
      (await assistant.agent.dataStoreORMGetVerifiableCredentials())
        .map((entry) => entry.verifiableCredential)
        .filter((vc) => [vc.type].flat().includes(DISPUTE_RULING_CREDENTIAL_TYPE)),
    arbiters: [deployment.dids.arbiter],
    statusChecker: createStatusChecker({ provider: assistant.provider, chainId: deployment.network.chainId }),
  })
}
