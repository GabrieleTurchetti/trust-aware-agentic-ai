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
 * | Rule     | Child against parent            | Value types              |
 * |----------|---------------------------------|--------------------------|
 * | `subset` | every element is in the parent  | `string[]`               |
 * | `equal`  | the same value                  | `string`, `number`, `date` |
 * | `within` | the range lies inside the parent | `dateRange`             |
 * | `max`    | not above the parent            | `number`, `money`, `date` |
 * | `min`    | not below the parent            | `number`, `money`, `date` |
 *
 * Value types: `string`; `string[]`; `number` (finite); `date`
 * (`YYYY-MM-DD`); `dateRange` (`{"from": date, "to": date}`, from ≤ to);
 * `money` (`{"amount": number ≥ 0, "currency": "EUR"}`, ISO 4217 code).
 */

export const CONSTRAINT_RULES = ['subset', 'equal', 'within', 'max', 'min'] as const
export type ConstraintRule = (typeof CONSTRAINT_RULES)[number]

export const CONSTRAINT_VALUE_TYPES = ['string', 'string[]', 'number', 'date', 'dateRange', 'money'] as const
export type ConstraintValueType = (typeof CONSTRAINT_VALUE_TYPES)[number]

/** The value types each rule accepts. */
export const RULE_VALUE_TYPES: Readonly<Record<ConstraintRule, readonly ConstraintValueType[]>> = {
  subset: ['string[]'],
  equal: ['string', 'number', 'date'],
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
