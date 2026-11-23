/**
 * The trust layer switch: the same agents without any SSI check. Booking
 * picks the cheapest offers, those of Airline B and Hotel B, which the trust
 * policies reject.
 */
import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { agentCardUrl, fetchAgentCard, REASON, ssiExtensionOf } from 'trust-aware-agentic-ai'
import { SsiClient } from 'trust-aware-agentic-ai/adk'
import { runAssistant } from '../src/assistant.js'
import { AGENTS, agentUrl, SERVER_AGENTS, SKILL, trustedIssuerDids } from '../src/cast.js'
import { checkExpectations } from '../src/scenario.js'
import { ALICE_REQUEST } from '../src/trip.js'
import { lastEvent, type Running, startDeployment, TEST_PORTS } from './helpers.js'

describe('the scenario without the trust layer', { timeout: 180_000 }, () => {
  let run: Running
  const did = (id: keyof Running['world']['deployment']['dids']) => run.world.deployment.dids[id]

  before(async () => {
    run = await startDeployment('baseline', { trust: false, ports: TEST_PORTS.baseline })
  })

  after(async () => {
    await run?.stop()
  })

  it('the agents serve unsigned cards that declare the extension as optional', async () => {
    for (const id of SERVER_AGENTS) {
      const card = (await fetchAgentCard(agentCardUrl(agentUrl(run.world.deployment, id)))) as { signatures?: unknown }
      assert.equal(card.signatures, undefined)
      assert.equal(ssiExtensionOf(card)?.required, false)
      assert.equal(ssiExtensionOf(card)?.params.did, did(id), 'the DID stays in the card, for discovery')
    }
  })

  it('Booking picks the cheapest offers: Airline B and Hotel B', async () => {
    const answer = await runAssistant(run.assistant.assistant.agent, ALICE_REQUEST)
    const itinerary = run.assistant.assistant.outcomes.at(-1)?.itinerary
    assert.equal(itinerary?.flight?.provider, 'Airline B')
    assert.equal(itinerary?.flight?.price, 210)
    assert.equal(itinerary?.hotel?.hotel, 'Hotel B')
    assert.equal(itinerary?.hotel?.price, 95)
    assert.equal(itinerary?.total, 305)
    assert.match(answer, /Airline B XB301 .*Hotel B.*Total €305/)

    const events = run.events()
    assert.deepEqual(
      events.filter((e) => /^(Agent Card|presentation|signed request) \(/.test(e.check)),
      [],
      'no SSI check is made',
    )
    for (const id of SERVER_AGENTS) {
      const selection = lastEvent(events, 'selection', did(id))
      assert.equal(selection?.ok, true, `${AGENTS[id].name} is accepted without checks`)
      assert.equal(selection?.reason, 'not verified (trust layer disabled)')
    }
    const falseAccepts = checkExpectations(run.log, run.world.deployment).filter((e) => !e.pass)
    assert.deepEqual(
      falseAccepts.map((e) => [e.id, e.expected.reason]),
      [
        ['airline-b', REASON.revoked],
        ['hotel-b', REASON.issuer],
      ],
    )
  })

  it('a client with the trust layer refuses the unsigned cards of the baseline', async () => {
    const client = new SsiClient({ actor: run.assistant.actor, identifier: run.assistant.identifier })
    const booking = await client.verifyAgent(
      { did: did('booking') },
      { skill: SKILL.travel, trustedIssuers: trustedIssuerDids(run.world.deployment, 'assistant') },
    )
    assert.equal(booking.accepted, false)
    assert.equal(booking.reason, REASON.cardUnsigned)
  })
})
