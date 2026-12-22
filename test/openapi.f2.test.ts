/**
 * F2 (#17): docs/openapi.yaml documents `decidedBy` on the getExpense 200 response only, and the
 * `DecidedBy` schema enums equal the code's exported enum arrays so docs cannot drift.
 */
import * as fs from 'fs'
import * as path from 'path'
import {
  DECISION_OUTCOMES,
  DECISION_STAGES,
  DECIDED_BY_ACTIONS,
  GUARDS,
  REASON_CODES,
} from '../lambdas/shared/expense/decisionRecord'

// eslint-disable-next-line @typescript-eslint/no-require-imports
const yaml = require('js-yaml') as { load: (text: string) => any }
/* eslint-disable @typescript-eslint/no-explicit-any */

const spec = yaml.load(fs.readFileSync(path.join(__dirname, '../docs/openapi.yaml'), 'utf8'))

const deref = (node: any): any => {
  if (node && typeof node === 'object' && typeof node.$ref === 'string') {
    return deref(
      node.$ref
        .slice(2)
        .split('/')
        .reduce((n: any, seg: string) => n?.[seg.replace(/~1/g, '/').replace(/~0/g, '~')], spec),
    )
  }
  return node
}

/** All property schemas of a schema, following $ref and allOf/oneOf/anyOf. */
const properties = (schema: any): Record<string, any> => {
  const s = deref(schema)
  if (!s || typeof s !== 'object') return {}
  const merged: Record<string, any> = { ...(s.properties ?? {}) }
  for (const key of ['allOf', 'oneOf', 'anyOf']) {
    for (const sub of s[key] ?? []) Object.assign(merged, properties(sub))
  }
  return merged
}

const required = (schema: any): string[] => {
  const s = deref(schema)
  return [...(s?.required ?? []), ...(s?.allOf ?? []).flatMap((x: any) => required(x))]
}

const response200 = (route: string) =>
  deref(spec.paths[route].get.responses['200']).content['application/json'].schema

describe('docs/openapi.yaml: DecidedBy', () => {
  const decidedBy = spec.components?.schemas?.DecidedBy

  it('exported arrays hold exactly the spec section 4 values', () => {
    expect([...DECISION_STAGES].sort()).toEqual(['intent', 'rules', 'vendor'])
    expect([...DECIDED_BY_ACTIONS].sort()).toEqual(['auto', 'hold', 'review', 'skip'])
    expect([...GUARDS].sort()).toEqual(
      ['confidence_floor', 'dedup', 'multi_invoice', 'non_positive_amount'].sort(),
    )
    expect([...REASON_CODES].sort()).toEqual(
      [
        'bill',
        'duplicate_charge',
        'low_intent_confidence',
        'reminder',
        'statement',
        'unknown_intent',
        'receipt_for_booked_charge',
        'receipt_without_recorded_bill',
        'multiple_invoice_references',
        'non_positive_amount',
        'possible_duplicate_fallback_key',
        'vendor_not_found',
        'rules_math_error',
        'rules_pick_expense_account',
        'rules_unmatched_items',
        'rules_new_vendor',
        'auto_submit_off',
        'rules_ready',
        'other',
      ].sort(),
    )
    for (const arr of [
      DECISION_STAGES,
      DECIDED_BY_ACTIONS,
      REASON_CODES,
      GUARDS,
      DECISION_OUTCOMES,
    ]) {
      expect(new Set(arr).size).toBe(arr.length) // no duplicates
    }
  })

  it('components.schemas.DecidedBy exists with stage, action, reasonCode, guard, outcome', () => {
    expect(decidedBy).toBeDefined()
    expect(decidedBy.type).toBe('object')
    expect(Object.keys(decidedBy.properties).sort()).toEqual(
      ['action', 'guard', 'outcome', 'reasonCode', 'stage'].sort(),
    )
    expect([...decidedBy.required].sort()).toEqual(['action', 'reasonCode', 'stage'])
  })

  it('schema enums equal the code enums (no drift)', () => {
    const p = decidedBy.properties
    expect([...p.stage.enum].sort()).toEqual([...DECISION_STAGES].sort())
    expect([...p.action.enum].sort()).toEqual([...DECIDED_BY_ACTIONS].sort())
    expect([...p.reasonCode.enum].sort()).toEqual([...REASON_CODES].sort())
    expect([...p.guard.enum].sort()).toEqual([...GUARDS].sort())
  })

  it('outcome is the raw BookingOutcome.action: enum of book, skip_duplicate, informational, needs_review', () => {
    const outcome = decidedBy.properties.outcome
    expect([...outcome.enum].sort()).toEqual([
      'book',
      'informational',
      'needs_review',
      'skip_duplicate',
    ])
    // drift: the code's DECISION_OUTCOMES equals the documented enum
    expect([...outcome.enum].sort()).toEqual([...DECISION_OUTCOMES].sort())
  })

  it('DecidedBy forbids additional properties (the handler returns only the five fields)', () => {
    expect(decidedBy.additionalProperties).toBe(false)
  })

  it('getExpense 200 response has an OPTIONAL decidedBy that is a $ref to DecidedBy', () => {
    const schema = response200('/expenses/{documentId}')
    const p = properties(schema)
    expect(p.decidedBy).toBeDefined()
    expect(JSON.stringify(p.decidedBy)).toContain('#/components/schemas/DecidedBy')
    expect(required(schema)).not.toContain('decidedBy')
  })

  it('getExpense 200 response still exposes every existing Expense property', () => {
    const detail = properties(response200('/expenses/{documentId}'))
    for (const name of Object.keys(properties(spec.components.schemas.Expense))) {
      expect(detail[name]).toBeDefined()
    }
  })

  it('the list response (and every other response) does not gain decidedBy', () => {
    const list = properties(response200('/expenses'))
    expect(properties(list.items.items).decidedBy).toBeUndefined()
    expect(properties(spec.components.schemas.Expense).decidedBy).toBeUndefined()
    // the only place the DecidedBy schema is referenced: the getExpense detail response
    const refs = JSON.stringify(spec.paths).match(/#\/components\/schemas\/DecidedBy/g) ?? []
    const detailRefs =
      JSON.stringify(spec.paths['/expenses/{documentId}'].get).match(
        /#\/components\/schemas\/DecidedBy/g,
      ) ?? []
    expect(refs.length).toBeGreaterThan(0)
    expect(refs.length).toBe(detailRefs.length)
    // schemas other than the detail wrapper and DecidedBy itself do not reference it
    const others = Object.entries(spec.components.schemas).filter(([n]) => n !== 'DecidedBy')
    const using = others
      .filter(([, s]) => JSON.stringify(s).includes('schemas/DecidedBy'))
      .map(([n]) => n)
    expect(using).toEqual([]) // the detail response inlines its decidedBy $ref; no schema wraps it
  })

  it('docs carry no document text or business data in the DecidedBy examples', () => {
    expect(JSON.stringify(decidedBy)).not.toMatch(/@|invoice #|\$\d/i)
  })
})
