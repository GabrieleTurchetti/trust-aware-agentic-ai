/**
 * Calling A2A agents with the SSI trust extension, from an ADK agent.
 *
 * {@link SsiClient.verifyAgent} starts from a DID, typically found in a
 * discovery index:
 *
 * 1. it resolves the DID on-chain, fetches the Agent Card listed in its DID
 *    document and verifies it: signature with the DID's current key, two-way
 *    binding, requested skill (cards.ts);
 * 2. it sends a challenge over A2A (`message/send`, extension activated with
 *    the `X-A2A-Extensions` header) and verifies the presentation in the
 *    answer: nonce, credentials, status bits, skill, trusted issuers
 *    (challenge.ts). The answer also carries the server's nonce.
 *
 * {@link SsiClient.remoteAgent} then returns an ADK `RemoteA2AAgent` for the
 * verified agent. Its request activates the extension and carries a task
 * request signed over the server's nonce, added by a `beforeRequestCallback`
 * once ADK has built the A2A message.
 *
 * With `trust: false` nothing is verified: the card is fetched from the URL
 * the caller already has (from the index), and the request is plain A2A.
 */
import type { AgentCard, Message, MessageSendParams } from '@a2a-js/sdk'
import {
  type AfterArgs,
  type BeforeArgs,
  type CallInterceptor,
  ClientFactory,
  ClientFactoryOptions,
  ServiceParameters,
  withA2AExtensions,
} from '@a2a-js/sdk/client'
import { InMemoryRunner, RemoteA2AAgent } from '@google/adk'
import type { IIdentifier } from '@veramo/core-types'
import { randomUUID } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import type { Actor } from '../actor.js'
import { fetchAgentCard, resolveAndVerifyAgentCard, SSI_EXTENSION_URI } from '../cards.js'
import { createChallenge, signTaskRequest, verifyChallengeResponse } from '../challenge.js'
import type { CheckResult } from '../events.js'
import { REASON, type StatusChecker } from '../verification.js'

/** Adds the SSI extension to the `X-A2A-Extensions` header of every call. */
class SsiExtensionInterceptor implements CallInterceptor {
  async before(args: BeforeArgs): Promise<void> {
    args.options = {
      ...args.options,
      serviceParameters: ServiceParameters.createFrom(args.options?.serviceParameters, withA2AExtensions(SSI_EXTENSION_URI)),
    }
  }

  async after(_args: AfterArgs): Promise<void> {}
}

/** An A2A client factory whose clients activate the SSI extension. */
export function ssiClientFactory(): ClientFactory {
  return new ClientFactory(
    ClientFactoryOptions.createFrom(ClientFactoryOptions.default, {
      clientConfig: { interceptors: [new SsiExtensionInterceptor()] },
    }),
  )
}

/** A candidate agent, e.g. an entry of a discovery index. */
export interface AgentCandidate {
  did: string
  name?: string
  /** Where its card is, according to the index; only used with `trust: false`. */
  cardUrl?: string
}

/** What the client requires from an agent. */
export interface AgentPolicy {
  skill: string
  /** DIDs of the issuers the client accepts for the skill credential. */
  trustedIssuers: string[]
}

/** One check made by the client. */
export interface ClientCheck {
  check: 'Agent Card' | 'presentation'
  /** DID of the agent being verified. */
  did: string
  name: string
  result: CheckResult
}

export interface VerifiedAgent {
  did: string
  name: string
  accepted: boolean
  /** Reason of the last check, e.g. `accepted` or `revoked credential`. */
  reason: string
  card?: AgentCard
  cardUrl?: string
  checks: ClientCheck[]
  /** The server's nonce: single use, consumed by the next request. */
  serverNonce?: string
  durationMs: number
}

export interface SsiClientOptions {
  /** The client's own Veramo agent, with the keys of its DID. */
  actor: Actor
  identifier: IIdentifier
  /** Verify agents and sign requests (default `true`). */
  trust?: boolean
  /** Reads status bits; required for credentials with a status entry. */
  statusChecker?: StatusChecker
  /** Receives every check, e.g. to write it to an event log. */
  onCheck?: (check: ClientCheck) => void
  /** Receives one readable line per step. */
  log?: (line: string) => void
}

/** ADK agent names must be JavaScript identifiers. */
export function adkAgentName(name: string): string {
  const id = name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '')
  return /^[a-z_]/.test(id) ? id : `agent_${id}`
}

function messageOf(text: string, metadata?: Record<string, unknown>): MessageSendParams {
  return {
    message: { kind: 'message', role: 'user', messageId: randomUUID(), parts: [{ kind: 'text', text }] },
    ...(metadata ? { metadata } : {}),
  }
}

export class SsiClient {
  readonly trust: boolean

  constructor(private readonly options: SsiClientOptions) {
    this.trust = options.trust !== false
  }

  get did(): string {
    return this.options.identifier.did
  }

  /**
   * Verifies the agent behind `candidate.did` for `policy`: its Agent Card,
   * then the presentation it sends in answer to a challenge. The agent is
   * accepted only if both checks pass.
   */
  async verifyAgent(candidate: AgentCandidate, policy: AgentPolicy): Promise<VerifiedAgent> {
    const start = performance.now()
    const elapsed = () => Math.round((performance.now() - start) * 100) / 100
    const checks: ClientCheck[] = []
    let name = candidate.name ?? candidate.did
    const record = (check: ClientCheck['check'], result: CheckResult) => {
      const entry: ClientCheck = { check, did: candidate.did, name, result }
      checks.push(entry)
      this.options.onCheck?.(entry)
    }

    if (!this.trust) {
      if (!candidate.cardUrl) throw new Error(`no card URL for ${candidate.did}`)
      const card = (await fetchAgentCard(candidate.cardUrl)) as AgentCard
      return {
        did: candidate.did,
        name: candidate.name ?? card.name,
        accepted: true,
        reason: 'not verified (trust layer disabled)',
        card,
        cardUrl: candidate.cardUrl,
        checks,
        durationMs: elapsed(),
      }
    }

    // 1. DID document and Agent Card.
    const resolved = await resolveAndVerifyAgentCard(this.options.actor, candidate.did, { skill: policy.skill })
    if (typeof resolved.card?.name === 'string' && !candidate.name) name = resolved.card.name
    record('Agent Card', resolved)
    const base = { did: candidate.did, name, checks, ...(resolved.cardUrl ? { cardUrl: resolved.cardUrl } : {}) }
    if (!resolved.ok || !resolved.card) return { ...base, accepted: false, reason: resolved.reason, durationMs: elapsed() }
    const card = resolved.card as unknown as AgentCard
    this.options.log?.(`${name}: Agent Card verified (${String(resolved.details?.kid)})`)

    // 2. Challenge and presentation.
    const challenge = createChallenge(this.did)
    let response: unknown
    const challengeStart = performance.now()
    try {
      const client = await ssiClientFactory().createFromAgentCard(card)
      const reply = await client.sendMessage(messageOf('SSI challenge', { [SSI_EXTENSION_URI]: challenge }))
      response = reply.kind === 'message' ? (reply as Message).metadata?.[SSI_EXTENSION_URI] : undefined
    } catch (e) {
      const result: CheckResult = {
        ok: false,
        reason: REASON.challengeResponse,
        durationMs: Math.round((performance.now() - challengeStart) * 100) / 100,
        details: { did: candidate.did, message: (e as Error).message },
      }
      record('presentation', result)
      return { ...base, accepted: false, reason: result.reason, card, durationMs: elapsed() }
    }
    const verification = await verifyChallengeResponse(this.options.actor, response, {
      challenge,
      did: candidate.did,
      skill: policy.skill,
      trustedIssuers: policy.trustedIssuers,
      ...(this.options.statusChecker ? { statusChecker: this.options.statusChecker } : {}),
    })
    // The time of the round trip, not only of the verification.
    const result = { ...verification, durationMs: Math.round((performance.now() - challengeStart) * 100) / 100 }
    delete (result as { serverNonce?: string }).serverNonce
    record('presentation', result)
    return {
      ...base,
      accepted: verification.ok,
      reason: verification.reason,
      card,
      ...(verification.serverNonce ? { serverNonce: verification.serverNonce } : {}),
      durationMs: elapsed(),
    }
  }

  /**
   * An ADK `RemoteA2AAgent` that sends one request to `agent`, signed over the
   * nonce it got during verification. The nonce is single use: verify the
   * agent again before sending another request.
   */
  remoteAgent(agent: VerifiedAgent, options: { name?: string } = {}): RemoteA2AAgent {
    if (!agent.card) throw new Error(`no Agent Card for ${agent.name}`)
    if (!agent.accepted) throw new Error(`${agent.name} was not accepted: ${agent.reason}`)
    const card = agent.card
    return new RemoteA2AAgent({
      name: options.name ?? adkAgentName(card.name),
      description: card.description,
      agentCard: card,
      // Do not forward the metadata of the request this client is serving.
      metadata: {},
      ...(this.trust
        ? {
            clientFactory: ssiClientFactory(),
            beforeRequestCallbacks: [async (_ctx: unknown, params: MessageSendParams) => this.signRequest(agent, params)],
          }
        : {}),
    })
  }

  private async signRequest(agent: VerifiedAgent, params: MessageSendParams): Promise<void> {
    const nonce = agent.serverNonce
    if (!nonce) throw new Error(`no nonce from ${agent.name}: verify it again before sending another request`)
    delete agent.serverNonce
    const signed = await signTaskRequest(this.options.actor, this.options.identifier, {
      audience: agent.did,
      nonce,
      messageId: params.message.messageId,
      content: params.message.parts,
    })
    params.metadata = { ...params.metadata, [SSI_EXTENSION_URI]: signed }
    this.options.log?.(`${agent.name}: task request signed over its nonce`)
  }
}

export interface RemoteReply {
  /** Text of the remote agent's answer: its text parts, joined. */
  text: string
  /** The text parts one by one, e.g. to parse each as JSON. */
  parts: string[]
  /** Error reported by `RemoteA2AAgent`, e.g. a refused request or a failed task. */
  error?: string
  durationMs: number
}

/** Sends `text` to a remote agent through its own ADK runner, and collects its answer. */
export async function askRemoteAgent(remote: RemoteA2AAgent, text: string, userId = 'client'): Promise<RemoteReply> {
  const runner = new InMemoryRunner({ agent: remote, appName: remote.name })
  const start = performance.now()
  const texts: string[] = []
  let error: string | undefined
  for await (const event of runner.runEphemeral({ userId, newMessage: { role: 'user', parts: [{ text }] } })) {
    if (event.errorMessage) error = event.errorMessage
    for (const part of event.content?.parts ?? []) if (part.text && !part.thought) texts.push(part.text)
  }
  return {
    text: texts.join(''),
    parts: texts,
    ...(error !== undefined ? { error } : {}),
    durationMs: Math.round((performance.now() - start) * 100) / 100,
  }
}
