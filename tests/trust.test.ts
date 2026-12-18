/**
 * The Web of Trust without a chain: paths, scores, and what rulings do to an
 * agent's score against the bars (risk.test.ts). The graph is the one of the
 * trip planner.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  agentScoreAfterRulings,
  BARS,
  combinePathScores,
  describeTrustPath,
  independentTrustPaths,
  RULING_WINDOW_MS,
  rulingFactor,
  SKILL_CREDENTIAL_VALIDITY_MS,
  type TrustEdge,
  W_AGENT,
} from 'trust-aware-agentic-ai'

const HOTEL = 'hotel-booking'
const TOUR = 'tour-booking'
const CURRENCY = 'currency-conversion'

/** The endorsements of the trip planner, by skill: endorser → endorsed. */
const EDGES: Record<string, TrustEdge[]> = {
  [HOTEL]: [
    { endorser: 'NTA', endorsed: 'Hotel Registry', weight: 0.9 },
    { endorser: 'Hotel Registry', endorsed: 'City Hotels Guild', weight: 0.7 },
    { endorser: 'Acme', endorsed: 'StayCheck', weight: 1 },
    { endorser: 'StayCheck', endorsed: 'Acme', weight: 1 },
  ],
  [TOUR]: [
    { endorser: 'NTA', endorsed: 'Guides Association', weight: 0.9 },
    { endorser: 'Guides Association', endorsed: 'Tourism Board', weight: 0.8 },
    { endorser: 'NTA', endorsed: 'Tourism Board', weight: 0.6 },
  ],
  [CURRENCY]: [{ endorser: 'Central Bank', endorsed: 'Financial Authority', weight: 0.95 }],
}

const ANCHORS: Record<string, string[]> = { [HOTEL]: ['NTA'], [TOUR]: ['NTA'], [CURRENCY]: ['Central Bank'] }

const score = (issuer: string, skill: string) => combinePathScores(independentTrustPaths(EDGES[skill]!, ANCHORS[skill]!, issuer))

describe('trust scores of the trip planner', () => {
  it('scores the anchors 1 within their skills', () => {
    assert.equal(score('NTA', HOTEL), 1)
    assert.equal(score('NTA', TOUR), 1)
    assert.equal(score('Central Bank', CURRENCY), 1)
    assert.deepEqual(independentTrustPaths(EDGES[HOTEL]!, ['NTA'], 'NTA'), [{ issuers: ['NTA'], weights: [], score: 1 }])
  })

  it('multiplies the weights along a path', () => {
    assert.equal(score('Hotel Registry', HOTEL), 0.9)
    assert.equal(score('Guides Association', TOUR), 0.9)
    assert.equal(score('Financial Authority', CURRENCY), 0.95)
    assert.equal(score('City Hotels Guild', HOTEL), 0.63)
  })

  it('combines two independent paths to the Tourism Board: 1 − (1 − 0.6)(1 − 0.9 × 0.8) = 0.888', () => {
    const paths = independentTrustPaths(EDGES[TOUR]!, ['NTA'], 'Tourism Board')
    assert.deepEqual(paths, [
      { issuers: ['NTA', 'Guides Association', 'Tourism Board'], weights: [0.9, 0.8], score: 0.72 },
      { issuers: ['NTA', 'Tourism Board'], weights: [0.6], score: 0.6 },
    ])
    assert.equal(combinePathScores(paths), 0.888)
  })

  it('gives 0 to issuers that only vouch for each other, out of reach of the anchors', () => {
    assert.equal(score('Acme', HOTEL), 0)
    assert.equal(score('StayCheck', HOTEL), 0)
    assert.deepEqual(independentTrustPaths(EDGES[HOTEL]!, ['NTA'], 'Acme'), [])
  })

  it('scores an issuer only for the skills of the anchors and endorsements', () => {
    assert.equal(score('Hotel Registry', TOUR), 0)
    assert.equal(score('NTA', CURRENCY), 0)
  })
})

describe('independent paths', () => {
  it('ignores paths longer than the maximum number of hops', () => {
    const chain: TrustEdge[] = [
      { endorser: 'A', endorsed: 'B', weight: 1 },
      { endorser: 'B', endorsed: 'C', weight: 1 },
      { endorser: 'C', endorsed: 'D', weight: 1 },
      { endorser: 'D', endorsed: 'E', weight: 0.9 },
    ]
    assert.equal(combinePathScores(independentTrustPaths(chain, ['A'], 'D', 3)), 1)
    assert.equal(combinePathScores(independentTrustPaths(chain, ['A'], 'E', 3)), 0)
    assert.equal(combinePathScores(independentTrustPaths(chain, ['A'], 'E', 4)), 0.9)
  })

  it('counts paths through the same issuer once: the best one', () => {
    const edges: TrustEdge[] = [
      { endorser: 'A', endorsed: 'X', weight: 0.9 },
      { endorser: 'X', endorsed: 'Y', weight: 1 },
      { endorser: 'Y', endorsed: 'T', weight: 1 },
      { endorser: 'X', endorsed: 'T', weight: 0.9 },
    ]
    const paths = independentTrustPaths(edges, ['A'], 'T')
    assert.deepEqual(paths.map((p) => p.issuers), [['A', 'X', 'Y', 'T']])
    assert.equal(combinePathScores(paths), 0.9)
  })

  it('counts a direct endorsement once, and the direct endorsements of several anchors each once', () => {
    assert.equal(combinePathScores(independentTrustPaths([{ endorser: 'A', endorsed: 'T', weight: 0.6 }], ['A'], 'T')), 0.6)
    const twoAnchors: TrustEdge[] = [
      { endorser: 'A1', endorsed: 'T', weight: 0.5 },
      { endorser: 'A2', endorsed: 'T', weight: 0.5 },
    ]
    assert.equal(combinePathScores(independentTrustPaths(twoAnchors, ['A1', 'A2'], 'T')), 0.75)
  })

  it('starts paths at anchors only: an anchor is never an intermediate issuer', () => {
    const edges: TrustEdge[] = [
      { endorser: 'A1', endorsed: 'A2', weight: 0.9 },
      { endorser: 'A2', endorsed: 'T', weight: 0.8 },
    ]
    assert.deepEqual(independentTrustPaths(edges, ['A1', 'A2'], 'T').map((p) => p.issuers), [['A2', 'T']])
  })

  it('breaks ties deterministically: fewer hops, then by name, whatever the order of the edges', () => {
    const edges: TrustEdge[] = [
      { endorser: 'B', endorsed: 'T', weight: 0.5 },
      { endorser: 'A', endorsed: 'T', weight: 0.5 },
      { endorser: 'A', endorsed: 'M', weight: 1 },
      { endorser: 'M', endorsed: 'T', weight: 0.5 },
    ]
    const forward = independentTrustPaths(edges, ['A', 'B'], 'T')
    const backward = independentTrustPaths([...edges].reverse(), ['A', 'B'], 'T')
    assert.deepEqual(forward, backward)
    assert.deepEqual(forward.map((p) => p.issuers), [['A', 'T'], ['B', 'T'], ['A', 'M', 'T']])
  })

  it('describes a path for people', () => {
    const [best] = independentTrustPaths(EDGES[TOUR]!, ['NTA'], 'Tourism Board')
    assert.equal(describeTrustPath(best!), 'NTA → Guides Association → Tourism Board (0.9 × 0.8 = 0.72)')
    assert.equal(describeTrustPath({ issuers: ['NTA'], weights: [], score: 1 }), 'NTA (anchor)')
    assert.equal(describeTrustPath({ issuers: ['NTA', 'X'], weights: [0.6], score: 0.6 }, (d) => d.toLowerCase()), 'nta → x (0.6)')
  })
})

describe('rulings in the agent score', () => {
  it('weigh 0.5: one ruling by a fully trusted arbiter halves the score', () => {
    assert.equal(W_AGENT, 0.5)
    assert.deepEqual([1, 0.6, 0].map(rulingFactor), [0.5, 0.7, 1])
    assert.throws(() => rulingFactor(1.2), /between 0 and 1/)
    assert.throws(() => rulingFactor(Number.NaN), /between 0 and 1/)
  })

  it('apply once, to the positive score: 0.90 → 0.45 (t = 1), 0.63 (t = 0.6), 0.225 (two rulings), unchanged (t = 0)', () => {
    assert.equal(agentScoreAfterRulings(0.9, []), 0.9)
    assert.equal(agentScoreAfterRulings(0.9, [1]), 0.45)
    assert.equal(agentScoreAfterRulings(0.9, [0.6]), 0.63)
    assert.equal(agentScoreAfterRulings(0.9, [1, 1]), 0.225)
    assert.equal(agentScoreAfterRulings(0.9, [0]), 0.9)
    assert.equal(agentScoreAfterRulings(0, [1]), 0)
    assert.throws(() => agentScoreAfterRulings(0.9, [-0.1]), /between 0 and 1/)
  })

  it('keep even an agent certified by an anchor out of every booking after one ruling: 1 − W_AGENT < BARS.low', () => {
    assert.ok(1 - W_AGENT < BARS.low, `${1 - W_AGENT} < ${BARS.low}`)
    const anchored = agentScoreAfterRulings(1, [1])
    assert.ok(anchored < BARS.low && anchored >= BARS.quote, 'it may still quote')
    assert.ok(agentScoreAfterRulings(1, [1, 1]) < BARS.quote, 'two rulings keep it out of quotes too')
    assert.ok(agentScoreAfterRulings(0.9, [1]) < BARS.quote, "the trip planner's hotel, 0.45, gives no quote either")
  })

  it('count for 365 days, the validity of a skill credential: one constant', () => {
    assert.equal(RULING_WINDOW_MS, SKILL_CREDENTIAL_VALIDITY_MS)
    assert.equal(RULING_WINDOW_MS, 365 * 24 * 3600 * 1000)
  })
})
