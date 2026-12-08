/**
 * The Web of Trust without a chain: paths, scores, thresholds and the
 * behaviour factor. The graph is the one of the trip planner.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  behaviourFactor,
  combinePathScores,
  DEFAULT_TRUST_THRESHOLDS,
  describeTrustPath,
  independentTrustPaths,
  raiseThresholds,
  thresholdFor,
  type TrustEdge,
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

describe('thresholds by risk', () => {
  const euro = (amount: number) => ({ amount, currency: 'EUR' })

  it('asks 0.5 for quotes, 0.7 for bookings and 0.85 for bookings above €500', () => {
    assert.deepEqual(thresholdFor(DEFAULT_TRUST_THRESHOLDS, { kind: 'quote' }), { threshold: 0.5, level: 'quote' })
    assert.deepEqual(thresholdFor(DEFAULT_TRUST_THRESHOLDS, { kind: 'booking', amount: euro(450) }), { threshold: 0.7, level: 'booking' })
    assert.deepEqual(thresholdFor(DEFAULT_TRUST_THRESHOLDS, { kind: 'booking', amount: euro(500) }), { threshold: 0.7, level: 'booking' })
    assert.deepEqual(thresholdFor(DEFAULT_TRUST_THRESHOLDS, { kind: 'booking', amount: euro(500.01) }), { threshold: 0.85, level: 'high value' })
  })

  it('treats an amount in another currency as high value', () => {
    assert.equal(thresholdFor(DEFAULT_TRUST_THRESHOLDS, { kind: 'booking', amount: { amount: 10, currency: 'GBP' } }).level, 'high value')
  })

  it('lets a policy raise the thresholds and never lower them', () => {
    const raised = raiseThresholds(DEFAULT_TRUST_THRESHOLDS, { quote: 0.3, booking: 0.8, highValueAbove: euro(300) })
    assert.deepEqual(raised, { quote: 0.5, booking: 0.8, highValue: 0.85, highValueAbove: euro(300) })
    assert.deepEqual(raiseThresholds(DEFAULT_TRUST_THRESHOLDS, { highValue: 0.5, highValueAbove: euro(800) }), DEFAULT_TRUST_THRESHOLDS)
    assert.deepEqual(
      raiseThresholds(DEFAULT_TRUST_THRESHOLDS, { highValueAbove: { amount: 1, currency: 'GBP' } }).highValueAbove,
      DEFAULT_TRUST_THRESHOLDS.highValueAbove,
    )
  })
})

describe('behaviour factor', () => {
  const DAY = 24 * 3600 * 1000
  const now = Date.UTC(2026, 11, 20)

  it('halves for every dispute proven in the last 365 days', () => {
    assert.equal(behaviourFactor([], undefined, now), 1)
    assert.equal(behaviourFactor([now - 10 * DAY], undefined, now), 0.5)
    assert.equal(behaviourFactor([now - 10 * DAY, now - 100 * DAY], undefined, now), 0.25)
  })

  it('forgets disputes older than the window, which is configurable', () => {
    assert.equal(behaviourFactor([now - 400 * DAY], undefined, now), 1)
    assert.equal(behaviourFactor([now - 400 * DAY], { factor: 0.5, windowDays: 730 }, now), 0.5)
    assert.equal(behaviourFactor([now + DAY], undefined, now), 1)
  })

  it('gives the hotel of the trip planner 0.90 × 0.5 = 0.45 after one proven dispute', () => {
    assert.equal(0.9 * behaviourFactor([now - DAY], undefined, now), 0.45)
  })
})
