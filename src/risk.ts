/**
 * Risk, and the trust each level of risk needs.
 *
 * The model reads the context, the rule decides. A language model may read
 * the principal's words and propose the facts of a booking; this code turns
 * the facts into points, the points into a level and the level into a bar,
 * and every security decision rests on it. Nothing that can loosen security
 * comes from natural language: a level is lowered only by the principal,
 * after an explicit warning. A restriction may come from her words, once she
 * confirms it.
 *
 * The facts of a booking ({@link RiskFacts}): its `amount`, the most it may
 * cost (its cap), in euros; `nonRefundableAllowed`, whether the principal
 * accepts a booking that cannot be refunded; its `context`, any of
 * `lastMinute` and `forAnotherPerson`.
 *
 * | fact                   | points |
 * |------------------------|--------|
 * | amount up to €100      | 0      |
 * | amount up to €500      | 1      |
 * | amount above €500      | 2      |
 * | non-refundable allowed | +1     |
 * | any context factor     | +1     |
 *
 * 0 points is a low risk, 1 a medium risk, 2 or more a high risk. The amount
 * counts per agent: when one agent takes several bookings of a task, each of
 * them is assessed on the sum of their amounts ({@link assessPerAgent}).
 *
 * The bar is the lowest agent score (trust.ts) accepted for an action:
 *
 * | action          | bar |
 * |-----------------|-----|
 * | quote           | 0.5 |
 * | low booking     | 0.6 |
 * | medium booking  | 0.7 |
 * | high booking    | 0.8 |
 *
 * Each bar is 0.85^h rounded down to one decimal: h is how many strong
 * endorsements (weight 0.85) may stand between an anchor and the agent's
 * issuer, 4 for a quote, 3 for a low booking, 2 for medium, 1 for high
 * (0.85⁴ = 0.522, 0.85³ = 0.614, 0.85² = 0.7225, 0.85¹ = 0.85).
 *
 * One ruling by a fully trusted arbiter multiplies an agent's score by
 * 1 − W_AGENT = 0.5 (trust.ts), which is below the low bar: such an agent,
 * even one certified by an anchor, is kept out of every booking.
 *
 * The level belongs to the booking. The principal may raise it freely, or
 * lower it after an explicit warning; both are recorded with her mandate
 * ({@link LevelOverride}, {@link BookingRisk}). A lowering holds for the
 * level it was confirmed for only: if the sum per agent raises the computed
 * level above it, the computed level stands.
 */
import { constraintValueError, type Money } from './constraints.js'

/** Weight of a strong endorsement, the unit of the bars. */
export const STRONG_ENDORSEMENT_WEIGHT = 0.85

/** How many strong endorsements each bar allows between an anchor and the agent's issuer. */
export const BAR_HOPS = { quote: 4, low: 3, medium: 2, high: 1 } as const

export type BarName = keyof typeof BAR_HOPS

/** 0.85^h rounded down to one decimal. */
export function barForHops(hops: number): number {
  if (!Number.isInteger(hops) || hops < 0) throw new Error(`invalid number of hops: ${hops}`)
  return Math.floor(STRONG_ENDORSEMENT_WEIGHT ** hops * 10) / 10
}

/** The bars: quote 0.5, low 0.6, medium 0.7, high 0.8. */
export const BARS: Readonly<Record<BarName, number>> = {
  quote: barForHops(BAR_HOPS.quote),
  low: barForHops(BAR_HOPS.low),
  medium: barForHops(BAR_HOPS.medium),
  high: barForHops(BAR_HOPS.high),
}

// ---------------------------------------------------------------------------
// Facts, points and levels
// ---------------------------------------------------------------------------

/** The currency of the amounts the rule reads. */
export const RISK_CURRENCY = 'EUR'

/** What may make a booking riskier, besides its amount and its refundability. */
export const CONTEXT_FACTORS = ['lastMinute', 'forAnotherPerson'] as const
export type ContextFactor = (typeof CONTEXT_FACTORS)[number]

export const RISK_LEVELS = ['low', 'medium', 'high'] as const
export type RiskLevel = (typeof RISK_LEVELS)[number]

/** Up to these amounts, in euros, a booking scores 0 points, then 1; above the last, 2. */
export const AMOUNT_STEPS: readonly number[] = [100, 500]

/** The facts of one booking. */
export interface RiskFacts {
  /** The most the booking may cost: its cap, in euros. */
  amount: Money
  /** The principal accepts a booking that cannot be refunded. */
  nonRefundableAllowed: boolean
  context: ContextFactor[]
}

/** The points of each fact, and their sum. */
export interface RiskPoints {
  amount: number
  nonRefundable: number
  context: number
  total: number
}

export interface RiskAssessment {
  points: RiskPoints
  level: RiskLevel
}

const FACT_KEYS = ['amount', 'nonRefundableAllowed', 'context']

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const toCents = (amount: number) => Math.round(amount * 100)

export function isRiskLevel(value: unknown): value is RiskLevel {
  return RISK_LEVELS.includes(value as RiskLevel)
}

/** Negative when `a` is lower than `b`, 0 when they are the same, positive when higher. */
export function compareLevels(a: RiskLevel, b: RiskLevel): number {
  return RISK_LEVELS.indexOf(a) - RISK_LEVELS.indexOf(b)
}

/** The bar of a level of risk. */
export function barOf(level: RiskLevel): number {
  return BARS[level]
}

/** What is wrong with (untrusted) facts; empty when the rule can read them. */
export function riskFactsErrors(value: unknown): string[] {
  if (!isObject(value)) return ['the facts must be an object']
  const errors = Object.keys(value)
    .filter((key) => !FACT_KEYS.includes(key))
    .map((key) => `unknown fact "${key}"`)
  const amountError = constraintValueError('money', value.amount)
  if (amountError) errors.push(`amount: ${amountError}`)
  else {
    const amount = value.amount as Money
    if (amount.currency !== RISK_CURRENCY) errors.push(`amount: in ${amount.currency}, not in ${RISK_CURRENCY}`)
    else if (toCents(amount.amount) <= 0) errors.push('amount: must be more than 0')
  }
  if (typeof value.nonRefundableAllowed !== 'boolean') errors.push('nonRefundableAllowed: expected true or false')
  if (!Array.isArray(value.context)) errors.push('context: expected a list')
  else {
    for (const factor of value.context) {
      if (!CONTEXT_FACTORS.includes(factor as ContextFactor)) errors.push(`context: unknown factor ${JSON.stringify(factor)}`)
    }
    if (new Set(value.context).size !== value.context.length) errors.push('context: a factor is listed twice')
  }
  return errors
}

function checkedFacts(facts: RiskFacts): RiskFacts {
  const errors = riskFactsErrors(facts)
  if (errors.length > 0) throw new Error(`invalid facts: ${errors.join('; ')}`)
  return facts
}

/** The points of an amount in euros: 0 up to €100, 1 up to €500, 2 above. */
export function amountPoints(amount: Money): number {
  const error = constraintValueError('money', amount)
  if (error) throw new Error(`invalid amount: ${error}`)
  if (amount.currency !== RISK_CURRENCY) throw new Error(`the amount must be in ${RISK_CURRENCY}, not in ${amount.currency}`)
  const step = AMOUNT_STEPS.findIndex((limit) => toCents(amount.amount) <= toCents(limit))
  return step === -1 ? AMOUNT_STEPS.length : step
}

/** 0 points: low; 1: medium; 2 or more: high. */
export function levelOfPoints(points: number): RiskLevel {
  if (!Number.isInteger(points) || points < 0) throw new Error(`invalid number of points: ${points}`)
  return points === 0 ? 'low' : points === 1 ? 'medium' : 'high'
}

/** The points of each fact, their sum, and the level. */
export function assessRisk(facts: RiskFacts): RiskAssessment {
  const { amount, nonRefundableAllowed, context } = checkedFacts(facts)
  const points = { amount: amountPoints(amount), nonRefundable: nonRefundableAllowed ? 1 : 0, context: context.length > 0 ? 1 : 0 }
  const total = points.amount + points.nonRefundable + points.context
  return { points: { ...points, total }, level: levelOfPoints(total) }
}

/** A booking of a task, and the agent it goes to. */
export interface AgentBooking {
  /** The agent, e.g. its DID. */
  agent: string
  facts: RiskFacts
}

/**
 * Each booking assessed, in order, on the sum of the amounts of all the
 * bookings of its agent in the task: two bookings of €300 with the same agent
 * are each assessed as €600.
 */
export function assessPerAgent(bookings: readonly AgentBooking[]): RiskAssessment[] {
  const sums = new Map<string, number>()
  for (const { agent, facts } of bookings) sums.set(agent, (sums.get(agent) ?? 0) + toCents(checkedFacts(facts).amount.amount))
  return bookings.map(({ agent, facts }) => assessRisk({ ...facts, amount: { amount: sums.get(agent)! / 100, currency: RISK_CURRENCY } }))
}

// ---------------------------------------------------------------------------
// The principal's overrides
// ---------------------------------------------------------------------------

/** The principal's change of the level of a booking, recorded with her mandate. */
export interface LevelOverride {
  /** The level the rule gave the booking. */
  from: RiskLevel
  to: RiskLevel
  /** For a lowering: the warning she confirmed, word for word. */
  warning?: string
}

const OVERRIDE_KEYS = ['from', 'to', 'warning']

/**
 * What is wrong with an (untrusted) override of a booking whose computed
 * level is `computed`: it must start from that level and change it; a
 * lowering must carry the warning the principal confirmed.
 */
export function overrideErrors(computed: RiskLevel, value: unknown): string[] {
  if (!isObject(value)) return ['the override must be an object']
  const errors = Object.keys(value)
    .filter((key) => !OVERRIDE_KEYS.includes(key))
    .map((key) => `unknown field "${key}"`)
  if (!isRiskLevel(value.from)) errors.push('from: expected low, medium or high')
  if (!isRiskLevel(value.to)) errors.push('to: expected low, medium or high')
  if (value.warning !== undefined && typeof value.warning !== 'string') errors.push('warning: expected a text')
  if (errors.length > 0) return errors
  const [from, to] = [value.from as RiskLevel, value.to as RiskLevel]
  if (from !== computed) errors.push(`from: the rule gives ${computed}, not ${from}`)
  if (to === from) errors.push(`to: already ${from}`)
  else if (compareLevels(to, from) < 0 && (typeof value.warning !== 'string' || value.warning.trim() === '')) {
    errors.push('a lowering needs the warning the principal confirmed')
  }
  return errors
}

/**
 * The level that sets the bar: the computed one, after the override. A
 * raise sets a floor; a lowering holds only for the level it was confirmed
 * for, so that a higher computed level (e.g. from the sum per agent) stands.
 */
export function effectiveLevel(computed: RiskLevel, override?: LevelOverride): RiskLevel {
  if (!override) return computed
  if (compareLevels(override.to, override.from) > 0) return compareLevels(override.to, computed) > 0 ? override.to : computed
  return computed === override.from ? override.to : computed
}

/** The risk of one booking, as a mandate records it. */
export interface BookingRisk {
  facts: RiskFacts
  points: RiskPoints
  /** The level the rule gives the facts. */
  computed: RiskLevel
  /** The principal's change of level, if any. */
  override?: LevelOverride
  /** The level that sets the bar: the computed one, after the override. */
  level: RiskLevel
}

const BOOKING_RISK_KEYS = ['facts', 'points', 'computed', 'override', 'level']

/** The term of a root delegation that records the risk of its booking. */
export const RISK_TERM = 'risk'

/** The risk of a booking from its facts, and the principal's override if any. */
export function bookingRisk(facts: RiskFacts, override?: LevelOverride): BookingRisk {
  const { points, level: computed } = assessRisk(facts)
  if (override) {
    const errors = overrideErrors(computed, override)
    if (errors.length > 0) throw new Error(`invalid override: ${errors.join('; ')}`)
  }
  return {
    facts: structuredClone(facts),
    points,
    computed,
    ...(override ? { override: { ...override } } : {}),
    level: effectiveLevel(computed, override),
  }
}

/**
 * What is wrong with a recorded (untrusted) risk; empty when its facts are
 * valid and its points and levels are those the rule and the override give.
 */
export function bookingRiskErrors(value: unknown): string[] {
  if (!isObject(value)) return ['the risk must be an object']
  const errors = Object.keys(value)
    .filter((key) => !BOOKING_RISK_KEYS.includes(key))
    .map((key) => `unknown field "${key}"`)
  const factErrors = riskFactsErrors(value.facts)
  if (factErrors.length > 0) return [...errors, ...factErrors.map((e) => `facts: ${e}`)]
  const expected = assessRisk(value.facts as RiskFacts)
  const points = isObject(value.points) ? value.points : {}
  if ((['amount', 'nonRefundable', 'context', 'total'] as const).some((key) => points[key] !== expected.points[key]) || Object.keys(points).length !== 4) {
    errors.push(`points: the rule gives ${expected.points.total}`)
  }
  if (value.computed !== expected.level) errors.push(`computed: the rule gives ${expected.level}`)
  let override: LevelOverride | undefined
  if (value.override !== undefined) {
    const overrideProblems = overrideErrors(expected.level, value.override)
    errors.push(...overrideProblems.map((e) => `override: ${e}`))
    if (overrideProblems.length === 0) override = value.override as LevelOverride
  }
  const level = effectiveLevel(expected.level, override)
  if (value.level !== level) errors.push(`level: ${JSON.stringify(value.level)}, where the facts and the override give ${level}`)
  return errors
}

/** The risk a delegation's signed terms record (`terms.risk`), when the rule confirms it; `undefined` otherwise. */
export function bookingRiskOf(terms: Record<string, unknown> | undefined): BookingRisk | undefined {
  const value = terms?.[RISK_TERM]
  return value !== undefined && bookingRiskErrors(value).length === 0 ? (value as BookingRisk) : undefined
}
