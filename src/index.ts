/**
 * Entry point of the `trust-aware-agentic-ai` library: did:ethr identities,
 * Verifiable Credentials, on-chain revocation and verification, signed Agent
 * Cards, discovery, the SSI challenge, the Web of Trust, delegation chains,
 * the signed task log with its Merkle trees, co-signatures, on-chain task
 * anchors, dispute evidence, the on-chain record of rulings, the trust in
 * arbiters and the bars of each level of risk. Nothing here depends on an
 * agent framework: the integration with Google's ADK is the separate entry
 * point `trust-aware-agentic-ai/adk`.
 */
export * from './actor.js'
export * from './anchor.js'
export * from './arbiters.js'
export * from './cards.js'
export * from './chain.js'
export * from './challenge.js'
export * from './constraints.js'
export * from './cosign.js'
export * from './credentials.js'
export * from './delegation.js'
export * from './discovery.js'
export * from './endorsements.js'
export * from './events.js'
export * from './evidence.js'
export * from './identity.js'
export * from './jws.js'
export * from './merkle.js'
export * from './risk.js'
export * from './rulings.js'
export * from './status.js'
export * from './tasklog.js'
export * from './trust.js'
export * from './verification.js'

export type {
  CredentialStatusReference,
  DIDDocument,
  IIdentifier,
  VerifiableCredential,
  VerifiablePresentation,
} from '@veramo/core-types'
