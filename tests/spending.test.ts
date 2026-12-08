/**
 * The spending ledger of an agent: what it spent under each delegation,
 * reservations made atomically at check time, confirmed or released.
 */
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { type BudgetLimit, REASON, SpendingLedger } from 'trust-aware-agentic-ai'
import { tempDir } from './helpers.js'

const eur = (amount: number) => ({ amount, currency: 'EUR' })
const D0: BudgetLimit = { delegation: 'hash-of-D0', limit: eur(1000) }
const D1: BudgetLimit = { delegation: 'hash-of-D1', limit: eur(450) }

describe('SpendingLedger', () => {
  it('reserves within the budget and reports where the budget stood', () => {
    const ledger = new SpendingLedger()
    const check = ledger.reserve(eur(390), [D1])
    assert.equal(check.ok, true)
    assert.deepEqual(check.budgets, [{ ...D1, spent: eur(0), reserved: eur(0) }])
    assert.deepEqual(ledger.status(D1), { ...D1, spent: eur(0), reserved: eur(390) })
    if (check.ok) ledger.confirm(check.reservation)
    assert.deepEqual(ledger.status(D1), { ...D1, spent: eur(390), reserved: eur(0) })
  })

  it('refuses the second of two requests that together exceed the budget', () => {
    const ledger = new SpendingLedger()
    const first = ledger.reserve(eur(300), [D1])
    assert.ok(first.ok)
    ledger.confirm(first.reservation)
    const second = ledger.reserve(eur(200), [D1])
    assert.equal(second.ok, false)
    assert.equal(!second.ok && second.reason, REASON.budgetExceeded)
    assert.equal(!second.ok && second.message, '€200 more would exceed the budget of €450 (€300 spent, €0 reserved)')
    assert.equal(ledger.reserve(eur(150), [D1]).ok, true, 'what is left can still be spent')
  })

  it('counts open reservations, and frees them when the action fails', () => {
    const ledger = new SpendingLedger()
    const booking = ledger.reserve(eur(390), [D1])
    assert.ok(booking.ok)
    assert.equal(ledger.reserve(eur(390), [D1]).ok, false, 'the first booking is still under way')
    ledger.release(booking.reservation)
    assert.deepEqual(ledger.status(D1), { ...D1, spent: eur(0), reserved: eur(0) })
    assert.equal(ledger.reserve(eur(390), [D1]).ok, true, 'the failed booking left the budget untouched')
  })

  it('lets only one of two concurrent requests through when both do not fit', async () => {
    const ledger = new SpendingLedger()
    // Each request does some asynchronous work (the chain check), then reserves.
    const request = async () => {
      await setImmediate()
      return ledger.reserve(eur(300), [D1]).ok
    }
    const outcomes = await Promise.all([request(), request(), request()])
    assert.deepEqual(outcomes.filter(Boolean).length, 1)
    assert.deepEqual(ledger.status(D1).reserved, eur(300))
  })

  it("holds every budget of the chain: a request that fits its delegation can still exceed the principal's", () => {
    const ledger = new SpendingLedger()
    const other: BudgetLimit = { delegation: 'hash-of-another-D1', limit: eur(900) }
    const spent = ledger.reserve(eur(900), [D0, other])
    assert.ok(spent.ok)
    ledger.confirm(spent.reservation)
    const check = ledger.reserve(eur(200), [D0, D1])
    assert.equal(check.ok, false)
    assert.match(!check.ok ? check.message : '', /budget of €1,000 \(€900 spent/)
    assert.deepEqual(ledger.status(D1).reserved, eur(0), 'nothing reserved when any budget refuses')
  })

  it('confirms the amount actually spent, never more than reserved', () => {
    const ledger = new SpendingLedger()
    const check = ledger.reserve(eur(400), [D1])
    assert.ok(check.ok)
    ledger.confirm(check.reservation, eur(390))
    assert.deepEqual(ledger.status(D1).spent, eur(390))
    const again = ledger.reserve(eur(10), [D1])
    assert.ok(again.ok)
    ledger.confirm(again.reservation.id, eur(50))
    assert.deepEqual(ledger.status(D1).spent, eur(400))
  })

  it('refuses another currency, and amounts that are not money', () => {
    const ledger = new SpendingLedger()
    const pounds = ledger.reserve({ amount: 10, currency: 'GBP' }, [D1])
    assert.equal(!pounds.ok && pounds.reason, REASON.currencyMismatch)
    const negative = ledger.reserve(eur(-5), [D1])
    assert.equal(!negative.ok && negative.reason, REASON.constraintsInvalid)
  })

  it('adds amounts in micro-units, so that cents add up exactly', () => {
    const ledger = new SpendingLedger()
    const budget: BudgetLimit = { delegation: 'cents', limit: eur(0.3) }
    for (const amount of [0.1, 0.2]) {
      const check = ledger.reserve(eur(amount), [budget])
      assert.ok(check.ok)
      ledger.confirm(check.reservation)
    }
    assert.deepEqual(ledger.status(budget).spent, eur(0.3))
    assert.equal(ledger.reserve(eur(0.01), [budget]).ok, false)
  })

  it('keeps spending and open reservations across restarts in its state file', () => {
    const data = tempDir('spending')
    try {
      const stateFile = path.join(data.dir, 'agent', 'spending.json')
      const ledger = new SpendingLedger({ stateFile })
      const done = ledger.reserve(eur(300), [D1])
      assert.ok(done.ok)
      ledger.confirm(done.reservation)
      assert.ok(ledger.reserve(eur(100), [D1]).ok)
      assert.ok(existsSync(stateFile))

      const restarted = new SpendingLedger({ stateFile })
      assert.deepEqual(restarted.status(D1), { ...D1, spent: eur(300), reserved: eur(100) })
      assert.equal(restarted.reserve(eur(100), [D1]).ok, false, 'an open reservation keeps counting after a crash')
    } finally {
      data.cleanup()
    }
  })
})
