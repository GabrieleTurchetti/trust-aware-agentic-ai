/**
 * `trust-aware-agentic-ai/adk`: the SSI trust extension for agents built with
 * Google's Agent Development Kit (ADK), served and called over A2A.
 *
 * This is the only part of the library that depends on ADK and on the A2A
 * SDK. The trust logic it uses (signed Agent Cards, challenge, signed
 * requests, delegation chains, the task log, co-signatures) is in the main
 * entry point, `trust-aware-agentic-ai`.
 */
export * from './client.js'
export * from './parts.js'
export * from './server.js'
