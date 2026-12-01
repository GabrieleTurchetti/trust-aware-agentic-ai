import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  CONSTRAINT_RULES,
  CONSTRAINT_VALUE_TYPES,
  type ConstraintRule,
  type ConstraintValueType,
  RULE_VALUE_TYPES,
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
