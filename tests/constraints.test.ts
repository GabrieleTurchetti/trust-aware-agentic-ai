import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  type ActionSchema,
  CONSTRAINT_RULES,
  CONSTRAINT_VALUE_TYPES,
  type ConstraintRule,
  type ConstraintSchema,
  type ConstraintValueType,
  constraintSetErrors,
  constraintValueError,
  DEFAULT_TRUST_THRESHOLDS,
  formatMoney,
  narrowingError,
  narrowingErrors,
  RULE_VALUE_TYPES,
  siblingBudgetErrors,
  TRUST_THRESHOLD_CONSTRAINTS,
  trustThresholdConstraints,
  trustThresholdsOf,
  validateActionSchemas,
} from 'trust-aware-agentic-ai'

/** The schema of `hotel.reserve` in the trip planner. */
const HOTEL_RESERVE = {
  'hotel.reserve': {
    description: 'Reserves a room',
    constraints: {
      traveller: { rule: 'equal', type: 'string' },
      city: { rule: 'equal', type: 'string' },
      dates: { rule: 'within', type: 'dateRange' },
      maxAmount: { rule: 'max', type: 'money' },
      highValueAbove: { rule: 'max', type: 'money' },
      minTrustBooking: { rule: 'min', type: 'number' },
    },
  },
}

const errorsOf = (value: unknown) => {
  const result = validateActionSchemas(value)
  return result.ok ? [] : result.errors
}

describe('the constraint vocabulary', () => {
  it('has five rules and six value types', () => {
    assert.deepEqual([...CONSTRAINT_RULES], ['subset', 'equal', 'within', 'max', 'min'])
    assert.deepEqual([...CONSTRAINT_VALUE_TYPES], ['string', 'string[]', 'number', 'date', 'dateRange', 'money'])
  })

  it('accepts a schema built from the vocabulary', () => {
    const result = validateActionSchemas(HOTEL_RESERVE)
    assert.equal(result.ok, true)
    assert.deepEqual(result.ok && result.schemas, HOTEL_RESERVE)
  })

  it('accepts every rule with the value types it applies to, and refuses the others', () => {
    for (const rule of CONSTRAINT_RULES) {
      for (const type of CONSTRAINT_VALUE_TYPES) {
        const schema = { 'a.b': { constraints: { field: { rule, type } } } }
        const allowed = RULE_VALUE_TYPES[rule as ConstraintRule].includes(type as ConstraintValueType)
        assert.equal(validateActionSchemas(schema).ok, allowed, `${rule} on ${type}`)
      }
    }
  })

  it('refuses unknown rules and value types', () => {
    assert.match(errorsOf({ 'a.b': { constraints: { f: { rule: 'atMost', type: 'number' } } } })[0]!, /unknown rule "atMost"/)
    assert.match(errorsOf({ 'a.b': { constraints: { f: { rule: 'max', type: 'euro' } } } })[0]!, /unknown value type "euro"/)
  })

  it('refuses anything beyond rule and type, so a schema cannot smuggle a default or a weaker rule', () => {
    const smuggled = { 'a.b': { constraints: { f: { rule: 'max', type: 'number', default: 1e9 } } } }
    assert.match(errorsOf(smuggled)[0]!, /unknown key "default"/)
    assert.match(errorsOf({ 'a.b': { constraints: {}, budget: 5 } })[0]!, /unknown key "budget"/)
  })

  it('refuses malformed action ids and field names', () => {
    assert.match(errorsOf({ book: { constraints: {} } })[0]!, /invalid action id "book"/)
    assert.match(errorsOf({ 'Hotel.Reserve': { constraints: {} } })[0]!, /invalid action id/)
    assert.match(errorsOf({ 'a.b': { constraints: { 'max-amount': { rule: 'max', type: 'number' } } } })[0]!, /invalid constraint field/)
  })

  it('refuses structures that are not schemas', () => {
    for (const bad of [null, [], 'actions', { 'a.b': [] }, { 'a.b': { constraints: [] } }, { 'a.b': { constraints: { f: 'max' } } }]) {
      assert.equal(validateActionSchemas(bad).ok, false, JSON.stringify(bad))
    }
  })
})

const eur = (amount: number) => ({ amount, currency: 'EUR' })

/** The schema the trip planner's agents publish for their actions. */
const TRIP: ActionSchema = {
  constraints: {
    traveller: { rule: 'equal', type: 'string' },
    city: { rule: 'equal', type: 'string' },
    dates: { rule: 'within', type: 'dateRange' },
    maxAmount: { rule: 'max', type: 'money' },
    ...TRUST_THRESHOLD_CONSTRAINTS,
    room: { rule: 'equal', type: 'string' },
  },
}

/** Alice's mandate, D0. */
const D0 = {
  traveller: 'Alice',
  city: 'London',
  dates: { from: '2026-12-12', to: '2026-12-14' },
  maxAmount: eur(1000),
  ...trustThresholdConstraints(DEFAULT_TRUST_THRESHOLDS),
}

/** The hotel's delegation, D1: €450, same thresholds. */
const D1 = { ...D0, maxAmount: eur(450) }

describe('constraint values', () => {
  const cases: Array<[ConstraintValueType, unknown, boolean]> = [
    ['string', 'London', true],
    ['string', '', false],
    ['string', 3, false],
    ['string[]', ['hotel.reserve'], true],
    ['string[]', [], true],
    ['string[]', ['a', 1], false],
    ['string[]', 'a', false],
    ['number', 0.7, true],
    ['number', Number.NaN, false],
    ['number', Number.POSITIVE_INFINITY, false],
    ['number', '0.7', false],
    ['date', '2026-12-12', true],
    ['date', '2026-02-30', false],
    ['date', '12/12/2026', false],
    ['date', '2026-12-12T10:00:00Z', false],
    ['dateRange', { from: '2026-12-12', to: '2026-12-14' }, true],
    ['dateRange', { from: '2026-12-12', to: '2026-12-12' }, true],
    ['dateRange', { from: '2026-12-14', to: '2026-12-12' }, false],
    ['dateRange', { from: '2026-12-12' }, false],
    ['dateRange', { from: '2026-12-12', to: '2026-12-14', rule: 'within' }, false],
    ['money', eur(450), true],
    ['money', eur(0), true],
    ['money', eur(-1), false],
    ['money', { amount: 450, currency: 'eur' }, false],
    ['money', { amount: 450, currency: 'EUR', rule: 'min' }, false],
    ['money', 450, false],
  ]

  it('accepts the values of each type and nothing else', () => {
    for (const [type, value, valid] of cases) {
      assert.equal(constraintValueError(type, value) === undefined, valid, `${type} ${JSON.stringify(value)}`)
    }
  })

  it('formats amounts for people', () => {
    assert.equal(formatMoney(eur(1000)), '€1,000')
    assert.equal(formatMoney(eur(389.5)), '€389.50')
    assert.equal(formatMoney({ amount: 12, currency: 'GBP' }), '£12')
  })
})

describe('narrowing, rule by rule', () => {
  const rule = (rule: ConstraintRule, type: ConstraintValueType): ConstraintSchema => ({ rule, type })
  const cases: Array<[ConstraintSchema, unknown, unknown, RegExp | undefined]> = [
    [rule('subset', 'string[]'), ['flight.book', 'hotel.reserve'], ['hotel.reserve'], undefined],
    [rule('subset', 'string[]'), ['hotel.reserve'], ['hotel.reserve', 'tour.book'], /tour\.book not in the parent's hotel\.reserve/],
    [rule('equal', 'string'), 'London', 'London', undefined],
    [rule('equal', 'string'), 'London', 'Paris', /Paris differs from the parent's London/],
    [rule('equal', 'number'), 2, 2, undefined],
    [rule('equal', 'number'), 2, 3, /3 differs from the parent's 2/],
    [rule('equal', 'date'), '2026-12-12', '2026-12-12', undefined],
    [rule('equal', 'date'), '2026-12-12', '2026-12-13', /differs/],
    [rule('within', 'dateRange'), D0.dates, { from: '2026-12-13', to: '2026-12-13' }, undefined],
    [rule('within', 'dateRange'), D0.dates, D0.dates, undefined],
    [rule('within', 'dateRange'), D0.dates, { from: '2026-12-11', to: '2026-12-14' }, /2026-12-11 to 2026-12-14 is not within the parent's 2026-12-12 to 2026-12-14/],
    [rule('within', 'dateRange'), D0.dates, { from: '2026-12-12', to: '2026-12-15' }, /is not within/],
    [rule('max', 'money'), eur(1000), eur(450), undefined],
    [rule('max', 'money'), eur(1000), eur(1000), undefined],
    [rule('max', 'money'), eur(1000), eur(1200), /€1,200 is above the parent's €1,000/],
    [rule('max', 'money'), eur(1000), { amount: 10, currency: 'GBP' }, /£10 is in another currency than the parent's €1,000/],
    [rule('max', 'number'), 3, 2, undefined],
    [rule('max', 'number'), 3, 4, /4 is above the parent's 3/],
    [rule('max', 'date'), '2026-12-14', '2026-12-13', undefined],
    [rule('max', 'date'), '2026-12-14', '2026-12-15', /above/],
    [rule('min', 'number'), 0.7, 0.8, undefined],
    [rule('min', 'number'), 0.7, 0.7, undefined],
    [rule('min', 'number'), 0.7, 0.3, /0\.3 is below the parent's 0\.7/],
    [rule('min', 'money'), eur(10), eur(20), undefined],
    [rule('min', 'money'), eur(10), eur(5), /€5 is below the parent's €10/],
    [rule('min', 'date'), '2026-12-12', '2026-12-13', undefined],
    [rule('min', 'date'), '2026-12-12', '2026-12-11', /below/],
  ]

  it('narrows or not, as each rule says', () => {
    for (const [constraint, parent, child, error] of cases) {
      const result = narrowingError(constraint, parent, child)
      const label = `${constraint.rule} ${JSON.stringify(parent)} → ${JSON.stringify(child)}`
      if (error) assert.match(result ?? '', error, label)
      else assert.equal(result, undefined, label)
    }
  })

  it('never lets a link weaken the trust thresholds', () => {
    const with_ = (field: string, value: unknown) => narrowingErrors(TRIP, D0, { ...D0, [field]: value })
    assert.deepEqual(with_('highValueAbove', eur(400)), [], 'a lower high-value amount is stricter')
    assert.match(with_('highValueAbove', eur(600))[0]!, /highValueAbove: €600 is above the parent's €500/)
    assert.deepEqual(with_('minTrustBooking', 0.8), [], 'a higher minimum is stricter')
    assert.match(with_('minTrustBooking', 0.3)[0]!, /minTrustBooking: 0\.3 is below the parent's 0\.7/)
    assert.match(with_('minTrustHighValue', 0.5)[0]!, /minTrustHighValue: 0\.5 is below the parent's 0\.85/)
    assert.match(with_('minTrustQuote', 0)[0]!, /minTrustQuote: 0 is below the parent's 0\.5/)
  })

  it('reads the thresholds back from the constraints', () => {
    assert.deepEqual(trustThresholdsOf(D0), DEFAULT_TRUST_THRESHOLDS)
    assert.deepEqual(trustThresholdsOf({ minTrustBooking: 0.9, minTrustQuote: 'high' }), { booking: 0.9 })
  })
})

describe('narrowing a constraint set', () => {
  it("accepts the hotel's delegation under Alice's mandate, and new constraints", () => {
    assert.deepEqual(narrowingErrors(TRIP, D0, D1), [])
    assert.deepEqual(narrowingErrors(TRIP, D0, { ...D1, room: 'double' }), [])
    assert.deepEqual(narrowingErrors(TRIP, D0, { ...D1, dates: { from: '2026-12-12', to: '2026-12-14' }, minTrustBooking: 0.75 }), [])
  })

  it('refuses a child that drops a constraint of its parent', () => {
    const { city: _city, ...withoutCity } = D1
    assert.deepEqual(narrowingErrors(TRIP, D0, withoutCity), ['drops the constraint "city"'])
  })

  it('refuses unknown constraints, in the child or in the parent', () => {
    assert.deepEqual(narrowingErrors(TRIP, D0, { ...D1, budget: eur(5000) }), ['unknown constraint "budget"'])
    assert.deepEqual(narrowingErrors(TRIP, { ...D0, cabin: 'first' }, D1), ['parent: unknown constraint "cabin"'])
  })

  it('refuses mistyped values', () => {
    assert.match(narrowingErrors(TRIP, D0, { ...D1, maxAmount: 450 })[0]!, /^maxAmount: expected \{"amount": number, "currency": code\}/)
    assert.match(narrowingErrors(TRIP, D0, { ...D1, dates: '2026-12-12/2026-12-14' })[0]!, /^dates: expected/)
  })

  it('takes the rule from the verifier\'s schema only: a value that carries a rule of its own is mistyped', () => {
    // The delegator tries to turn the maximum into a minimum, or to lower a minimum with a rule of its own.
    const relabelled = { ...D1, maxAmount: { amount: 5000, currency: 'EUR', rule: 'min' } }
    assert.deepEqual(narrowingErrors(TRIP, D0, relabelled), ['maxAmount: unexpected key "rule"'])
    const smuggled = { ...D1, minTrustBooking: { rule: 'max', value: 0.3 } }
    assert.deepEqual(narrowingErrors(TRIP, D0, smuggled), ['minTrustBooking: expected a finite number'])
    // The same values narrow, or not, by the verifier's rule.
    const over = { ...D1, maxAmount: eur(1200) }
    assert.match(narrowingErrors(TRIP, D0, over)[0]!, /above/)
    const lenient: ActionSchema = { constraints: { ...TRIP.constraints, maxAmount: { rule: 'min', type: 'money' } } }
    assert.deepEqual(narrowingErrors(lenient, D0, over), [], 'only a verifier that publishes another rule decides otherwise')
  })

  it('checks a set against the schema on its own', () => {
    assert.deepEqual(constraintSetErrors(TRIP, D0), [])
    assert.deepEqual(constraintSetErrors(TRIP, []), ['constraints must be an object of field → value'])
    assert.deepEqual(constraintSetErrors(TRIP, { toString: 'x' }), ['unknown constraint "toString"'])
  })
})

describe('sibling budgets', () => {
  it('accepts budgets that fit in the parent: 350 + 450 + 80 = 880 ≤ 1,000', () => {
    assert.deepEqual(siblingBudgetErrors(D0, [{ maxAmount: eur(350) }, { maxAmount: eur(450) }, { maxAmount: eur(80) }]), [])
    assert.deepEqual(siblingBudgetErrors(D0, [{ maxAmount: eur(500) }, { maxAmount: eur(500) }]), [])
    assert.deepEqual(siblingBudgetErrors({ maxAmount: eur(0.3) }, [{ maxAmount: eur(0.1) }, { maxAmount: eur(0.2) }]), [])
  })

  it('refuses budgets that overshoot, or that cannot be added up', () => {
    assert.deepEqual(siblingBudgetErrors(D0, [{ maxAmount: eur(350) }, { maxAmount: eur(450) }, { maxAmount: eur(250) }]), [
      "the budgets sum to €1,050, above the parent's €1,000",
    ])
    assert.match(siblingBudgetErrors(D0, [{ maxAmount: { amount: 100, currency: 'GBP' } }])[0]!, /child 0: budget in GBP/)
    assert.match(siblingBudgetErrors(D0, [{ city: 'London' }])[0]!, /child 0: no budget/)
    assert.match(siblingBudgetErrors({ city: 'London' }, [])[0]!, /the parent has no budget/)
  })
})
