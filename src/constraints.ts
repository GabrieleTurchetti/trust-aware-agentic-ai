/**
 * The constraint vocabulary of delegations.
 *
 * An agent publishes, in its signed Agent Card, one schema per action it
 * executes: for each constraint field, the *rule* that narrows it along a
 * delegation chain and the *type* of its value. A delegation carries only
 * values; the rule always comes from the verifier's own schema, never from
 * the delegation, so a delegator cannot relabel a field to weaken it.
 *
 * Rules, and the value types each one accepts:
 *
 * | Rule     | Child against parent             | Value types                           |
 * |----------|----------------------------------|---------------------------------------|
 * | `subset` | every element is in the parent   | `string[]`                            |
 * | `equal`  | the same value                   | `string`, `number`, `date`, `boolean` |
 * | `within` | the range lies inside the parent | `dateRange`                           |
 * | `max`    | not above the parent             | `number`, `money`, `date`             |
 * | `min`    | not below the parent             | `number`, `money`, `date`             |
 *
 * Value types: `string` (non-empty); `string[]`; `number` (finite); `date`
 * (`YYYY-MM-DD`, a real calendar day); `dateRange` (`{"from": date, "to":
 * date}`, from ≤ to, both days included); `money` (`{"amount": number ≥ 0,
 * "currency": "EUR"}`, an ISO 4217 code); `boolean` (`true` or `false`,
 * e.g. `"refundable": true` under `equal`, which no link of the chain can
 * turn to `false`). Values are strict: an object with any other key is not a
 * value of its type, so a delegation that writes `{"rule": "min", "value":
 * 0.3}` in place of a number is simply mistyped.
 *
 * A child narrows its parent when it carries every field of the parent, each
 * narrowed by its rule. It may add fields its parent does not have (a new
 * constraint only narrows further), provided the schema declares them: a
 * field the verifier does not know is refused, since it could not be
 * enforced. Money values compare only in the same currency.
 */

export const CONSTRAINT_RULES = ['subset', 'equal', 'within', 'max', 'min'] as const
export type ConstraintRule = (typeof CONSTRAINT_RULES)[number]

export const CONSTRAINT_VALUE_TYPES = ['string', 'string[]', 'number', 'date', 'dateRange', 'money', 'boolean'] as const
export type ConstraintValueType = (typeof CONSTRAINT_VALUE_TYPES)[number]

/** The value types each rule accepts. */
export const RULE_VALUE_TYPES: Readonly<Record<ConstraintRule, readonly ConstraintValueType[]>> = {
  subset: ['string[]'],
  equal: ['string', 'number', 'date', 'boolean'],
  within: ['dateRange'],
  max: ['number', 'money', 'date'],
  min: ['number', 'money', 'date'],
}

/** How a verifier narrows one constraint field. */
export interface ConstraintSchema {
  rule: ConstraintRule
  type: ConstraintValueType
}

/** The schema of one action, e.g. `hotel.reserve`. */
export interface ActionSchema {
  description?: string
  /** Constraint field name → rule and value type. */
  constraints: Record<string, ConstraintSchema>
}

/** Action id → schema, as published in the Agent Card (`params.actions`). */
export type ActionSchemas = Record<string, ActionSchema>

/** Action ids are dotted lower-case names, e.g. `flight.book`. */
export const ACTION_ID_PATTERN = /^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+$/
/** Constraint fields are camelCase names, e.g. `maxAmount`. */
export const CONSTRAINT_FIELD_PATTERN = /^[a-z][A-Za-z0-9]*$/

export type SchemaValidation = { ok: true; schemas: ActionSchemas } | { ok: false; errors: string[] }

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

function unexpectedKeys(value: Record<string, unknown>, allowed: readonly string[]): string[] {
  return Object.keys(value).filter((key) => !allowed.includes(key))
}

/**
 * Checks an (untrusted) `actions` declaration against the vocabulary: action
 * ids and field names are well formed, every field has a known rule and a
 * value type that rule accepts, and nothing else is declared.
 */
export function validateActionSchemas(value: unknown): SchemaValidation {
  const errors: string[] = []
  if (!isObject(value)) return { ok: false, errors: ['actions must be an object of action id → schema'] }
  for (const [action, schema] of Object.entries(value)) {
    if (!ACTION_ID_PATTERN.test(action)) errors.push(`invalid action id "${action}"`)
    if (!isObject(schema)) {
      errors.push(`${action}: the schema must be an object`)
      continue
    }
    for (const key of unexpectedKeys(schema, ['description', 'constraints'])) errors.push(`${action}: unknown key "${key}"`)
    if (schema.description !== undefined && typeof schema.description !== 'string') errors.push(`${action}: description must be a string`)
    if (!isObject(schema.constraints)) {
      errors.push(`${action}: constraints must be an object of field → {rule, type}`)
      continue
    }
    for (const [field, constraint] of Object.entries(schema.constraints)) {
      const where = `${action}.${field}`
      if (!CONSTRAINT_FIELD_PATTERN.test(field)) errors.push(`invalid constraint field "${where}"`)
      if (!isObject(constraint)) {
        errors.push(`${where}: must be {rule, type}`)
        continue
      }
      for (const key of unexpectedKeys(constraint, ['rule', 'type'])) errors.push(`${where}: unknown key "${key}"`)
      const { rule, type } = constraint
      if (!CONSTRAINT_RULES.includes(rule as ConstraintRule)) {
        errors.push(`${where}: unknown rule ${JSON.stringify(rule)}`)
      } else if (!CONSTRAINT_VALUE_TYPES.includes(type as ConstraintValueType)) {
        errors.push(`${where}: unknown value type ${JSON.stringify(type)}`)
      } else if (!RULE_VALUE_TYPES[rule as ConstraintRule].includes(type as ConstraintValueType)) {
        errors.push(`${where}: rule "${rule}" does not apply to values of type "${type}"`)
      }
    }
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true, schemas: value as unknown as ActionSchemas }
}

// ---------------------------------------------------------------------------
// Values
// ---------------------------------------------------------------------------

/** An amount of money: `{"amount": 450, "currency": "EUR"}`. */
export interface Money {
  amount: number
  /** ISO 4217 code, e.g. `EUR`. */
  currency: string
}

/** Calendar days, both included: `{"from": "2026-12-12", "to": "2026-12-14"}`. */
export interface DateRange {
  from: string
  to: string
}

/** The value of one constraint field. */
export type ConstraintValue = string | string[] | number | boolean | DateRange | Money

/** Field → value: the constraints of a delegation, or the parameters of a request made under one. */
export type ConstraintSet = Record<string, ConstraintValue>

const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/
const CURRENCY_PATTERN = /^[A-Z]{3}$/

/** `true` for a real calendar day written `YYYY-MM-DD`. */
export function isDate(value: unknown): value is string {
  const match = typeof value === 'string' ? DATE_PATTERN.exec(value) : null
  if (!match) return false
  const day = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])))
  return day.toISOString().slice(0, 10) === value
}

function keysError(value: Record<string, unknown>, allowed: readonly string[]): string | undefined {
  const extra = unexpectedKeys(value, allowed)
  return extra.length > 0 ? `unexpected key ${extra.map((k) => `"${k}"`).join(', ')}` : undefined
}

/** Why `value` is not a value of `type`; `undefined` when it is one. */
export function constraintValueError(type: ConstraintValueType, value: unknown): string | undefined {
  switch (type) {
    case 'string':
      return typeof value === 'string' && value.length > 0 ? undefined : 'expected a non-empty string'
    case 'string[]':
      return Array.isArray(value) && value.every((v) => typeof v === 'string' && v.length > 0)
        ? undefined
        : 'expected an array of non-empty strings'
    case 'number':
      return typeof value === 'number' && Number.isFinite(value) ? undefined : 'expected a finite number'
    case 'date':
      return isDate(value) ? undefined : 'expected a date (YYYY-MM-DD)'
    case 'boolean':
      return typeof value === 'boolean' ? undefined : 'expected true or false'
    case 'dateRange': {
      if (!isObject(value)) return 'expected {"from": date, "to": date}'
      const keys = keysError(value, ['from', 'to'])
      if (keys) return keys
      if (!isDate(value.from) || !isDate(value.to)) return 'expected {"from": date, "to": date}, dates as YYYY-MM-DD'
      return value.from <= value.to ? undefined : 'the range ends before it starts'
    }
    case 'money': {
      if (!isObject(value)) return 'expected {"amount": number, "currency": code}'
      const keys = keysError(value, ['amount', 'currency'])
      if (keys) return keys
      if (typeof value.amount !== 'number' || !Number.isFinite(value.amount) || value.amount < 0) return 'expected a non-negative amount'
      if (typeof value.currency !== 'string' || !CURRENCY_PATTERN.test(value.currency)) return 'expected an ISO 4217 currency code'
      return undefined
    }
    default:
      return `unknown value type ${JSON.stringify(type)}`
  }
}

/** An amount for people: `€1,000`, `€389.50`, `1,000 CHF`. */
export function formatMoney(money: Money): string {
  const whole = Number.isInteger(money.amount)
  try {
    return new Intl.NumberFormat('en-GB', {
      style: 'currency',
      currency: money.currency,
      minimumFractionDigits: whole ? 0 : 2,
      maximumFractionDigits: whole ? 0 : 2,
    }).format(money.amount)
  } catch {
    return `${money.amount} ${money.currency}`
  }
}

/** A value for people, e.g. `2026-12-12 to 2026-12-14` or `€450`. */
export function formatConstraintValue(type: ConstraintValueType, value: unknown): string {
  if (constraintValueError(type, value) !== undefined) return JSON.stringify(value) ?? String(value)
  switch (type) {
    case 'string[]':
      return (value as string[]).join(', ')
    case 'dateRange':
      return `${(value as DateRange).from} to ${(value as DateRange).to}`
    case 'money':
      return formatMoney(value as Money)
    default:
      return String(value)
  }
}

// ---------------------------------------------------------------------------
// Constraint sets and narrowing
// ---------------------------------------------------------------------------

/**
 * What is wrong with an (untrusted) constraint set under an action's schema;
 * empty when every field is declared by the schema and every value has the
 * declared type. Whether a field is required depends on the parent, see
 * {@link narrowingErrors}.
 */
export function constraintSetErrors(schema: ActionSchema, set: unknown): string[] {
  if (!isObject(set)) return ['constraints must be an object of field → value']
  const errors: string[] = []
  for (const [field, value] of Object.entries(set)) {
    const constraint = Object.hasOwn(schema.constraints, field) ? schema.constraints[field] : undefined
    if (!constraint) {
      errors.push(`unknown constraint "${field}"`)
      continue
    }
    const error = constraintValueError(constraint.type, value)
    if (error) errors.push(`${field}: ${error}`)
  }
  return errors
}

/** Compares two well-typed values of an ordered type; `undefined` for money in two currencies. */
function compare(type: ConstraintValueType, a: unknown, b: unknown): number | undefined {
  if (type === 'money') {
    const [x, y] = [a as Money, b as Money]
    return x.currency === y.currency ? x.amount - y.amount : undefined
  }
  if (type === 'date') return (a as string) < (b as string) ? -1 : (a as string) > (b as string) ? 1 : 0
  return (a as number) - (b as number)
}

/**
 * Why `child` does not narrow `parent` under the verifier's `constraint`;
 * `undefined` when it does. Values of the wrong type never narrow.
 */
export function narrowingError(constraint: ConstraintSchema, parent: unknown, child: unknown): string | undefined {
  const { rule, type } = constraint
  const parentError = constraintValueError(type, parent)
  if (parentError) return `the parent's value is invalid: ${parentError}`
  const childError = constraintValueError(type, child)
  if (childError) return childError
  const show = (value: unknown) => formatConstraintValue(type, value)
  switch (rule) {
    case 'subset': {
      const extra = (child as string[]).filter((v) => !(parent as string[]).includes(v))
      return extra.length === 0 ? undefined : `${extra.join(', ')} not in the parent's ${show(parent)}`
    }
    case 'equal':
      return child === parent ? undefined : `${show(child)} differs from the parent's ${show(parent)}`
    case 'within': {
      const [p, c] = [parent as DateRange, child as DateRange]
      return p.from <= c.from && c.to <= p.to ? undefined : `${show(child)} is not within the parent's ${show(parent)}`
    }
    case 'max':
    case 'min': {
      const order = compare(type, child, parent)
      if (order === undefined) return `${show(child)} is in another currency than the parent's ${show(parent)}`
      if (rule === 'max') return order <= 0 ? undefined : `${show(child)} is above the parent's ${show(parent)}`
      return order >= 0 ? undefined : `${show(child)} is below the parent's ${show(parent)}`
    }
    default:
      return `unknown rule ${JSON.stringify(rule)}`
  }
}

/**
 * What keeps `child` from narrowing `parent` under an action's schema; empty
 * when it does. The child must carry every field of the parent, each narrowed
 * by the rule the *schema* gives it; it may add fields of its own. Both sets
 * are also checked with {@link constraintSetErrors}, so an unknown or
 * mistyped field in either is reported.
 */
export function narrowingErrors(schema: ActionSchema, parent: unknown, child: unknown): string[] {
  const invalid = [
    ...constraintSetErrors(schema, parent).map((e) => `parent: ${e}`),
    ...constraintSetErrors(schema, child),
  ]
  if (invalid.length > 0) return invalid
  const [p, c] = [parent as Record<string, unknown>, child as Record<string, unknown>]
  const errors: string[] = []
  for (const field of Object.keys(p)) {
    if (!Object.hasOwn(c, field)) {
      errors.push(`drops the constraint "${field}"`)
      continue
    }
    const error = narrowingError(schema.constraints[field]!, p[field], c[field])
    if (error) errors.push(`${field}: ${error}`)
  }
  return errors
}
