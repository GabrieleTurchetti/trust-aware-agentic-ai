/**
 * The scenario with the trust layer (milestone 1): signed Agent Cards bound
 * to DIDs, the challenge with presentations, signed task requests, and the
 * decisions of the Assistant and of Booking.
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, describe, it } from 'node:test'
import type { AgentCard, Message, MessageSendParams } from '@a2a-js/sdk'
import {
  agentCardUrl,
  cardSignatureHeader,
  createChallenge,
  createStatusChecker,
  fetchAgentCard,
  REASON,
  resolveAndVerifyAgentCard,
  signTaskRequest,
  SSI_EXTENSION_URI,
  ssiExtensionOf,
  verifyAgentCard,
  verifyChallengeResponse,
} from 'trust-aware-agentic-ai'
import { runAssistant } from '../src/assistant.js'
import { AGENTS, agentUrl, PROVIDERS, SERVER_AGENTS, SKILL, trustedIssuerDids } from '../src/cast.js'
import { checkExpectations } from '../src/scenario.js'
import { ALICE_REQUEST, parseOffersReply, parseJson } from '../src/trip.js'
import { lastEvent, type Running, sendA2a, startDeployment, TEST_PORTS } from './helpers.js'

describe('the scenario with the trust layer', { timeout: 180_000 }, () => {
  let run: Running
  const did = (id: keyof Running['world']['deployment']['dids']) => run.world.deployment.dids[id]
  const cardUrlOf = (id: (typeof SERVER_AGENTS)[number]) => agentCardUrl(agentUrl(run.world.deployment, id))

  /** The Assistant challenges ITA over A2A and returns the challenge and the raw answer. */
  const challengeIta = async () => {
    const card = (await fetchAgentCard(cardUrlOf('ita'))) as AgentCard
    const challenge = createChallenge(run.assistant.identifier.did)
    const params: MessageSendParams = {
      message: { kind: 'message', role: 'user', messageId: randomUUID(), parts: [{ kind: 'text', text: 'SSI challenge' }] },
      metadata: { [SSI_EXTENSION_URI]: challenge },
    }
    const { reply, error } = await sendA2a(card, params)
    assert.equal(error, undefined)
    return { card, challenge, response: (reply as Message).metadata?.[SSI_EXTENSION_URI] }
  }

  /** A flight search for ITA, signed by the Assistant over `nonce`. */
  const signedSearch = async (nonce: string): Promise<MessageSendParams> => {
    const params: MessageSendParams = {
      message: {
        kind: 'message',
        role: 'user',
        messageId: randomUUID(),
        parts: [{ kind: 'text', text: JSON.stringify({ type: 'flight-search', origin: 'Rome', destination: 'Milan', departureDate: '2026-11-12' }) }],
      },
    }
    const signed = await signTaskRequest(run.assistant.actor, run.assistant.identifier, {
      audience: did('ita'),
      nonce,
      messageId: params.message.messageId,
      content: params.message.parts,
    })
    return { ...params, metadata: { [SSI_EXTENSION_URI]: signed } }
  }

  before(async () => {
    run = await startDeployment('scenario', { trust: true, ports: TEST_PORTS.scenario })
  })

  after(async () => {
    await run?.stop()
  })

  it('every agent serves an Agent Card signed by its DID and bound to its DID document', async () => {
    for (const id of SERVER_AGENTS) {
      const result = await resolveAndVerifyAgentCard(run.assistant.actor, did(id), { skill: AGENTS[id].skill! })
      assert.equal(result.ok, true, `${id}: ${result.reason}`)
      assert.equal(result.reason, REASON.cardVerified)
      assert.equal(result.cardUrl, cardUrlOf(id))
      const extension = ssiExtensionOf(result.card)
      assert.equal(extension?.params.did, did(id))
      assert.equal(extension?.required, true)
      assert.deepEqual(extension?.params.attestedSkills, [AGENTS[id].skill])
      assert.deepEqual(cardSignatureHeader(result.card!.signatures![0]!), { alg: 'ES256K', kid: `${did(id)}#controllerKey` })
    }
  })

  it('a tampered Agent Card is rejected', async () => {
    const card = (await fetchAgentCard(cardUrlOf('ita'))) as AgentCard
    const options = { did: did('ita'), cardUrl: cardUrlOf('ita') }
    assert.equal((await verifyAgentCard(run.assistant.actor, card, options)).ok, true)
    const redirected = { ...card, url: 'http://localhost:9999/jsonrpc' }
    assert.equal((await verifyAgentCard(run.assistant.actor, redirected, options)).reason, REASON.cardSignature)
    const extraSkill = { ...card, skills: [...card.skills, { id: SKILL.hotel, name: 'Hotel', description: 'Rooms', tags: [] }] }
    assert.equal((await verifyAgentCard(run.assistant.actor, extraSkill, options)).reason, REASON.cardSignature)
    // Airline B's card, valid in itself, presented as ITA's.
    const other = await fetchAgentCard(cardUrlOf('airline-b'))
    assert.equal((await verifyAgentCard(run.assistant.actor, other, options)).reason, REASON.cardBinding)
  })

  it('the Assistant books the trip: ITA and Grand Hotel accepted, Airline B and Hotel B rejected', async () => {
    const answer = await runAssistant(run.assistant.assistant.agent, ALICE_REQUEST)
    const outcome = run.assistant.assistant.outcomes.at(-1)!
    assert.equal(outcome.error, undefined)
    assert.equal(outcome.booking?.did, did('booking'))
    const itinerary = outcome.itinerary!
    assert.equal(itinerary.flight?.provider, 'ITA Airways')
    assert.deepEqual(itinerary.flight?.flights.map((f) => f.number), ['AZ2010', 'AZ2035'])
    assert.equal(itinerary.flight?.price, 240)
    assert.equal(itinerary.hotel?.hotel, 'Grand Hotel')
    assert.equal(itinerary.hotel?.price, 120)
    assert.equal(itinerary.total, 360)
    assert.equal(itinerary.withinBudget, true)
    assert.match(answer, /ITA Airways AZ2010 .*Grand Hotel.*Total €360, within your budget/)

    const events = run.events()
    const verifierOf = { booking: did('assistant'), ita: did('booking'), 'airline-b': did('booking'), grandhotel: did('booking'), 'hotel-b': did('booking') }
    const expected = {
      booking: [true, REASON.accepted],
      ita: [true, REASON.accepted],
      'airline-b': [false, REASON.revoked],
      grandhotel: [true, REASON.accepted],
      'hotel-b': [false, REASON.issuer],
    } as const
    for (const id of SERVER_AGENTS) {
      const card = lastEvent(events, 'Agent Card', did(id))
      assert.equal(card?.reason, REASON.cardVerified, `${id}: every card is valid`)
      assert.equal(card?.verifier, verifierOf[id])
      const selection = lastEvent(events, 'selection', did(id))
      assert.deepEqual([selection?.ok, selection?.reason], expected[id], id)
      assert.equal(lastEvent(events, 'presentation', did(id))?.reason, expected[id][1])
    }
    assert.deepEqual(
      itinerary.candidates.map((c) => [c.name, c.accepted, c.reason]),
      PROVIDERS.map((id) => [AGENTS[id].name, expected[id][0], expected[id][1]]),
    )

    // Signed requests: the Assistant to Booking, Booking to ITA and Grand Hotel; nobody to the rejected ones.
    const requests = events.filter((e) => e.check.startsWith('signed request ('))
    assert.deepEqual(
      requests.map((e) => [e.verifier, e.holder, e.reason]).sort(),
      [
        [did('booking'), did('assistant'), REASON.requestVerified],
        [did('grandhotel'), did('booking'), REASON.requestVerified],
        [did('ita'), did('booking'), REASON.requestVerified],
      ].sort(),
    )
    assert.ok(checkExpectations(run.log, run.world.deployment).every((e) => e.pass))
  })

  it('the policies are the fixed lists of trusted issuers', () => {
    const { deployment } = run.world
    assert.deepEqual(trustedIssuerDids(deployment, 'assistant'), [did('travel-licensing')])
    assert.deepEqual(trustedIssuerDids(deployment, 'booking'), [did('caa'), did('hotel-registry')])
    assert.deepEqual(trustedIssuerDids(deployment, 'ita'), [did('caa'), did('travel-licensing')])
    assert.deepEqual(trustedIssuerDids(deployment, 'grandhotel'), [did('travel-licensing')])
  })

  it('a replayed presentation is rejected', async () => {
    const { challenge, response } = await challengeIta()
    const policy = {
      did: did('ita'),
      skill: SKILL.flight,
      trustedIssuers: trustedIssuerDids(run.world.deployment, 'booking'),
      statusChecker: createStatusChecker({ provider: run.assistant.actor.provider, chainId: run.world.deployment.network.chainId }),
    }
    const fresh = await verifyChallengeResponse(run.assistant.actor, response, { ...policy, challenge })
    assert.equal(fresh.ok, true, fresh.reason)
    // The same presentation, in answer to a new challenge.
    const replayed = await verifyChallengeResponse(run.assistant.actor, response, { ...policy, challenge: createChallenge(run.assistant.identifier.did) })
    assert.equal(replayed.ok, false)
    assert.equal(replayed.reason, REASON.challenge)
  })

  it('a replayed task request is rejected', async () => {
    const { card, response } = await challengeIta()
    const params = await signedSearch((response as { nonce: string }).nonce)
    const first = await sendA2a(card, params)
    assert.equal(first.error, undefined)
    const text = (first.reply as { artifacts?: Array<{ parts: Array<{ text?: string }> }> }).artifacts?.[0]?.parts[0]?.text ?? ''
    assert.equal(parseOffersReply(parseJson(text))?.provider, 'ITA Airways')
    const replay = await sendA2a(card, params)
    assert.match(replay.error ?? '', /nonce already used/)
    assert.equal(lastEvent(run.events(), 'signed request', did('assistant'))?.reason, REASON.nonceReplayed)
  })

  it('a request without the SSI extension, or not signed over a nonce of the agent, is refused', async () => {
    const { card } = await challengeIta()
    const params = await signedSearch('a nonce ITA never issued')
    assert.match((await sendA2a(card, params, { extension: false })).error ?? '', /SSI extension required/)
    assert.match((await sendA2a(card, params)).error ?? '', /unknown nonce/)
    const { metadata: _metadata, ...unsigned } = params
    assert.match((await sendA2a(card, unsigned)).error ?? '', /missing signed request/)
  })
})
