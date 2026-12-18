/**
 * The arbiters of a mandate: the list in the root's terms, the arbiter of an
 * engagement, and what a chain must name for an agent to accept it.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { ARBITER_TERM, ARBITERS_TERM, chainArbiter, chooseArbiter, type MandateArbiter, mandateArbitersErrors, mandateArbitersOf } from 'trust-aware-agentic-ai'

const BOARD: MandateArbiter = { did: 'did:ethr:development:0x1111111111111111111111111111111111111111', name: 'Consumer Arbitration Board', cardUrl: 'http://localhost:9409/arbiters/board.json' }
const PANEL: MandateArbiter = { did: 'did:ethr:development:0x2222222222222222222222222222222222222222', name: 'Travel Disputes Panel' }
const ROGUE = 'did:ethr:development:0x3333333333333333333333333333333333333333'

describe('the arbiters of a mandate', () => {
  it('are a non-empty list of distinct DIDs with a name, and an optional card URL', () => {
    assert.deepEqual(mandateArbitersErrors([BOARD, PANEL]), [])
    assert.deepEqual(mandateArbitersErrors([]), ['the arbiters must be a non-empty list'])
    assert.deepEqual(mandateArbitersErrors({ did: BOARD.did }), ['the arbiters must be a non-empty list'])
    assert.deepEqual(mandateArbitersErrors([BOARD, BOARD]), ['an arbiter is listed twice'])
    assert.deepEqual(mandateArbitersErrors([{ ...BOARD, did: 'board' }]), ['arbiter 0: did must be a DID'])
    assert.deepEqual(mandateArbitersErrors([{ ...BOARD, name: ' ' }]), ['arbiter 0: name must be a non-empty string'])
    assert.deepEqual(mandateArbitersErrors([{ ...BOARD, cardUrl: 'javascript:alert(1)' }]), ['arbiter 0: cardUrl must be an http(s) URL'])
    assert.deepEqual(mandateArbitersErrors([{ ...PANEL, fee: 10 }]), ['arbiter 0: unknown fields fee'])
  })

  it('are read from the terms of a root, only when the list is well formed', () => {
    assert.deepEqual(mandateArbitersOf({ [ARBITERS_TERM]: [BOARD, PANEL], mandateId: 'm-1' }), [BOARD, PANEL])
    assert.equal(mandateArbitersOf({ [ARBITERS_TERM]: [{ did: 'x' }] }), undefined)
    assert.equal(mandateArbitersOf({}), undefined)
    assert.equal(mandateArbitersOf(undefined), undefined)
  })

  it("choose the first arbiter, in the principal's order, that the agent accepts", () => {
    assert.equal(chooseArbiter([BOARD, PANEL], [PANEL.did, BOARD.did]), BOARD)
    assert.equal(chooseArbiter([PANEL, BOARD], [BOARD.did, PANEL.did]), PANEL)
    assert.equal(chooseArbiter([BOARD, PANEL], [PANEL.did]), PANEL)
    assert.equal(chooseArbiter([BOARD, PANEL], [ROGUE]), undefined, 'none in common: the agent may quote, not be engaged')
    assert.equal(chooseArbiter([BOARD], []), undefined)
  })
})

describe('the arbiter a chain names', () => {
  const root = { terms: { [ARBITERS_TERM]: [BOARD, PANEL] } }
  const leaf = (arbiter: unknown) => ({ terms: { [ARBITER_TERM]: arbiter } })

  it('is the arbiter of the last delegation, listed by the root and accepted by the agent', () => {
    assert.deepEqual(chainArbiter([root, leaf(PANEL.did)], [BOARD.did, PANEL.did]), { ok: true, arbiter: PANEL.did })
    assert.deepEqual(chainArbiter([root, { terms: {} }, leaf(BOARD.did)], [BOARD.did]), { ok: true, arbiter: BOARD.did }, 'only the root and the last link count')
  })

  it('is refused when the last delegation names none, the root does not list it, or the agent does not accept it', () => {
    const refused = (chain: Parameters<typeof chainArbiter>[0], accepted: string[]) => {
      const result = chainArbiter(chain, accepted)
      assert.equal(result.ok, false)
      return result.ok ? '' : result.message
    }
    assert.match(refused([root, {}], [BOARD.did]), /names no arbiter/)
    assert.match(refused([root, leaf('Consumer Arbitration Board')], [BOARD.did]), /names no arbiter/)
    assert.match(refused([{}, leaf(BOARD.did)], [BOARD.did]), /root lists no arbiters/)
    assert.match(refused([root, leaf(ROGUE)], [ROGUE]), /does not list .* among its arbiters/)
    assert.match(refused([root, leaf(PANEL.did)], [BOARD.did]), /not an arbiter this agent accepts/)
  })
})
