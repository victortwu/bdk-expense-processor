/**
 * F2 (#17): pure unit test of toDecidedBy with hand-built DecisionTrace values. The mapper must be
 * total: facts the real decideBooking / applyRules cannot produce today (unknown reasons or actions,
 * rules statuses and needsInputType values nobody emits yet) map to the fixed enums or are omitted.
 * No handler, no mocks. The handler-level proof is in decisionRecord.f2.test.ts.
 */
import {
  toDecidedBy,
  type DecisionTrace,
  type RulesFacts,
} from '../../lambdas/shared/expense/decisionRecord'
import { REASONS } from '../helpers/handlerHarness'

const trace = (over: Partial<DecisionTrace> = {}): DecisionTrace => ({ committed: true, ...over })
const rules = (over: Partial<RulesFacts> = {}): RulesFacts => ({
  status: 'ready',
  hasPayload: true,
  autoSubmit: true,
  ...over,
})

describe('toDecidedBy: no decision stage ran', () => {
  it('returns undefined for an empty trace', () => {
    expect(toDecidedBy(trace())).toBeUndefined()
  })

  it('returns undefined when only the gate said book and the rules stage did not run', () => {
    expect(toDecidedBy(trace({ gate: { action: 'book' } }))).toBeUndefined()
  })

  it('vendor not found wins over any other fact', () => {
    expect(
      toDecidedBy(
        trace({ vendorNotFound: true, gate: { action: 'skip_duplicate' }, rules: rules() }),
      ),
    ).toStrictEqual({ stage: 'vendor', action: 'review', reasonCode: 'vendor_not_found' })
  })
})

describe('toDecidedBy: unknown gate answers map to "other" and the raw string is never stored', () => {
  it.each([
    ['a brand-new reason string', 'brand_new_reason_xyz'],
    ['empty string', ''],
    ['prototype key "constructor"', 'constructor'],
    ['prototype key "toString"', 'toString'],
    ['prototype key "__proto__"', '__proto__'],
    ['prototype key "hasOwnProperty"', 'hasOwnProperty'],
    ['a very long string', 'x'.repeat(10_000)],
    ['undefined', undefined],
    ['null', null],
    ['a number', 42],
    ['an object', { nested: true }],
  ])('needs_review with reason %s', (_n, reason) => {
    const result = toDecidedBy(trace({ gate: { action: 'needs_review', reason } }))
    expect(result).toStrictEqual({
      stage: 'intent',
      action: 'review',
      reasonCode: 'other',
      outcome: 'needs_review',
    })
    expect(JSON.stringify(result)).not.toContain('xxxx')
  })

  it('informational with an unknown reason -> skip, other', () => {
    expect(
      toDecidedBy(trace({ gate: { action: 'informational', reason: 'newly_invented' } })),
    ).toStrictEqual({
      stage: 'intent',
      action: 'skip',
      reasonCode: 'other',
      outcome: 'informational',
    })
  })

  it.each([
    ['unknown string', 'quarantine'],
    ['undefined', undefined],
    ['null', null],
    ['a number', 7],
    ['prototype key', 'constructor'],
  ])('an unknown gate action (%s) -> review, other, and NO outcome key', (_n, action) => {
    const result = toDecidedBy(trace({ gate: { action, reason: 'whatever' } }))
    expect(result).toStrictEqual({ stage: 'intent', action: 'review', reasonCode: 'other' })
    expect('outcome' in result!).toBe(false)
  })

  it('skip_duplicate ignores the reason and always carries the dedup guard', () => {
    expect(
      toDecidedBy(trace({ gate: { action: 'skip_duplicate', reason: 'junk' } })),
    ).toStrictEqual({
      stage: 'intent',
      action: 'skip',
      reasonCode: 'duplicate_charge',
      guard: 'dedup',
      outcome: 'skip_duplicate',
    })
  })
})

describe('toDecidedBy: rules needsInputType', () => {
  it.each([
    ['unmatched_items', 'rules_unmatched_items'],
    ['new_vendor', 'rules_new_vendor'],
    ['math_error', 'rules_math_error'],
    ['pick_expense_account', 'rules_pick_expense_account'],
    [undefined, 'rules_pick_expense_account'],
  ])('gate book + needs_input(%s) -> rules, review, %s', (type, code) => {
    expect(
      toDecidedBy(
        trace({
          gate: { action: 'book' },
          rules: rules({ status: 'needs_input', needsInputType: type, hasPayload: false }),
        }),
      ),
    ).toStrictEqual({ stage: 'rules', action: 'review', reasonCode: code, outcome: 'book' })
  })

  it.each([
    ['"review" (in the ExpenseState type, never emitted)', 'review'],
    ['an unknown string', 'something_new'],
    ['a prototype key', 'constructor'],
    ['null', null],
    ['a number', 3],
  ])('needsInputType %s -> rules, review, other', (_n, type) => {
    expect(
      toDecidedBy(
        trace({
          gate: { action: 'book' },
          rules: rules({ status: 'needs_input', needsInputType: type }),
        }),
      ),
    ).toStrictEqual({ stage: 'rules', action: 'review', reasonCode: 'other', outcome: 'book' })
  })

  it('no gate (non-financial document): same mapping, no outcome key', () => {
    expect(
      toDecidedBy(
        trace({ rules: rules({ status: 'needs_input', needsInputType: 'unmatched_items' }) }),
      ),
    ).toStrictEqual({ stage: 'rules', action: 'review', reasonCode: 'rules_unmatched_items' })
  })
})

describe('toDecidedBy: rules status ready, and anything else (pinned current behavior)', () => {
  it.each([
    ['gate book, autoSubmit', true, true, 'intent', 'auto', 'bill'],
    ['gate book, autoSubmit off', true, false, 'intent', 'hold', 'auto_submit_off'],
    ['no gate, autoSubmit', false, true, 'rules', 'auto', 'rules_ready'],
    ['no gate, autoSubmit off', false, false, 'rules', 'hold', 'auto_submit_off'],
  ] as const)('ready with payload, %s', (_n, gated, autoSubmit, stage, action, reasonCode) => {
    const t = trace({
      rules: rules({ autoSubmit }),
      ...(gated ? { gate: { action: 'book' } } : {}),
    })
    expect(toDecidedBy(t)).toStrictEqual({
      stage,
      action,
      reasonCode,
      ...(gated ? { outcome: 'book' } : {}),
    })
  })

  it('ready WITHOUT a qboPayload, gate book -> intent, hold, other (even with autoSubmit)', () => {
    expect(
      toDecidedBy(
        trace({ gate: { action: 'book' }, rules: rules({ hasPayload: false, autoSubmit: true }) }),
      ),
    ).toStrictEqual({ stage: 'intent', action: 'hold', reasonCode: 'other', outcome: 'book' })
  })

  it('ready WITHOUT a qboPayload, no gate -> rules, hold, other', () => {
    expect(toDecidedBy(trace({ rules: rules({ hasPayload: false }) }))).toStrictEqual({
      stage: 'rules',
      action: 'hold',
      reasonCode: 'other',
    })
  })

  it.each([
    ['"failed"', 'failed'],
    ['"submitted"', 'submitted'],
    ['an unknown string', 'brand_new_status'],
    ['undefined', undefined],
    ['null', null],
  ])(
    'a rules status that is neither ready nor needs_input (%s), gate book -> intent, hold, other',
    (_n, status) => {
      expect(
        toDecidedBy(trace({ gate: { action: 'book' }, rules: rules({ status }) })),
      ).toStrictEqual({ stage: 'intent', action: 'hold', reasonCode: 'other', outcome: 'book' })
    },
  )

  it('a rules status that is neither ready nor needs_input, no gate -> rules, hold, other', () => {
    expect(toDecidedBy(trace({ rules: rules({ status: 'failed' }) }))).toStrictEqual({
      stage: 'rules',
      action: 'hold',
      reasonCode: 'other',
    })
  })
})

describe('toDecidedBy: totality', () => {
  it('every result across a grid of hostile facts stays inside the fixed enums', () => {
    const actions = [
      'book',
      'skip_duplicate',
      'informational',
      'needs_review',
      'x',
      undefined,
      null,
    ]
    const reasons = ['reminder', 'low_intent_confidence', 'constructor', undefined, 5]
    const statuses = ['ready', 'needs_input', 'x', undefined]
    for (const action of actions)
      for (const reason of reasons)
        for (const status of statuses)
          for (const hasPayload of [true, false]) {
            const d = toDecidedBy(
              trace({ gate: { action, reason }, rules: rules({ status, hasPayload }) }),
            )
            if (!d) continue
            expect(['vendor', 'intent', 'rules']).toContain(d.stage)
            expect(['auto', 'review', 'skip', 'hold']).toContain(d.action)
            expect(REASONS).toContain(d.reasonCode)
          }
  })
})
