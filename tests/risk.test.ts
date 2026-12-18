/**
 * The risk of a booking: its facts, the points and the level the rule gives
 * them, the sum per agent, the principal's overrides, and the bar of each
 * level. No chain: the rule is pure code.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  AMOUNT_STEPS,
  amountPoints,
  assessPerAgent,
  assessRisk,
  BAR_HOPS,
  barForHops,
  barOf,
  BARS,
  bookingRisk,
  bookingRiskErrors,
  bookingRiskOf,
  compareLevels,
  CONTEXT_FACTORS,
  effectiveLevel,
  levelOfPoints,
  overrideErrors,
  type RiskFacts,
  riskFactsErrors,
} from 'trust-aware-agentic-ai'

const eur = (amount: number) => ({ amount, currency: 'EUR' })
const facts = (amount: number, nonRefundableAllowed = false, context: RiskFacts['context'] = []): RiskFacts => ({
  amount: eur(amount),
  nonRefundableAllowed,
  context,
})

describe('the bars', () => {
  it('are 0.85^h rounded down to one decimal: quote 0.5 (h = 4), low 0.6 (3), medium 0.7 (2), high 0.8 (1)', () => {
    assert.deepEqual(BARS, { quote: 0.5, low: 0.6, medium: 0.7, high: 0.8 })
    for (const [bar, hops] of Object.entries(BAR_HOPS)) assert.equal(BARS[bar as keyof typeof BARS], Math.floor(0.85 ** hops * 10) / 10, bar)
    assert.deepEqual([4, 3, 2, 1].map((h) => 0.85 ** h).map((v) => Math.round(v * 1e4) / 1e4), [0.522, 0.6141, 0.7225, 0.85])
    assert.equal(barForHops(0), 1)
    assert.throws(() => barForHops(1.5), /invalid number of hops/)
    assert.deepEqual((['low', 'medium', 'high'] as const).map(barOf), [0.6, 0.7, 0.8])
  })
})

describe('the facts of a booking', () => {
  it('are a cap in euros, whether a non-refundable booking is allowed, and the context, from a fixed list', () => {
    assert.deepEqual([...CONTEXT_FACTORS], ['lastMinute', 'forAnotherPerson'])
    assert.deepEqual(riskFactsErrors(facts(450, true, ['lastMinute', 'forAnotherPerson'])), [])
  })

  it('are refused when the rule cannot read them, field by field', () => {
    const errors = (change: Record<string, unknown>) => riskFactsErrors({ ...facts(450), ...change })
    assert.deepEqual(riskFactsErrors('a hotel'), ['the facts must be an object'])
    assert.deepEqual(errors({ amount: 450 }), ['amount: expected {"amount": number, "currency": code}'])
    assert.deepEqual(errors({ amount: { amount: 450, currency: 'GBP' } }), ['amount: in GBP, not in EUR'])
    assert.deepEqual(errors({ amount: eur(0) }), ['amount: must be more than 0'])
    assert.deepEqual(errors({ nonRefundableAllowed: 'yes' }), ['nonRefundableAllowed: expected true or false'])
    assert.deepEqual(errors({ context: 'lastMinute' }), ['context: expected a list'])
    assert.deepEqual(errors({ context: ['business'] }), ['context: unknown factor "business"'])
    assert.deepEqual(errors({ context: ['lastMinute', 'lastMinute'] }), ['context: a factor is listed twice'])
    assert.deepEqual(errors({ level: 'low' }), ['unknown fact "level"'], 'a level is computed, never given')
    assert.throws(() => assessRisk({ ...facts(450), context: ['business'] } as unknown as RiskFacts), /invalid facts: context: unknown factor/)
  })
})

describe('the rule', () => {
  it('gives the amount 0 points up to €100, 1 up to €500, 2 above, to the cent', () => {
    assert.deepEqual([...AMOUNT_STEPS], [100, 500])
    assert.deepEqual([1, 100, 100.01, 320, 500, 500.01, 2000].map((a) => amountPoints(eur(a))), [0, 0, 1, 1, 1, 2, 2])
    assert.throws(() => amountPoints({ amount: 10, currency: 'GBP' }), /must be in EUR/)
  })

  it('adds 1 point for a non-refundable booking allowed, and 1 for any context factor, however many', () => {
    assert.deepEqual(assessRisk(facts(80)).points, { amount: 0, nonRefundable: 0, context: 0, total: 0 })
    assert.deepEqual(assessRisk(facts(80, true)).points, { amount: 0, nonRefundable: 1, context: 0, total: 1 })
    assert.deepEqual(assessRisk(facts(80, false, ['lastMinute'])).points.total, 1)
    assert.deepEqual(assessRisk(facts(80, false, ['lastMinute', 'forAnotherPerson'])).points.total, 1)
    assert.deepEqual(assessRisk(facts(900, true, ['forAnotherPerson'])).points, { amount: 2, nonRefundable: 1, context: 1, total: 4 })
  })

  it('maps 0 points to low, 1 to medium, 2 or more to high', () => {
    assert.deepEqual([0, 1, 2, 3, 4].map(levelOfPoints), ['low', 'medium', 'high', 'high', 'high'])
    assert.throws(() => levelOfPoints(-1), /invalid number of points/)
    assert.ok(compareLevels('low', 'medium') < 0 && compareLevels('high', 'medium') > 0 && compareLevels('low', 'low') === 0)
  })

  it("gives Alice's trip its levels: a refundable flight up to €350 medium, a hotel up to €450 that may be non-refundable high, a refundable tour up to €80 low", () => {
    assert.equal(assessRisk(facts(350)).level, 'medium')
    assert.equal(assessRisk(facts(450, true)).level, 'high')
    assert.equal(assessRisk(facts(80)).level, 'low')
    assert.deepEqual([facts(350), facts(450, true), facts(80)].map((f) => barOf(assessRisk(f).level)), [0.7, 0.8, 0.6])
  })

  it('sums the amounts per agent: each booking of an agent is assessed on what the agent holds in all', () => {
    const assessed = assessPerAgent([
      { agent: 'did:a', facts: facts(300) },
      { agent: 'did:b', facts: facts(80) },
      { agent: 'did:a', facts: facts(300) },
    ])
    assert.deepEqual(assessed.map((a) => [a.points.amount, a.level]), [[2, 'high'], [0, 'low'], [2, 'high']])
    assert.deepEqual(assessPerAgent([{ agent: 'did:a', facts: facts(60) }, { agent: 'did:a', facts: facts(40) }]).map((a) => a.level), ['low', 'low'], '€100 in all')
    assert.deepEqual(assessPerAgent([]), [])
  })
})

describe("the principal's overrides", () => {
  const warning = 'Lowering the hotel to medium lets the assistant pick hotels with weaker backing.'

  it('raise a level freely', () => {
    assert.deepEqual(overrideErrors('low', { from: 'low', to: 'medium' }), [])
    const raised = bookingRisk(facts(80), { from: 'low', to: 'high' })
    assert.deepEqual([raised.computed, raised.level], ['low', 'high'])
  })

  it('lower a level only with the warning the principal confirmed', () => {
    assert.deepEqual(overrideErrors('high', { from: 'high', to: 'medium' }), ['a lowering needs the warning the principal confirmed'])
    assert.deepEqual(overrideErrors('high', { from: 'high', to: 'medium', warning: '  ' }), ['a lowering needs the warning the principal confirmed'])
    assert.deepEqual(overrideErrors('high', { from: 'high', to: 'medium', warning }), [])
    assert.throws(() => bookingRisk(facts(450, true), { from: 'high', to: 'low' }), /invalid override: a lowering needs the warning/)
    const lowered = bookingRisk(facts(450, true), { from: 'high', to: 'medium', warning })
    assert.deepEqual([lowered.computed, lowered.level, lowered.override?.warning], ['high', 'medium', warning])
  })

  it('start from the level the rule gives, and change it', () => {
    assert.deepEqual(overrideErrors('high', { from: 'medium', to: 'low', warning }), ['from: the rule gives high, not medium'])
    assert.deepEqual(overrideErrors('high', { from: 'high', to: 'high' }), ['to: already high'])
    assert.deepEqual(overrideErrors('high', { from: 'high', to: 'extreme' }), ['to: expected low, medium or high'])
    assert.deepEqual(overrideErrors('high', { from: 'high', to: 'medium', warning, by: 'the model' }), ['unknown field "by"'])
    assert.deepEqual(overrideErrors('high', 'lower'), ['the override must be an object'])
  })

  it('hold a lowering for the level it was confirmed for only, while a raise sets a floor', () => {
    const lowered = { from: 'high', to: 'medium', warning } as const
    assert.equal(effectiveLevel('high', lowered), 'medium')
    assert.equal(effectiveLevel('medium', { from: 'medium', to: 'low', warning }), 'low')
    // A lowering from medium does not carry over to a booking the sum per agent makes high.
    assert.equal(effectiveLevel('high', { from: 'medium', to: 'low', warning }), 'high')
    assert.equal(effectiveLevel('low', { from: 'low', to: 'medium' }), 'medium')
    assert.equal(effectiveLevel('high', { from: 'low', to: 'medium' }), 'high', 'a raise never lowers')
    assert.equal(effectiveLevel('medium'), 'medium')
  })
})

describe('a recorded risk', () => {
  const recorded = bookingRisk(facts(450, true), { from: 'high', to: 'medium', warning: 'Lowering the hotel to medium lets the assistant pick hotels with weaker backing.' })

  it('records the facts, the points, the computed level, the override and the level that sets the bar', () => {
    assert.deepEqual(recorded, {
      facts: facts(450, true),
      points: { amount: 1, nonRefundable: 1, context: 0, total: 2 },
      computed: 'high',
      override: { from: 'high', to: 'medium', warning: 'Lowering the hotel to medium lets the assistant pick hotels with weaker backing.' },
      level: 'medium',
    })
    assert.deepEqual(bookingRiskErrors(recorded), [])
    assert.deepEqual(bookingRiskErrors(JSON.parse(JSON.stringify(bookingRisk(facts(80))))), [])
  })

  it('is refused when its points or levels are not those the rule gives its facts', () => {
    assert.deepEqual(bookingRiskErrors({ ...recorded, computed: 'medium' }), ['computed: the rule gives high'])
    assert.deepEqual(bookingRiskErrors({ ...recorded, level: 'low' }), ['level: "low", where the facts and the override give medium'])
    assert.deepEqual(bookingRiskErrors({ ...recorded, points: { ...recorded.points, total: 1 } }), ['points: the rule gives 2'])
    const { override: _override, ...unwarned } = recorded
    assert.deepEqual(bookingRiskErrors(unwarned), ['level: "medium", where the facts and the override give high'], 'no override, no lowering')
    assert.deepEqual(bookingRiskErrors({ ...recorded, override: { from: 'high', to: 'medium' } }), [
      'override: a lowering needs the warning the principal confirmed',
      'level: "medium", where the facts and the override give high',
    ])
    assert.deepEqual(bookingRiskErrors({ ...recorded, facts: { ...recorded.facts, amount: eur(90) } })[0], 'points: the rule gives 1')
    assert.deepEqual(bookingRiskErrors({ ...recorded, facts: 'cheap' }), ['facts: the facts must be an object'])
    assert.deepEqual(bookingRiskErrors({ ...recorded, note: 'approved' }), ['unknown field "note"'])
  })

  it('is read from the signed terms of a delegation only when the rule confirms it', () => {
    assert.deepEqual(bookingRiskOf({ risk: recorded, component: 'hotel' }), recorded)
    assert.equal(bookingRiskOf({ risk: { ...recorded, level: 'low' } }), undefined)
    assert.equal(bookingRiskOf({ component: 'hotel' }), undefined)
    assert.equal(bookingRiskOf(undefined), undefined)
  })
})
